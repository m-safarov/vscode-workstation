'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { GitError, runGit } = require('./git-runner');
const { collectState, parseGitHubRemote, readRepoMetaFastAsync, readRemotes, usesGitHubIdentity } = require('./git-state');
const { PanelError, explainError } = require('./git-errors');
const { RepositoryIdentities, writeLocalIdentity, hasGitIdentity, readGitIdentity, isGitHubEmail } = require('./identity');
const { GitHubCliSession, cliShellArgs, githubFetchArgs, readHostsSignature, readSavedCliUsers } = require('./github-cli');
const { commandLine } = require('./shell');
const { renderHtml } = require('./webview-html');
const { setLanguage, tr } = require('./text');
const { suggestCommitMessage } = require('./commit-suggest');
const { loadReadyState } = require('./actions/common');
const commitPush = require('./actions/commit-push');
const merge = require('./actions/merge');
const branches = require('./actions/branches');
const repository = require('./actions/repository');
const pullRequests = require('./actions/pull-requests');

const REFRESH_DELAY_MS = 300;
const STATE_CACHE_TTL_MS = 10000;
const HEAD_SCHEME = 'workstation-git-head';
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

function parseSavedDefaultRepo(text) {
  const data = JSON.parse(text);
  const parsed = parseGitHubRemote(data?.url || '');
  if (!parsed) return null;
  const slug = `${parsed.owner}/${parsed.repository}`;
  return {
    slug,
    url: `https://github.com/${slug}.git`,
    webUrl: `https://github.com/${slug}`,
  };
}

function readSavedDefaultRepo(userProfile = process.env.USERPROFILE || os.homedir()) {
  if (!userProfile) return null;
  try {
    const file = path.join(userProfile, '.vscode-workstation', 'config', 'workstation-setup', 'default-repo.json');
    if (!fs.existsSync(file)) return null;
    return parseSavedDefaultRepo(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readSavedDefaultRepoAsync(userProfile = process.env.USERPROFILE || os.homedir()) {
  if (!userProfile) return null;
  try {
    const file = path.join(userProfile, '.vscode-workstation', 'config', 'workstation-setup', 'default-repo.json');
    return parseSavedDefaultRepo(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// Why git's own name may not author a commit in a GitHub repository.
function notGitHubDetails({ name, email }) {
  if (!email) return '';
  return tr(`В git сейчас: ${name} <${email}> — это не адрес GitHub. GitHub покажет такой commit серым именем без профиля, если эта почта не добавлена в твой аккаунт GitHub. После входа панель сама поставит адрес твоего аккаунта GitHub.`,
    `git has: ${name} <${email}>, not a GitHub address. GitHub shows such a commit as a grey name without a profile unless this email is added to your GitHub account. After you sign in, the panel sets your GitHub account address.`);
}

async function openGithubTerminal(panel, args, followUp = []) {
  const login = commandLine(cliShellArgs(...args));
  const command = followUp.length ? login + ' && ' + commandLine(cliShellArgs(...followUp)) : login;
  if (!await panel.openTerminalCommand?.(command, panel.workspaceRootOrNull() || undefined)) {
    throw new PanelError(tr('Выполни команду в свободном терминале.', 'Run this command in an idle terminal.'),
      { details: commandLine(['gh', ...args]) });
  }
}

async function signIn(panel) {
  panel.pendingAuthRefresh = true;
  await openGithubTerminal(panel, ['auth', 'login', '-h', 'github.com', '-p', 'https', '-w', '--clipboard', '-s', 'repo,workflow,read:user,user:email'],
    ['auth', 'setup-git', '-h', 'github.com']);
  panel.notice('info', tr('Подтверди вход в браузере и вернись в VS Code.', 'Confirm GitHub sign-in in the browser and return to VS Code.'));
}

async function switchAccount(panel) {
  if (typeof panel.vscode?.window?.showQuickPick === 'function') {
    const listSavedUsers = typeof panel.readSavedCliUsers === 'function' ? panel.readSavedCliUsers : readSavedCliUsers;
    const [savedUsers, currentAccount] = await Promise.all([
      listSavedUsers().catch(() => []),
      panel.identities.currentAccount().catch(() => null),
    ]);
    const currentLogin = currentAccount?.login?.toLowerCase() || '';
    const items = savedUsers
      .filter(login => login.toLowerCase() !== currentLogin)
      .map(login => ({
        label: '@' + login,
        description: tr('Переключить на сохранённый аккаунт GitHub CLI', 'Switch to saved GitHub CLI account'),
        action: 'switch-user',
        user: login,
      }));
    items.push({
      label: tr('Войти в новый аккаунт GitHub…', 'Sign in to a new GitHub account…'),
      description: tr('Открыть браузер и добавить другой аккаунт', 'Open browser to add another account'),
      action: 'new-login',
    });
    const picked = await panel.vscode.window.showQuickPick(items, {
      placeHolder: tr('Выбери аккаунт GitHub CLI', 'Choose a GitHub CLI account'),
    });
    if (!picked) return;
    if (picked.action === 'new-login') return signIn(panel);
    if (!picked.user) return;
    panel.pendingAuthRefresh = true;
    await openGithubTerminal(
      panel,
      ['auth', 'switch', '-h', 'github.com', '-u', picked.user],
      ['auth', 'setup-git', '-h', 'github.com'],
    );
    panel.notice('info', tr(`Переключение на @${picked.user} в терминале GitHub…`, `Switching to @${picked.user} in the GitHub terminal…`));
    return;
  }
  panel.pendingAuthRefresh = true;
  await openGithubTerminal(panel, ['auth', 'switch', '-h', 'github.com']);
  panel.notice('info', tr('Выбери сохранённый аккаунт в терминале GitHub.', 'Choose a saved account in the GitHub terminal.'));
}

async function openProfile(panel, request = {}) {
  const raw = typeof request?.login === 'string' ? request.login.trim().replace(/^@+/, '') : '';
  const login = raw || (await panel.identities.currentAccount().catch(() => null))?.login || '';
  if (!GITHUB_LOGIN_RE.test(login)) return;
  const url = `https://github.com/${encodeURIComponent(login)}`;
  if (typeof panel.vscode?.env?.openExternal === 'function' && typeof panel.vscode?.Uri?.parse === 'function') {
    await panel.vscode.env.openExternal(panel.vscode.Uri.parse(url));
  }
}

async function openOnGitHub(panel) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  const gh = parseGitHubRemote(state.remote);
  if (!gh) {
    throw new PanelError(tr('Проект не подключён к репозиторию GitHub.', 'This project is not connected to a GitHub repository.'));
  }
  let url = `https://github.com/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repository)}`;
  if (state.branch && state.remoteBranchExists) {
    url += '/tree/' + state.branch.split('/').map(encodeURIComponent).join('/');
  }
  if (typeof panel.vscode?.env?.openExternal === 'function' && typeof panel.vscode?.Uri?.parse === 'function') {
    await panel.vscode.env.openExternal(panel.vscode.Uri.parse(url));
  }
}

// Webview command -> function(panel, message). No other command changes the repository.
const ACTIONS = {
  commit: commitPush.commit,
  push: commitPush.push,
  fixAuthor: commitPush.fixAuthorAndPush,
  undoLastCommit: commitPush.undoLastCommit,
  syncBranch: merge.syncBranch,
  pullBranch: merge.pullBranch,
  resolveConflicts: merge.resolveConflicts,
  abortOperation: merge.abortOperation,
  newBranch: branches.newBranch,
  switchBranch: branches.switchBranch,
  deleteBranches: branches.deleteBranches,
  restoreBranch: branches.restoreBranch,
  fetch: merge.fetchChanges,
  initRepository: repository.initRepository,
  connectGitHub: repository.connectGitHub,
  createPullRequest: pullRequests.createPullRequest,
  openOnGitHub,
  openProfile,
  signIn,
  signInRepo: signIn,
  switchAccount,
  syncGitCredentials: signIn,
};

class GithubPanelProvider {
  constructor(vscode, context = {}, log = () => {}, options = {}) {
    this.vscode = vscode;
    this.log = log;
    setLanguage(vscode.env?.language);
    this.openTerminalCommand = options.openTerminalCommand || null;
    this.identities = new RepositoryIdentities(options.authentication || new GitHubCliSession(), context.globalState);
    this.identityWritten = new Map();
    this.identityWarned = new Set();
    this.gitAuthor = null;
    this.postedAuthor = null;
    this.postedAccount = null;
    this.view = null;
    this.viewDisposables = [];
    this.busy = false;
    this.refreshTimer = null;
    this.dirtyWhileHidden = false;
    this.idlePollTicks = 1;
    this.skipPollTicks = 0;
    this.collecting = null;
    this.refreshAgain = false;
    // Monotonic tokens drop stale async reads so older responses never overwrite newer state.
    this.stateGeneration = 0;
    this.suggestGeneration = 0;
    this.githubApiOptions = {};
    this.lastState = null;
    this.lastStateAt = 0;
    this.lastGoodState = null;
    this.lastRefreshTiming = null;
    this.lastHostsSignature = null;
    this.pendingAuthRefresh = false;
    this.readHostsSignature = options.readHostsSignature || readHostsSignature;
    this.readSavedCliUsers = options.readSavedCliUsers || readSavedCliUsers;
    void this.readHostsSignature().then(sig => {
      if (this.lastHostsSignature === null) this.lastHostsSignature = sig;
    }).catch(() => {});
  }

  readSavedDefaultRepo() {
    return readSavedDefaultRepo();
  }

  readSavedDefaultRepoAsync() {
    return readSavedDefaultRepoAsync();
  }

  async handleOpenDiff(message) {
    const cwd = this.workspaceRootOrNull();
    const rel = typeof message?.file === 'string' ? message.file : '';
    const originalRel = typeof message?.originalFile === 'string' ? message.originalFile : '';
    const status = typeof message?.status === 'string' ? message.status : '';
    if (!cwd || !rel || !this.vscode?.commands?.executeCommand || !this.vscode?.Uri) return;
    const root = this.lastState?.cwd === cwd && this.lastState?.root ? this.lastState.root : cwd;
    const fullPath = path.resolve(root, rel);
    const resolvedRoot = path.resolve(root);
    if (!fullPath.startsWith(resolvedRoot + path.sep) && fullPath !== resolvedRoot) return;
    const workUri = this.vscode.Uri.file(fullPath);
    // Untracked or newly added files have no HEAD version; open the file directly.
    if (status === '??' || status.startsWith('A')) {
      await this.vscode.commands.executeCommand('vscode.open', workUri);
      return;
    }
    const headPath = (originalRel || rel).replace(/\\/g, '/');
    const headTag = this.lastState?.headShort || String(Date.now());
    const query = `cwd=${encodeURIComponent(root)}&file=${encodeURIComponent(headPath)}&head=${encodeURIComponent(headTag)}`;
    const headUri = typeof this.vscode.Uri.from === 'function'
      ? this.vscode.Uri.from({ scheme: HEAD_SCHEME, path: '/' + headPath, query })
      : this.vscode.Uri.parse(`${HEAD_SCHEME}:/${encodeURIComponent(headPath)}?${query}`);
    // Deleted files no longer exist on disk; open the HEAD snapshot directly instead of failing vscode.diff.
    const existsOnDisk = status.includes('D')
      ? false
      : await fs.promises.access(fullPath).then(() => true, () => false);
    if (!existsOnDisk) {
      await this.vscode.commands.executeCommand('vscode.open', headUri);
      return;
    }
    const title = `${path.basename(rel)} (HEAD ↔ Working Tree)`;
    await this.vscode.commands.executeCommand('vscode.diff', headUri, workUri, title);
  }

  resolveWebviewView(view) {
    this.disposeView();
    this.view = view;
    this.postedAuthor = null;
    this.postedAccount = null;
    view.webview.options = { enableScripts: true };
    view.webview.html = renderHtml();
    this.viewDisposables = [
      view.webview.onDidReceiveMessage(message => this.handleMessage(message)),
      view.onDidChangeVisibility?.(() => {
        const visible = view.visible !== false;
        this.post({ type: 'visibility', visible });
        if (visible) {
          if (this.dirtyWhileHidden || !this.lastState || (Date.now() - this.lastStateAt) >= STATE_CACHE_TTL_MS) {
            this.dirtyWhileHidden = false;
            this.refresh();
          }
        } else {
          if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
            this.dirtyWhileHidden = true;
          }
        }
      }),
      view.onDidDispose?.(() => { this.disposeView(); this.view = null; }),
    ].filter(item => item && typeof item.dispose === 'function');
  }

  disposeView() {
    for (const disposable of this.viewDisposables) {
      try { disposable.dispose(); } catch {}
    }
    this.viewDisposables = [];
  }

  dispose() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.stateGeneration++;
    this.suggestGeneration++;
    this.disposeView();
    this.view = null;
  }

  async handleSuggestCommit(message) {
    const seq = ++this.suggestGeneration;
    const requestId = message?.requestId ?? seq;
    const forceRefresh = Boolean(message?.forceRefresh);
    const cwd = this.workspaceRootOrNull();
    if (!cwd) {
      this.post({ type: 'commitSuggestion', requestId, suggestion: '', source: 'none' });
      return;
    }
    try {
      const freshCache = this.lastState && this.lastState.cwd === cwd && (Date.now() - this.lastStateAt) < STATE_CACHE_TTL_MS;
      const state = freshCache ? this.lastState : await collectState(cwd);
      if (seq !== this.suggestGeneration || cwd !== this.workspaceRootOrNull()) return;
      if (!state.isRepo || state.error) {
        this.post({ type: 'commitSuggestion', requestId, suggestion: '', source: 'none' });
        return;
      }
      const hasAiBridge = typeof this.vscode?.commands?.executeCommand === 'function';
      const result = await suggestCommitMessage(this, state.root || cwd, state, message?.files, {
        forceRefresh,
        onLocalReady: localRes => {
          if (seq !== this.suggestGeneration || cwd !== this.workspaceRootOrNull()) return;
          this.post({
            type: 'commitSuggestion',
            requestId,
            suggestion: localRes.suggestion,
            source: localRes.source,
            files: localRes.files,
            loadingAi: hasAiBridge,
          });
        },
      });
      if (seq !== this.suggestGeneration || cwd !== this.workspaceRootOrNull()) return;
      this.post({
        type: 'commitSuggestion',
        requestId,
        suggestion: result.suggestion,
        source: result.source,
        files: result.files,
        loadingAi: false,
      });
    } catch {
      if (seq === this.suggestGeneration) {
        this.post({ type: 'commitSuggestion', requestId, suggestion: '', source: 'none', loadingAi: false });
      }
    }
  }

  async handleMessage(message) {
    const command = message?.command;
    if (command === 'suggestCommit') return this.handleSuggestCommit(message);
    if (command === 'openDiff') return this.handleOpenDiff(message).catch(error => this.log('Diff: ' + error.message));
    if (command === 'openProfile') return openProfile(this, message).catch(error => this.showError(error));
    if (command === 'refresh' && message?.background) {
      if (this.vscode.window?.state?.focused === false || this.view?.visible === false || this.busy) return;
      if (this.skipPollTicks > 0) {
        this.skipPollTicks--;
        return;
      }
      this.idlePollTicks = Math.min(this.idlePollTicks * 2, 6);
      this.skipPollTicks = this.idlePollTicks - 1;
    } else {
      this.resetIdlePolling();
    }
    if (command === 'ready') {
      this.postedAuthor = null;
      this.postedAccount = null;
      return this.sendState();
    }
    if (command === 'refresh') {
      if (!message.background) this.identities.forgetSession();
      return this.sendState();
    }
    const action = Object.hasOwn(ACTIONS, command) ? ACTIONS[command] : null;
    // The webview locks its buttons when it sends a command; fresh state unlocks
    // them. A running action sends that state itself when it ends.
    if (!action || this.busy) return this.sendState();
    this.busy = true;
    this.lastState = null;
    this.stateGeneration++;
    this.suggestGeneration++;
    try {
      await action(this, message);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy = false;
      this.gitAuthor = null;
      this.lastState = null;
      await this.sendState();
    }
  }

  // A hidden panel reads nothing; it refreshes when it is shown again.
  resetIdlePolling() {
    this.idlePollTicks = 1;
    this.skipPollTicks = 0;
  }

  refresh() {
    if (!this.view || this.view.visible === false) {
      this.dirtyWhileHidden = true;
      return;
    }
    this.dirtyWhileHidden = false;
    this.resetIdlePolling();
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.sendState();
    }, REFRESH_DELAY_MS);
  }

  // Toolbar refresh button right next to "GitHub": silently fetches all remotes
  // with --prune (syncing branches created/deleted on GitHub), clears stale
  // errors, and refreshes the panel without opening or blocking on a terminal.
  async syncFromGitHub() {
    if (!this.view) return;
    if (this.busy) return;
    this.identities.forgetSession();
    const cwd = this.workspaceRootOrNull();
    if (!cwd) return this.sendState();
    const prev = this.lastState;
    this.busy = true;
    this.lastState = null;
    this.stateGeneration++;
    this.suggestGeneration++;
    if (prev) this.post({ type: 'state', state: { ...prev, busy: true } });
    try {
      const remotes = await readRemotes(cwd).catch(() => []);
      if (remotes.length > 0) {
        this.progress(tr('Синхронизация с GitHub…', 'Syncing with GitHub…'));
        await runGit(await githubFetchArgs(this, cwd, remotes, ['fetch', '--all', '--prune']), cwd);
        this.notice('ok', tr('Обновлено из GitHub.', 'Synced with GitHub.'));
      } else {
        this.notice('clear');
      }
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy = false;
      this.gitAuthor = null;
      this.lastState = null;
      await this.sendState();
    }
  }

  // A refresh asked for while one is running runs again afterwards, so the
  // panel never stays on data read before the latest change.
  async sendState() {
    if (!this.view || this.busy) return;
    if (this.collecting) {
      this.refreshAgain = true;
      return this.collecting;
    }
    this.collecting = this.collectAndPost();
    try {
      await this.collecting;
    } finally {
      this.collecting = null;
    }
    if (this.refreshAgain) {
      this.refreshAgain = false;
      await this.sendState();
    }
  }

  async collectAndPost() {
    const gen = ++this.stateGeneration;
    const cwd = this.workspaceRootOrNull();
    try {
      const started = performance.now();
      const accountPromise = this.identities.currentAccount().catch(error => {
        if (gen === this.stateGeneration) this.log('GitHub CLI: ' + error.message);
      });
      let state = await collectState(cwd);
      if (gen !== this.stateGeneration || cwd !== this.workspaceRootOrNull()) return;
      if (state.stale && this.lastGoodState?.root === state.root && this.lastGoodState?.cwd === cwd) {
        state = { ...this.lastGoodState, error: state.error, stale: true };
      } else if (!state.error) {
        this.lastGoodState = state;
        this.lastRefreshTiming = { durationMs: Math.round(performance.now() - started), measuredAt: new Date().toISOString() };
      } else if (!state.stale) {
        this.lastGoodState = null;
      }
      state.busy = this.busy;
      if (!state.remote) {
        const saved = await this.readSavedDefaultRepoAsync();
        if (gen !== this.stateGeneration || cwd !== this.workspaceRootOrNull()) return;
        if (saved) state.savedDefaultRepo = saved;
      }
      this.lastState = state;
      this.lastStateAt = Date.now();
      this.post({ type: 'state', state });
      const [identity, account] = await Promise.all([this.syncIdentity(state), accountPromise]);
      if (gen !== this.stateGeneration || cwd !== this.workspaceRootOrNull()) return;
      this.postAccount(account);
      await this.postAuthor(state, identity);
    } catch (error) {
      if (gen === this.stateGeneration) this.showError(error);
    }
  }

  post(message) {
    this.view?.webview?.postMessage(message);
  }

  notice(level, text, extra = {}) {
    this.post({ type: 'notice', level, text, ...extra });
  }

  progress(text) {
    this.notice('info', text);
  }

  showError(error) {
    const { text, details, action } = explainError(error);
    if (!(error instanceof GitError)) this.log(details ? `${text}\n${details}` : text);
    this.notice('error', text, { details, action });
  }

  async confirm(text, button) {
    return await this.vscode.window.showWarningMessage(text, { modal: true }, button) === button;
  }

  workspaceRootOrNull() {
    const folders = this.vscode.workspace?.workspaceFolders;
    if (!folders?.length) return null;
    const document = this.vscode.window?.activeTextEditor?.document;
    const folder = document && this.vscode.workspace.getWorkspaceFolder?.(document.uri);
    return (folder || folders[0]).uri.fsPath;
  }

  workspaceRoot() {
    const cwd = this.workspaceRootOrNull();
    if (!cwd) throw new PanelError(tr('Открой папку проекта.', 'Open a project folder.'));
    return cwd;
  }

  hasUnsavedEditors(cwd) {
    return (this.vscode.workspace?.textDocuments || []).some(document => {
      if (!document.isDirty || !document.uri?.fsPath) return false;
      const relative = path.relative(cwd, document.uri.fsPath);
      return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    });
  }

  postAccount(identity) {
    const account = identity ? { login: identity.login, name: identity.name, avatarUrl: identity.avatarUrl } : null;
    const message = { type: 'account', account, unavailable: identity === undefined };
    const key = JSON.stringify(message);
    if (key === this.postedAccount) return;
    this.postedAccount = key;
    this.post(message);
  }

  // Shows whose name the next commit carries. Sent only when it changed.
  async postAuthor(state, identity) {
    let author = null;
    let email = '';
    if (state.isRepo && !state.error) {
      if (identity) {
        author = { name: identity.name, source: identity.source };
        email = identity.email || '';
      } else {
        if (this.gitAuthor?.root !== state.root) this.gitAuthor = { root: state.root, ...await readGitIdentity(state.cwd) };
        author = { name: this.gitAuthor.name, source: this.gitAuthor.name ? 'git' : 'none' };
        email = this.gitAuthor.email || '';
        // In a GitHub repository only a GitHub address shows the person.
        if (state.isGitHub && !isGitHubEmail(this.gitAuthor.email)) {
          author.github = false;
          email = '';
          this.warnNotGitHub(state.root, this.gitAuthor);
        }
      }
    }
    const key = JSON.stringify({ author, email });
    if (key === this.postedAuthor) return;
    this.postedAuthor = key;
    this.post({ type: 'author', author, email });
  }

  // Once per repository and sign-in state: commits there would not show a
  // GitHub account, so the person is asked to sign in.
  warnNotGitHub(root, own) {
    if (this.identityWarned.has(root)) return;
    this.identityWarned.add(root);
    this.notice('warn', tr('Войди в GitHub, чтобы commits шли от твоего аккаунта GitHub.', 'Sign in to GitHub so that commits come from your GitHub account.'),
      { action: 'signIn', details: notGitHubDetails(own) });
  }

  // Called before every commit, merge and push. Returns null when git's own
  // identity is used: a project without origin or on another server (its
  // config is never written), or, in a GitHub repository with nobody signed
  // in, a git identity whose address is a GitHub one.
  async requireIdentity(cwd, state) {
    if (!state.remote) {
      if (await hasGitIdentity(cwd)) return null;
      throw new PanelError(tr('Проект не подключён к GitHub, и в git не заданы user.name и user.email. Подключи репозиторий GitHub (origin).',
        'The project is not connected to GitHub and git has no user.name and user.email. Connect a GitHub repository (origin).'), { action: 'connectGitHub' });
    }
    if (!usesGitHubIdentity(state.remote)) return null;
    const identity = await this.identities.forRepository(state.root, state.remote, { fresh: true });
    if (!identity) {
      await this.removeOwnerGuess(cwd, state);
      const own = await readGitIdentity(cwd);
      if (own.name && isGitHubEmail(own.email)) return null;
      throw new PanelError(tr('Нужно войти в GitHub.', 'Sign in to GitHub first.'), { action: 'signIn', details: notGitHubDetails(own) });
    }
    await writeLocalIdentity(cwd, identity);
    this.identityWritten.set(state.root, `${identity.name} <${identity.email}>`);
    return identity;
  }

  // Runs whenever a GitHub repository is opened or the account changes, so
  // commits made in the terminal carry the same identity. Returns the GitHub
  // identity in use, or null when git's own config stays in use.
  async syncIdentity(state) {
    if (!state.isRepo || !state.isGitHub) return null;
    try {
      const identity = await this.identities.forRepository(state.root, state.remote);
      if (!identity) {
        await this.removeOwnerGuess(state.cwd, state);
        return null;
      }
      const authorKey = `${identity.name} <${identity.email}>`;
      if (this.identityWritten.get(state.root) === authorKey) return identity;
      if (await writeLocalIdentity(state.cwd, identity)) this.log(`${state.root}: user.name ${identity.name}, user.email ${identity.email}`);
      this.identityWritten.set(state.root, `${identity.name} <${identity.email}>`);
      return identity;
    } catch (error) {
      this.log('Identity: ' + error.message);
      return null;
    }
  }

  // With nobody signed in, an owner identity that an earlier version guessed
  // must not stay in the repository config: git's own identity applies.
  async removeOwnerGuess(cwd, state) {
    if (!await this.identities.removeOwnerGuess(cwd, state.root, state.remote)) return;
    this.gitAuthor = null;
    this.log(`${state.root}: removed the guessed owner user.name and user.email`);
  }

  async syncWorkspaceIdentity() {
    const cwd = this.workspaceRootOrNull();
    if (!cwd) return;
    const fast = await readRepoMetaFastAsync(cwd);
    await this.syncIdentity(fast || await collectState(cwd));
  }

  async onWindowFocus() {
    const signature = await this.readHostsSignature().catch(() => 'missing');
    const hostsChanged = this.lastHostsSignature !== null && signature !== this.lastHostsSignature;
    this.lastHostsSignature = signature;
    const pending = this.pendingAuthRefresh;
    this.pendingAuthRefresh = false;
    const auth = this.identities?.authentication;
    const needsRetry = (auth?.authState === 'signed-out' || auth?.authState === 'unauthorized' || auth?.authState === 'offline')
      && (typeof auth?.isCacheExpired !== 'function' || auth.isCacheExpired());
    if (hostsChanged || pending || needsRetry) {
      this.onGitHubSessionsChanged();
    }
  }

  onGitHubSessionsChanged() {
    this.identities.forgetSession();
    this.identityWarned.clear();
    this.gitAuthor = null;
    this.lastState = null;
    this.stateGeneration++;
    void this.readHostsSignature().then(sig => { this.lastHostsSignature = sig; }).catch(() => {});
    this.syncWorkspaceIdentity().catch(error => this.log('Identity: ' + error.message));
    this.refresh();
  }
}

module.exports = { GithubPanelProvider, ACTIONS, readSavedDefaultRepo, readSavedDefaultRepoAsync };
