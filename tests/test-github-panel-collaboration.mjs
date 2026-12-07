import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const panelRoot = path.join(root, 'extensions', 'git-branch-panel');
const { GithubPanelProvider } = require(path.join(panelRoot, 'src/panel-provider.js'));
const { GitHubCliSession } = require(path.join(panelRoot, 'src/github-cli.js'));
const { requestGitHub } = require(path.join(panelRoot, 'src/github-api.js'));
const { renderHtml, ENGLISH } = require(path.join(panelRoot, 'src/webview-html.js'));
const { suggestCommitMessage, redactDiffText, readSafeDiffForFiles } = require(path.join(panelRoot, 'src/commit-suggest.js'));

const ACCOUNT = { id: '583231', label: 'octocat' };

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTeamFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'github-panel-collab-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const remote = path.join(base, 'remote.git');
  const devA = path.join(base, 'dev-a');
  const devB = path.join(base, 'dev-b');
  fs.mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  git(base, 'clone', remote, devA);
  git(devA, 'config', 'core.autocrlf', 'false');
  git(devA, 'config', 'user.name', 'Dev A');
  git(devA, 'config', 'user.email', 'deva@example.invalid');
  fs.writeFileSync(path.join(devA, 'app.tsx'), 'export default function App() { return <main>v1</main>; }\n');
  git(devA, 'add', '.');
  git(devA, 'commit', '-m', 'chore: initial app');
  git(devA, 'push', '-u', 'origin', 'main');
  git(base, 'clone', remote, devB);
  git(devB, 'config', 'core.autocrlf', 'false');
  git(devB, 'config', 'user.name', 'Dev B');
  git(devB, 'config', 'user.email', 'devb@example.invalid');
  return { base, remote, devA, devB };
}

function createPanel(repo, { language = 'en', token = 'gho_test_token', authentication, apiBase = null, commands = {}, confirmAnswer = undefined, showQuickPick, showInputBox } = {}) {
  const messages = [];
  const prompts = [];
  const values = new Map();
  const windowObj = {
    async showWarningMessage(text, _options, button) {
      prompts.push(text);
      return confirmAnswer === undefined ? button : confirmAnswer;
    },
  };
  if (showQuickPick) windowObj.showQuickPick = showQuickPick;
  if (showInputBox) windowObj.showInputBox = showInputBox;
  const vscode = {
    env: { language },
    window: windowObj,
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
    commands: {
      async executeCommand(name, arg) {
        if (commands[name]) return commands[name](arg);
        return undefined;
      },
    },
  };
  const provider = new GithubPanelProvider(vscode, {
    globalState: { get: (k, f) => values.has(k) ? values.get(k) : f, update: async (k, v) => values.set(k, v) },
  }, undefined, { authentication: authentication || { async getSession() { return token ? { account: ACCOUNT, accessToken: token } : null; } } });
  if (apiBase) provider.githubApiOptions = { apiBase };
  provider.resolveWebviewView({
    webview: { postMessage: m => messages.push(m), onDidReceiveMessage: () => ({ dispose() {} }) },
  });
  return {
    provider,
    messages,
    prompts,
    send: m => provider.handleMessage(m),
    lastState: () => messages.filter(m => m.type === 'state').at(-1)?.state,
    notices: level => messages.filter(m => m.type === 'notice' && (!level || m.level === level)),
  };
}

test('Two-clone collaboration: upstream tracking, multi-remote, remote deletion, detached HEAD, and stale async refresh drop', async t => {
  const f = makeTeamFixture(t);
  // Dev B creates feature branch and pushes
  git(f.devB, 'switch', '-c', 'feat/nav');
  fs.writeFileSync(path.join(f.devB, 'nav.tsx'), 'export const Nav = () => <nav />;\n');
  git(f.devB, 'add', '.');
  git(f.devB, 'commit', '-m', 'feat(nav): add navigation');
  git(f.devB, 'push', '-u', 'origin', 'feat/nav');

  // Dev A refreshes and pulls feat/nav into main, then tests remote deletion handling
  const panelA = createPanel(f.devA);
  await panelA.send({ command: 'fetch' });
  const state1 = panelA.lastState();
  assert.equal(state1.upstream, 'origin/main');
  assert.equal(state1.upstreamRemote, 'origin');
  assert.equal(state1.upstreamBranch, 'main');
  assert.ok(state1.branches.some(b => b.name === 'feat/nav' && b.isRemote));

  // Add second remote to verify multi-remote reporting
  const secondRemote = path.join(f.base, 'upstream.git');
  fs.mkdirSync(secondRemote);
  git(secondRemote, 'init', '--bare', '-b', 'main');
  git(f.devA, 'remote', 'add', 'upstream', secondRemote);
  await panelA.send({ command: 'refresh' });
  assert.ok(panelA.lastState().remotes.includes('upstream'));

  // Dev B pushes to main, Dev A syncs cleanly via explicit upstream source -> dest
  git(f.devB, 'switch', 'main');
  fs.writeFileSync(path.join(f.devB, 'team.txt'), 'from dev B\n');
  git(f.devB, 'add', '.');
  git(f.devB, 'commit', '-m', 'chore: add team note');
  git(f.devB, 'push', 'origin', 'main');

  await panelA.send({ command: 'syncBranch' });
  assert.equal(fs.readFileSync(path.join(f.devA, 'team.txt'), 'utf8'), 'from dev B\n');
  assert.ok(panelA.notices('ok').some(n => /origin\/main.*main/.test(n.text)));

  // Delete feat/nav on remote from Dev B; Dev A trying to pull feat/nav gets factual deleted-branch error
  git(f.devB, 'push', 'origin', '--delete', 'feat/nav');
  await panelA.send({ command: 'pullBranch', sourceBranch: 'feat/nav' });
  assert.ok(panelA.notices('error').some(n => /does not exist|deleted/i.test(n.text)));

  // Detached HEAD reports clear detached state without crashing
  const headSha = git(f.devA, 'rev-parse', 'HEAD');
  git(f.devA, 'checkout', '--detach', headSha);
  await panelA.send({ command: 'refresh' });
  assert.equal(panelA.lastState().detached, true);
  assert.match(panelA.lastState().error, /detached HEAD/i);
  git(f.devA, 'switch', 'main');

  // Stale async response guard: bumping stateGeneration while collectAndPost is in flight drops older state
  const beforeCount = panelA.messages.filter(m => m.type === 'state').length;
  const inflight = panelA.provider.collectAndPost();
  panelA.provider.stateGeneration += 5;
  await inflight;
  assert.equal(panelA.messages.filter(m => m.type === 'state').length, beforeCount, 'stale async state must be dropped');
});

test('Pull Request workflow validates head/base explicitly, detects existing PR, creates new PR, and enforces GitHub permissions & branch protections on delete', async t => {
  const f = makeTeamFixture(t);
  const ghUrl = 'https://github.com/acme/next-app.git';
  git(f.devA, 'remote', 'set-url', 'origin', ghUrl);
  git(f.devA, 'config', `url.${f.remote}.insteadOf`, ghUrl);
  git(f.devA, 'switch', '-c', 'feat/api');
  fs.writeFileSync(path.join(f.devA, 'route.ts'), 'export async function GET() { return Response.json({ ok: true }); }\n');

  let openPrs = [];
  let repoPermissions = { push: true, admin: false, maintain: false };
  let protectedBranches = new Set();
  const createdRequests = [];
  const apiCredentials = [];
  let activeToken = 'fixture-alice';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/user') {
        apiCredentials.push(req.headers.authorization);
        const account = req.headers.authorization === 'Bearer fixture-bob'
          ? { id: 71, login: 'bob-test', name: 'Bob Developer' }
          : { id: 68, login: 'alice-test', name: 'Alice Developer' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(account));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/next-app/pulls') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(openPrs));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/acme/next-app/pulls') {
        apiCredentials.push(req.headers.authorization);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        createdRequests.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 42, title: body.title, state: 'open', html_url: 'https://github.com/acme/next-app/pull/42' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/next-app') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ default_branch: 'main', permissions: repoPermissions }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/repos/acme/next-app/branches/')) {
        const branch = decodeURIComponent(url.pathname.split('/').slice(5).join('/'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: branch, protected: protectedBranches.has(branch) }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  const authentication = new GitHubCliSession({
    readToken: async () => activeToken,
    request: (method, endpoint, options) => requestGitHub(method, endpoint, { ...options, apiBase }),
  });
  const panel = createPanel(f.devA, { apiBase, authentication });
  await panel.send({ command: 'commit', message: 'feat(api): add health route', files: ['route.ts'] });
  await panel.send({ command: 'push' });
  assert.equal(git(f.remote, 'show', '-s', '--format=%an <%ae>', 'feat/api'), 'Alice Developer <68+alice-test@users.noreply.github.com>');
  assert.deepEqual(apiCredentials, ['Bearer fixture-alice'], 'routine refresh and push do not repeatedly resolve the same account');

  // 1. Missing base branch must NEVER silently substitute main
  await panel.send({ command: 'createPullRequest', head: 'feat/api', base: '', title: 'Add health route' });
  assert.ok(panel.notices('error').some(n => /Select both/i.test(n.text)));
  assert.equal(createdRequests.length, 0);

  // 2. Identical head & base refused
  await panel.send({ command: 'createPullRequest', head: 'feat/api', base: 'feat/api', title: 'Same' });
  assert.equal(createdRequests.length, 0);

  // 3. Existing open PR detected without creating duplicate
  openPrs = [{ number: 17, title: 'Existing PR', state: 'open', html_url: 'https://github.com/acme/next-app/pull/17' }];
  await panel.send({ command: 'createPullRequest', head: 'feat/api', base: 'main', title: 'Add health route' });
  assert.equal(createdRequests.length, 0);
  assert.ok(panel.notices('warn').some(n => /#17/.test(n.text)));

  // 4. Creates PR cleanly when none exists
  openPrs = [];
  await panel.send({ command: 'createPullRequest', head: 'feat/api', base: 'main', title: 'feat(api): add health route', body: 'Ready for review' });
  assert.equal(createdRequests.length, 1);
  assert.deepEqual({ head: createdRequests[0].head, base: createdRequests[0].base }, { head: 'feat/api', base: 'main' });
  assert.ok(panel.notices('ok').some(n => /#42/.test(n.text) && n.text.includes('https://github.com/acme/next-app/pull/42') && n.sticky === true),
    'the message with the Pull Request link stays on screen');
  assert.deepEqual(apiCredentials, ['Bearer fixture-alice', 'Bearer fixture-alice']);

  activeToken = 'fixture-bob';
  fs.writeFileSync(path.join(f.devA, 'bob.ts'), 'export const port = 3000;\n');
  await panel.send({ command: 'commit', message: 'Add the local port', files: ['bob.ts'] });
  await panel.send({ command: 'push' });
  assert.equal(git(f.remote, 'show', '-s', '--format=%an <%ae>', 'feat/api'), 'Bob Developer <71+bob-test@users.noreply.github.com>');
  await panel.send({ command: 'createPullRequest', head: 'feat/api', base: 'main', title: 'Review local port' });
  assert.deepEqual(apiCredentials.slice(-2), ['Bearer fixture-bob', 'Bearer fixture-bob']);

  // 5. GitHub permission check blocks remote delete when push/admin are false (never inferred from username!)
  git(f.devA, 'switch', 'main');
  repoPermissions = { push: false, admin: false, maintain: false };
  await panel.send({ command: 'deleteBranches', branches: ['feat/api'], scope: 'remote' });
  assert.ok(panel.notices('error').some(n => /lack push\/admin permissions/i.test(n.text)));
  assert.ok(git(f.remote, 'rev-parse', 'refs/heads/feat/api'));

  // 6. GitHub branch protection blocks remote delete
  repoPermissions = { push: true, admin: false, maintain: false };
  protectedBranches.add('feat/api');
  await panel.send({ command: 'deleteBranches', branches: ['feat/api'], scope: 'remote' });
  assert.ok(panel.notices('error').some(n => /protected by GitHub branch protection/i.test(n.text)));
  assert.ok(git(f.remote, 'rev-parse', 'refs/heads/feat/api'));

  // 7. Scoped local-only delete removes local branch and keeps remote branch intact
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  protectedBranches.clear();
  await panel.send({ command: 'deleteBranches', branches: ['feat/api'], scope: 'local' });
  assert.throws(() => git(f.devA, 'rev-parse', '--verify', 'refs/heads/feat/api'));
  assert.ok(git(f.remote, 'rev-parse', '--verify', 'refs/heads/feat/api'), 'local-only delete must keep remote branch');

  // 8. Scoped remote-only delete removes remote branch
  await panel.send({ command: 'deleteBranches', branches: ['feat/api'], scope: 'remote' });
  assert.throws(() => git(f.remote, 'rev-parse', '--verify', 'refs/heads/feat/api'));
  const backups = git(f.devA, 'for-each-ref', '--format=%(refname)', 'refs/workstation-backup/feat/api-*').split(/\r?\n/);
  assert.equal(new Set(backups).size, 2, 'Both operations in the same second have their own recoverable backup');
});

test('Branch deletion blocks branches checked out in another Git worktree and reports partial outcomes for both-scope failures', async t => {
  const f = makeTeamFixture(t);
  git(f.devA, 'branch', 'wt-branch');
  const wtDir = path.join(f.base, 'extra-worktree');
  git(f.devA, 'worktree', 'add', wtDir, 'wt-branch');
  t.after(() => { try { git(f.devA, 'worktree', 'remove', '--force', wtDir); } catch {} });

  const panel = createPanel(f.devA);
  await panel.send({ command: 'deleteBranches', branches: ['wt-branch'], scope: 'local' });
  assert.ok(panel.notices('error').some(n => /another worktree/i.test(n.text)));
  assert.ok(git(f.devA, 'rev-parse', '--verify', 'refs/heads/wt-branch'));

  // Partial outcome test: local delete succeeds while remote delete is rejected by pre-receive hook
  git(f.devA, 'branch', 'partial-branch');
  git(f.devA, 'push', 'origin', 'partial-branch');
  const hook = path.join(f.remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho "remote delete forbidden" >&2\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  await panel.send({ command: 'deleteBranches', branches: ['partial-branch'], scope: 'both' });
  assert.throws(() => git(f.devA, 'rev-parse', '--verify', 'refs/heads/partial-branch'), 'local delete succeeded');
  assert.ok(git(f.remote, 'rev-parse', '--verify', 'refs/heads/partial-branch'), 'remote delete failed as simulated');
  assert.ok(panel.notices('warn').some(n => /local deleted;.*GitHub:/i.test(n.text)), 'partial outcome must be reported accurately');
});

test('Commit suggestion derives from actual diff, redacts secrets, uses optional AI or local fallback, and webview Tab accepts only when empty without auto-committing', async t => {
  const f = makeTeamFixture(t);
  fs.writeFileSync(path.join(f.devA, 'src-auth.ts'), 'export function login() { const token = "sk-secret1234567890abcdef"; return true; }\n');
  fs.writeFileSync(path.join(f.devA, '.env'), 'API_KEY=supersecret\n');

  assert.equal(redactDiffText('Authorization: Bearer secret_abc_123456').includes('secret_abc_123456'), false);

  // Deterministic local fallback when AI is unavailable/disabled
  const panelLocal = createPanel(f.devA);
  const stateLocal = { changedFiles: [{ file: 'src-auth.ts', status: '??', secret: false }, { file: '.env', status: '??', secret: true }] };
  const localRes = await suggestCommitMessage(panelLocal.provider, f.devA, stateLocal, ['src-auth.ts', '.env']);
  assert.equal(localRes.source, 'local');
  assert.match(localRes.suggestion, /src-auth\.ts/);
  assert.equal(localRes.files.includes('.env'), false, 'secret files must never be included in commit suggestion');

  // Optional AI path via workstationStability.generateText redacts secrets before sending
  let capturedPrompt = '';
  const panelAi = createPanel(f.devA, {
    commands: {
      'workstationStability.generateText': async payload => {
        capturedPrompt = payload.userPrompt;
        return { ok: true, text: 'feat(auth): add login helper' };
      },
    },
  });
  const aiRes = await suggestCommitMessage(panelAi.provider, f.devA, stateLocal, ['src-auth.ts']);
  assert.equal(aiRes.source, 'ai');
  assert.equal(aiRes.suggestion, 'feat(auth): add login helper');
  assert.equal(capturedPrompt.includes('sk-secret1234567890abcdef'), false);

  // Webview Tab behavior: Tab accepts active suggestion when textarea is empty (never auto-commits/pushes),
  // and keeps normal Tab navigation once manual text exists or suggestion is inactive.
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.value = ''; this.hidden = false; this.listeners = {}; }
    set innerHTML(_v) { this.children = []; }
    appendChild(c) { this.children.push(c); if (this.tag === 'select' && (this.children.length === 1 || c.selected)) this.value = c.value; }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    addEventListener(n, fn) { this.listeners[n] = fn; }
    setAttribute(n, v) { this[n] = String(v); }
    removeAttribute(n) { delete this[n]; }
    querySelector() { return new El('span'); }
    querySelectorAll(sel) { return this.children.flatMap(c => [c, ...c.querySelectorAll(sel)]).filter(c => c.tag === sel); }
  }
  const map = new Map();
  const posted = [];
  const doc = {
    createElement: tag => new El(tag),
    getElementById: id => { if (!map.has(id)) map.set(id, new El(['branchSelect', 'newBranchBase', 'pullSource', 'prHead', 'prBase', 'deleteScope'].includes(id) ? 'select' : 'div')); return map.get(id); },
    querySelectorAll: () => [],
    addEventListener() {},
    visibilityState: 'visible',
  };
  let messageHandler = null;
  const ctx = {
    document: doc,
    UI: ENGLISH,
    acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) }),
    window: { addEventListener: (e, fn) => { if (e === 'message') messageHandler = fn; } },
    setInterval() {},
    JSON, Object, Array, Map, Set, Boolean, String,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(panelRoot, 'src/webview/view.js'), 'utf8'), ctx);
  messageHandler({
    data: {
      type: 'state',
      state: {
        root: f.devA, isRepo: true, branch: 'main', repoName: 'acme/next-app', remote: 'https://github.com/acme/next-app.git',
        isGitHub: true, defaultBranch: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main',
        branches: [{ name: 'main', isLocal: true, isRemote: true, isCurrent: true, isDefault: true }],
        changedFiles: [{ file: 'src-auth.ts', status: '??', secret: false }],
        conflicts: [], mergeInProgress: false, rebaseInProgress: false, hasCommits: true, remoteBranchExists: true, ahead: 0, behind: 0, error: null,
      },
    },
  });
  const req = posted.find(m => m.command === 'suggestCommit');
  assert.ok(req, 'webview requests debounced commit suggestion');
  messageHandler({ data: { type: 'commitSuggestion', requestId: req.requestId, suggestion: 'feat(auth): add login helper', source: 'local' } });
  assert.equal(doc.getElementById('commitSuggestionBar').hidden, false);

  let prevented = false;
  ctx.handleCommitKeydown({ key: 'Tab', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.getElementById('commitMessage').value, 'feat(auth): add login helper');
  assert.equal(posted.some(m => m.command === 'commit' || m.command === 'push'), false, 'Tab must never auto-commit or auto-push');

  // Pressing Tab again now that text is in the textarea preserves normal Tab navigation
  let preventedSecond = false;
  ctx.handleCommitKeydown({ key: 'Tab', preventDefault() { preventedSecond = true; } });
  assert.equal(preventedSecond, false, 'normal Tab navigation preserved when no suggestion is active');

  // Editing the same checked file updates diffStamp -> webview requests a fresh commit suggestion automatically
  doc.getElementById('commitMessage').value = '';
  const suggestCountBefore = posted.filter(m => m.command === 'suggestCommit').length;
  messageHandler({
    data: {
      type: 'state',
      state: {
        root: f.devA, isRepo: true, branch: 'main', repoName: 'acme/next-app', remote: 'https://github.com/acme/next-app.git',
        isGitHub: true, defaultBranch: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main',
        branches: [{ name: 'main', isLocal: true, isRemote: true, isCurrent: true, isDefault: true }],
        changedFiles: [{ file: 'src-auth.ts', status: '??', secret: false }],
        diffStamp: 'src-auth.ts:??:220:1700000002000',
        conflicts: [], mergeInProgress: false, rebaseInProgress: false, hasCommits: true, remoteBranchExists: true, ahead: 0, behind: 0, error: null,
      },
    },
  });
  const suggestReqsAfter = posted.filter(m => m.command === 'suggestCommit');
  assert.equal(suggestReqsAfter.length, suggestCountBefore + 1, 'diffStamp change must re-request commit suggestion for same checked file');
  assert.ok(suggestReqsAfter.at(-1).requestId > req.requestId);

  // Unified top repo+author card with crisp inline SVG icons — no duplicate bottom footer
  const html = renderHtml();
  assert.doesNotMatch(html, /ext-footer|Antigravity Workstation|m-safarov|Расширение:|Extension:/);
  assert.match(html, /id="repoCard"[\s\S]*id="repoSummary"[\s\S]*id="authorIcon"[\s\S]*id="authorLine"/);
  assert.match(html, /id="noticeIcon"/);
  const avatarUrl = 'https://avatars.githubusercontent.com/u/4242?v=4';
  messageHandler({ data: { type: 'account', unavailable: false, account: { login: 'monalisa', name: 'Mona Lisa', avatarUrl } } });
  assert.equal(doc.getElementById('accountName').textContent, 'Mona Lisa');
  assert.equal(doc.getElementById('accountHandle').textContent, '@monalisa · GitHub CLI');
  assert.equal(doc.getElementById('accountAvatar').src, avatarUrl);
  assert.equal(doc.getElementById('switchAccountButton').hidden, false);
  messageHandler({ data: { type: 'account', account: null, unavailable: false } });
  assert.equal(doc.getElementById('accountAvatar').src, undefined);
  assert.equal(doc.getElementById('accountAvatar').hidden, true);
  assert.equal(doc.getElementById('signInAccountButton').hidden, false);

  // Multi-remote pullSource includes secondary remotes (upstream/release) and sends explicit sourceRemote + sourceBranch
  messageHandler({
    data: {
      type: 'state',
      state: {
        root: f.devA, isRepo: true, branch: 'main', repoName: 'acme/next-app', remote: 'https://github.com/acme/next-app.git',
        remotes: ['origin', 'upstream'],
        isGitHub: true, defaultBranch: 'main', upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main',
        branches: [{ name: 'main', isLocal: true, isRemote: true, isCurrent: true, isDefault: true }],
        remoteBranches: [
          { remote: 'origin', branch: 'main', ref: 'origin/main' },
          { remote: 'upstream', branch: 'release', ref: 'upstream/release' },
        ],
        changedFiles: [], conflicts: [], mergeInProgress: false, rebaseInProgress: false, hasCommits: true, remoteBranchExists: true, ahead: 0, behind: 0, error: null,
      },
    },
  });
  const pullSelect = doc.getElementById('pullSource');
  assert.equal(pullSelect.children.length, 2);
  assert.equal(pullSelect.children[1].textContent, 'upstream/release');
  pullSelect.value = pullSelect.children[1].value;
  pullSelect.listeners.change();
  assert.equal(doc.getElementById('pullSummary').textContent, 'upstream/release → main');
  doc.getElementById('pullButton').listeners.click();
  const pullMsg = posted.filter(m => m.command === 'pullBranch').at(-1);
  assert.deepEqual({ sourceRemote: pullMsg.sourceRemote, sourceBranch: pullMsg.sourceBranch }, { sourceRemote: 'upstream', sourceBranch: 'release' });

  // The author line shows ONCE in the top card with warning vs verified SVG icon.
  const authorLine = () => doc.getElementById('authorLine').textContent;
  messageHandler({ data: { type: 'author', author: { name: 'Mona', source: 'git', github: false } } });
  assert.equal(authorLine(), 'Commit author: Mona · not a GitHub account: sign in to GitHub');
  assert.match(doc.getElementById('authorRow').className, /author-warn/);
  messageHandler({ data: { type: 'author', author: { name: '', source: 'none', github: false } } });
  assert.equal(authorLine(), 'Commit author: not set: sign in to GitHub');
  messageHandler({ data: { type: 'author', author: { name: 'monalisa', source: 'account' } } });
  assert.equal(authorLine(), 'Commit author: monalisa · GitHub CLI account');
  assert.equal(doc.getElementById('authorRow').className, 'author-row');
  messageHandler({ data: { type: 'author', author: { name: '', source: 'none' } } });
  assert.equal(authorLine(), 'Commit author: not set: connect a GitHub repository');
});

test('Local offline diff-aware commit suggestions produce distinct, specific messages across real change types without any API key', async t => {
  const f = makeTeamFixture(t);
  const panel = createPanel(f.devA);
  const write = (rel, content) => {
    const full = path.join(f.devA, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  // Seed baseline tracked files for modification scenarios
  write('package.json', '{\n  "name": "demo-app",\n  "version": "1.0.0",\n  "dependencies": {\n    "react": "^19.0.0"\n  }\n}\n');
  write('components/PriceBadge.tsx', 'export function PriceBadge({ price }: { price: number }) {\n  return (\n    <span className="px-2 py-1 bg-slate-100">{price}</span>\n  );\n}\n');
  write('lib/pricing.ts', [
    'export function parseDiscount(raw: string) {',
    '  const num = Number(raw);',
    '  const pct = num / 100;',
    '  return pct;',
    '}',
    '',
  ].join('\n'));
  write('docs/DEPLOY.md', '# Deploy\n\nInitial notes.\n');
  git(f.devA, 'add', '.');
  git(f.devA, 'commit', '-m', 'chore: seed files for diff-aware commit tests');

  // 1. New Next.js App Router POST handler
  write('app/api/orders/route.ts', 'export async function POST(req: Request) {\n  const body = await req.json();\n  return Response.json({ id: body.id }, { status: 201 });\n}\n');
  const s1 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'app/api/orders/route.ts', status: '??', secret: false }],
  }, ['app/api/orders/route.ts']);
  assert.equal(s1.source, 'local');
  assert.equal(s1.suggestion, 'feat(api/orders): add POST handler');

  // 2. New 1-line React component with className (must be feat component, NOT style-only)
  write('components/StatusPill.tsx', 'export const StatusPill: React.FC = () => <span className="px-2 py-1 rounded">OK</span>;\n');
  const s2 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'components/StatusPill.tsx', status: '??', secret: false }],
  }, ['components/StatusPill.tsx']);
  assert.equal(s2.suggestion, 'feat(components): add StatusPill component');

  // 3. New Prisma model
  write('prisma/schema.prisma', 'model Invoice {\n  id String @id @default(cuid())\n  total Int\n}\n');
  const s3 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'prisma/schema.prisma', status: '??', secret: false }],
  }, ['prisma/schema.prisma']);
  assert.equal(s3.suggestion, 'feat(prisma): add Invoice model');

  // 4. package.json adding dependency
  write('package.json', '{\n  "name": "demo-app",\n  "version": "1.0.0",\n  "dependencies": {\n    "react": "^19.0.0",\n    "zod": "^3.24.0"\n  }\n}\n');
  const s4 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'package.json', status: ' M', secret: false }],
  }, ['package.json']);
  assert.equal(s4.suggestion, 'chore(deps): add zod');

  // 5. Tailwind-only styling edit on existing component
  write('components/PriceBadge.tsx', 'export function PriceBadge({ price }: { price: number }) {\n  return (\n    <span className="px-3 py-1.5 bg-emerald-600 text-white rounded-md">{price}</span>\n  );\n}\n');
  const s5 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'components/PriceBadge.tsx', status: ' M', secret: false }],
  }, ['components/PriceBadge.tsx']);
  assert.equal(s5.suggestion, 'style(components): update styling in PriceBadge.tsx');

  // 6. Bug-fix guard inside existing function (hunk context detects parseDiscount + fix signal)
  write('lib/pricing.ts', [
    'export function parseDiscount(raw: string) {',
    '  if (!raw) return null;',
    '  const num = Number(raw);',
    '  const pct = num / 100;',
    '  return pct;',
    '}',
    '',
  ].join('\n'));
  const s6 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'lib/pricing.ts', status: ' M', secret: false }],
  }, ['lib/pricing.ts']);
  assert.equal(s6.suggestion, 'fix(lib): guard edge cases in parseDiscount');

  // 7. Markdown docs heading addition
  write('docs/DEPLOY.md', '# Deploy\n\nInitial notes.\n\n## Production Checklist\n\nVerify env vars.\n');
  const s7 = await suggestCommitMessage(panel.provider, f.devA, {
    changedFiles: [{ file: 'docs/DEPLOY.md', status: ' M', secret: false }],
  }, ['docs/DEPLOY.md']);
  assert.equal(s7.suggestion, 'docs(docs): document Production Checklist');

  // All 7 suggestions must be distinct and within 72 chars
  const all = [s1, s2, s3, s4, s5, s6, s7].map(item => item.suggestion);
  assert.equal(new Set(all).size, 7, `expected 7 distinct suggestions, got: ${JSON.stringify(all)}`);
  for (const line of all) assert.ok(line.length > 8 && line.length <= 72, `invalid length: ${line}`);

  // Untracked file preview redacts Google/OpenAI keys before analysis or AI prompt
  const syntheticKey = ['AQ', 'TestFakeKeyValue1234567890'].join('.');
  write('lib/leak-check.ts', `export const cfg = { key: "${syntheticKey}" };\n`);
  const safePreview = await readSafeDiffForFiles(f.devA, ['lib/leak-check.ts'], new Map([['lib/leak-check.ts', '??']]));
  assert.equal(safePreview.diff.includes(syntheticKey), false);
  assert.ok(safePreview.diff.includes('[REDACTED]'));
});

test('The repository card is an accordion: closed by default, Enter or Space toggles it, the choice is kept and Refresh never toggles it', () => {
  const { ENGLISH: english, renderHtml: html } = require(path.join(panelRoot, 'src/webview-html.js'));
  assert.match(html(), /id="repoCard"[\s\S]*id="repoToggle" role="button" tabindex="0" aria-expanded="false"[\s\S]*class="chevron"[\s\S]*id="repoSummary"[\s\S]*data-command="fetch"[\s\S]*id="authorRow"/);
  const load = saved => {
    class El {
      constructor(id, tag) { this.id = id; this.tag = tag; this.children = []; this.dataset = {}; this.value = ''; this.hidden = false; this.listeners = {}; this.className = ''; this.attributes = {}; }
      set innerHTML(_v) { this.children = []; }
      appendChild(c) { this.children.push(c); }
      append(...cs) { cs.forEach(c => this.appendChild(c)); }
      addEventListener(n, fn) { this.listeners[n] = fn; }
      setAttribute(n, v) { this.attributes[n] = String(v); }
      querySelector() { return new El('', 'span'); }
      querySelectorAll() { return []; }
    }
    const map = new Map(), store = { value: saved };
    const doc = {
      createElement: tag => new El('', tag),
      getElementById: id => { if (!map.has(id)) map.set(id, new El(id, ['branchSelect', 'newBranchBase', 'pullSource', 'prHead', 'prBase', 'deleteScope'].includes(id) ? 'select' : 'div')); return map.get(id); },
      querySelectorAll: () => [], addEventListener() {}, visibilityState: 'visible',
    };
    const ctx = { document: doc, UI: english, window: { addEventListener() {} }, setInterval() {}, JSON, Object, Array, Map, Set, Boolean, String,
      acquireVsCodeApi: () => ({ postMessage() {}, getState: () => store.value, setState: value => { store.value = JSON.parse(JSON.stringify(value)); } }) };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(panelRoot, 'src/webview/view.js'), 'utf8'), ctx);
    return { card: doc.getElementById('repoCard'), toggle: doc.getElementById('repoToggle'), store };
  };
  const { card, toggle, store } = load(undefined);
  assert.equal(card.className, 'repo-card', 'closed by default');
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  const key = (name, target = toggle) => { let prevented = false; toggle.listeners.keydown({ key: name, target, preventDefault() { prevented = true; } }); return prevented; };
  assert.equal(key('Enter'), true);
  assert.equal(card.className, 'repo-card open', 'Enter opens it');
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  assert.equal(store.value.repoOpen, true, 'the choice is kept while the panel lives');
  key(' ');
  assert.equal(card.className, 'repo-card', 'Space closes it');
  assert.equal(key('Enter', { id: 'refresh' }), false, 'Enter on the Refresh button inside the row is that button\'s own');
  assert.equal(card.className, 'repo-card');
  key('a');
  assert.equal(card.className, 'repo-card', 'other keys do nothing');
  assert.equal(load({ repoOpen: true }).card.className, 'repo-card open', 'a panel rebuilt after it was opened opens again');
});

test('A plain success message leaves after 5 seconds; errors, warnings, progress and sticky messages stay', () => {
  const { ENGLISH: english } = require(path.join(panelRoot, 'src/webview-html.js'));
  class El {
    constructor(id, tag) { this.id = id; this.tag = tag; this.children = []; this.dataset = {}; this.value = ''; this.hidden = false; this.listeners = {}; this.className = ''; this.attributes = {}; }
    set innerHTML(_v) { this.children = []; }
    appendChild(c) { this.children.push(c); }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    addEventListener(n, fn) { this.listeners[n] = fn; }
    setAttribute(n, v) { this.attributes[n] = String(v); }
    querySelector() { return new El('', 'span'); }
    querySelectorAll() { return []; }
  }
  const map = new Map(), timers = new Map();
  let nextTimer = 0, onMessage = null;
  const doc = {
    createElement: tag => new El('', tag),
    getElementById: id => { if (!map.has(id)) map.set(id, new El(id, ['branchSelect', 'newBranchBase', 'pullSource', 'prHead', 'prBase', 'deleteScope'].includes(id) ? 'select' : 'div')); return map.get(id); },
    querySelectorAll: () => [], addEventListener() {}, visibilityState: 'visible', documentElement: new El('html', 'html'),
  };
  const ctx = { document: doc, UI: english, window: { addEventListener: (name, fn) => { if (name === 'message') onMessage = fn; } }, setInterval() {},
    setTimeout: (fn, ms) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; }, clearTimeout: id => timers.delete(id),
    JSON, Object, Array, Map, Set, Boolean, String, acquireVsCodeApi: () => ({ postMessage() {}, getState: () => undefined, setState() {} }) };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(panelRoot, 'src/webview/view.js'), 'utf8'), ctx);
  const notice = doc.getElementById('notice');
  const hideTimers = () => [...timers].filter(([, timer]) => timer.ms === 5000);
  const runHideTimers = () => { for (const [id, timer] of hideTimers()) { timers.delete(id); timer.fn(); } };
  const show = (level, text, extra = {}) => onMessage({ data: { type: 'notice', level, text, ...extra } });

  show('ok', 'Branch "next-3" was created from "main".');
  assert.equal(notice.hidden, false, 'the message is shown first');
  assert.equal(hideTimers().length, 1, 'one hide timer of 5 seconds');
  runHideTimers();
  assert.equal(notice.hidden, true, 'a plain success message leaves by itself');

  // With the pointer over the panel the message waits, so nothing moves under a click; it leaves with the pointer.
  show('ok', 'Pushed to origin/next-3.');
  doc.documentElement.listeners.mousemove();
  runHideTimers();
  assert.equal(notice.hidden, false, 'the message stays while the pointer is over the panel');
  doc.documentElement.listeners.mouseleave();
  assert.equal(notice.hidden, true, 'it leaves when the pointer leaves the panel');
  doc.documentElement.listeners.mouseleave();
  show('ok', 'Commit created (abc1234).');
  runHideTimers();
  assert.equal(notice.hidden, true, 'with the pointer outside it leaves after 5 seconds');

  show('ok', 'Commit created (abc1234).');
  show('error', 'Push failed.');
  assert.equal(hideTimers().length, 0, 'a new message cancels the earlier hide timer');
  runHideTimers();
  assert.equal(notice.hidden, false, 'an error stays until the next action');
  assert.equal(doc.getElementById('noticeText').textContent, 'Push failed.');

  for (const [level, extra] of [['warn', {}], ['info', {}], ['ok', { sticky: true }], ['ok', { action: 'signIn' }]]) {
    show(level, 'A message that stays.', extra);
    assert.equal(hideTimers().length, 0, level + ' ' + JSON.stringify(extra) + ' gets no hide timer');
    assert.equal(notice.hidden, false);
  }
  show('clear', '');
  assert.equal(notice.hidden, true, 'clear still hides at once');
});

test('Success messages with a link, a backup or kept changes are sticky; a plain one is not', () => {
  const branchesSource = fs.readFileSync(path.join(panelRoot, 'src/actions/branches.js'), 'utf8');
  const report = vm.runInNewContext('(' + branchesSource.match(/function deletionReport[\s\S]*?\n}/)[0] + ')', { tr: (ru, en) => en });
  assert.equal(report(['old'], [], [], null).sticky, false, 'a plain deletion message leaves by itself');
  assert.equal(report(['old'], [], [], null).action, undefined, 'a plain deletion message has no restore action');
  const backedUp = report(['old'], [], [{ ref: 'refs/workstation-backup/old' }], null);
  assert.equal(backedUp.sticky, true, 'a backup note stays');
  assert.equal(backedUp.action, 'restoreBranch', 'a backup note attaches restoreBranch action');
  assert.deepEqual(JSON.parse(JSON.stringify(backedUp.actionPayload)), { ref: 'refs/workstation-backup/old' });
  assert.equal(report(['old'], [], [], 'feature').sticky, true, 'a kept-changes note stays');
  assert.match(
    branchesSource,
    /if \(report\.sticky\) extra\.sticky = true;\s*if \(report\.action\) extra\.action = report\.action;\s*if \(report\.actionPayload\) extra\.actionPayload = report\.actionPayload;\s*panel\.notice\(report\.level, report\.text, extra\);/,
  );
  assert.match(branchesSource, /panel\.notice\('ok', text, kept \|\| restored === 'restored' \|\| restored === 'conflict' \? \{ sticky: true \} : \{\}\)/);
  assert.match(fs.readFileSync(path.join(panelRoot, 'src/actions/pull-requests.js'), 'utf8'), /\{ clear: \['prTitle', 'prBody'\], sticky: true \}/, 'the message with the Pull Request link stays');
  assert.match(fs.readFileSync(path.join(panelRoot, 'src/actions/commit-push.js'), 'utf8'), /Open a Pull Request in the section below\.`\), \{ sticky: true \}\)/);
});

test('view.js account card initials/error fallback, status dot, non-blocking openProfile, new buttons, and showNotice actionPayload dispatch', () => {
  class El {
    constructor(id, tag) {
      this.id = id;
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.tabIndex = -1;
      this.className = '';
      this.textContent = '';
      this.attributes = {};
      this.listeners = {};
    }
    set innerHTML(_v) { this.children = []; }
    appendChild(c) { this.children.push(c); if (this.tag === 'select' && (this.children.length === 1 || c.selected)) this.value = c.value; }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    addEventListener(n, fn) { this.listeners[n] = fn; }
    setAttribute(n, v) { this.attributes[n] = String(v); }
    removeAttribute(n) { delete this.attributes[n]; delete this[n]; }
    closest(sel) {
      if (sel === '[data-command]' && this.dataset.command) return this;
      if (sel === '#repoToggle' && this.id === 'repoToggle') return this;
      return null;
    }
    querySelector() { return new El('', 'span'); }
    querySelectorAll(sel) { return this.children.flatMap(c => [c, ...c.querySelectorAll(sel)]).filter(c => c.tag === sel); }
  }
  const map = new Map();
  const posted = [];
  const docListeners = {};
  const buttonIds = new Set(['commitButton', 'undoCommitButton', 'pushButton', 'syncButton', 'pullButton', 'newBranchButton', 'createPrButton', 'deleteButton', 'restoreBranchButton', 'openGitHubButton', 'noticeAction', 'signInAccountButton', 'switchAccountButton', 'retryAccountButton']);
  const selectIds = new Set(['branchSelect', 'newBranchBase', 'pullSource', 'prHead', 'prBase', 'deleteScope']);
  const doc = {
    createElement: tag => new El('', tag),
    getElementById: id => {
      if (!map.has(id)) {
        const tag = selectIds.has(id) ? 'select' : (buttonIds.has(id) ? 'button' : 'div');
        const el = new El(id, tag);
        if (id === 'openGitHubButton') el.dataset.command = 'openOnGitHub';
        if (id === 'undoCommitButton') el.dataset.command = 'undoLastCommit';
        if (id === 'restoreBranchButton') el.dataset.command = 'restoreBranch';
        map.set(id, el);
      }
      return map.get(id);
    },
    querySelectorAll: sel => {
      if (sel.includes('button')) return [...map.values()].filter(el => el.tag === 'button' || el.tag === 'select' || el.tag === 'input' || el.tag === 'textarea');
      return [];
    },
    addEventListener: (n, fn) => { docListeners[n] = fn; },
    visibilityState: 'visible',
  };
  let messageHandler = null;
  const ctx = {
    document: doc,
    UI: ENGLISH,
    acquireVsCodeApi: () => ({ postMessage: m => posted.push(JSON.parse(JSON.stringify(m))) }),
    window: { addEventListener: (e, fn) => { if (e === 'message') messageHandler = fn; } },
    setInterval() {},
    JSON, Object, Array, Map, Set, Boolean, String,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(panelRoot, 'src/webview/view.js'), 'utf8'), ctx);

  const avatar = doc.getElementById('accountAvatar');
  const initials = doc.getElementById('accountInitials');
  const statusDot = doc.getElementById('accountStatusDot');
  const profile = doc.getElementById('accountProfile');

  // 1. Initials fallback when avatarUrl is absent + status dot visible
  messageHandler({ data: { type: 'account', unavailable: false, account: { login: 'monalisa', name: 'Mona Lisa' } } });
  assert.equal(avatar.hidden, true);
  assert.equal(initials.hidden, false);
  assert.equal(initials.textContent, 'ML');
  assert.equal(statusDot.hidden, false);
  assert.equal(profile.className, 'account-profile clickable');
  assert.equal(profile.tabIndex, 0);

  // Single-word login fallback when name is absent
  messageHandler({ data: { type: 'account', unavailable: false, account: { login: 'octocat', name: '' } } });
  assert.equal(initials.textContent, 'OC');
  assert.equal(initials.hidden, false);

  // 2. Avatar present initially, then falls back to initials on image 'error' event
  const avatarUrl = 'https://avatars.githubusercontent.com/u/4242?v=4&s=64';
  messageHandler({ data: { type: 'account', unavailable: false, account: { login: 'monalisa', name: 'Mona Lisa', avatarUrl } } });
  assert.equal(avatar.hidden, false);
  assert.equal(avatar.src, avatarUrl);
  assert.equal(initials.hidden, true);
  assert.equal(initials.textContent, 'ML');
  avatar.listeners.error();
  assert.equal(avatar.hidden, true, 'avatar hides on load error');
  assert.equal(initials.hidden, false, 'initials reveal on avatar load error');

  // 3. Clicking and pressing Enter / Space on #accountProfile posts openProfile WITHOUT locking UI (busy stays false)
  const baseState = (overrides = {}) => ({
    root: '/tmp/repo', isRepo: true, branch: 'main', repoName: 'acme/app',
    remote: 'https://github.com/acme/app.git', isGitHub: true, defaultBranch: 'main',
    upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main',
    branches: [{ name: 'main', isLocal: true, isRemote: true, isCurrent: true, isDefault: true }],
    backupRefs: [], changedFiles: [], conflicts: [],
    mergeInProgress: false, rebaseInProgress: false, hasCommits: true, remoteBranchExists: true,
    ahead: 0, behind: 0, canUndoCommit: false, busy: false, error: null,
    ...overrides,
  });
  messageHandler({ data: { type: 'state', state: baseState({ ahead: 1, canUndoCommit: true }) } });
  posted.length = 0;
  profile.listeners.click();
  let enterPrevented = false;
  profile.listeners.keydown({ key: 'Enter', preventDefault() { enterPrevented = true; } });
  let spacePrevented = false;
  profile.listeners.keydown({ key: ' ', preventDefault() { spacePrevented = true; } });
  assert.equal(enterPrevented, true);
  assert.equal(spacePrevented, true);
  assert.deepEqual(posted, [
    { command: 'openProfile', login: 'monalisa' },
    { command: 'openProfile', login: 'monalisa' },
    { command: 'openProfile', login: 'monalisa' },
  ]);
  assert.equal(doc.getElementById('undoCommitButton').disabled, false, 'openProfile must not lock UI controls as busy');

  // 4. Signed-out / unavailable states hide status dot and disable clickable profile
  messageHandler({ data: { type: 'account', account: null, unavailable: false } });
  assert.equal(statusDot.hidden, true);
  assert.equal(initials.hidden, true);
  assert.equal(profile.tabIndex, -1);
  assert.equal(profile.className, 'account-profile');
  posted.length = 0;
  profile.listeners.click();
  assert.deepEqual(posted, [], 'clicking signed-out profile posts nothing');

  messageHandler({ data: { type: 'account', account: null, unavailable: true } });
  assert.equal(statusDot.hidden, true);

  // 5. #openGitHubButton, #undoCommitButton, and #restoreBranchButton visibility + count + click dispatch
  const openGhBtn = doc.getElementById('openGitHubButton');
  const undoBtn = doc.getElementById('undoCommitButton');
  const restoreBtn = doc.getElementById('restoreBranchButton');

  messageHandler({ data: { type: 'state', state: baseState({ isGitHub: false, ahead: 0, canUndoCommit: false, backupRefs: [] }) } });
  assert.equal(openGhBtn.hidden, true);
  assert.equal(undoBtn.hidden, true);
  assert.equal(restoreBtn.hidden, true);

  messageHandler({
    data: {
      type: 'state',
      state: baseState({
        isGitHub: true,
        ahead: 0,
        canUndoCommit: true,
        backupRefs: [
          { ref: 'refs/workstation-backup/feat/a-20260101T000000', name: 'feat/a-20260101T000000', sha: 'a'.repeat(40) },
          { ref: 'refs/workstation-backup/feat/b-20260101T000001', name: 'feat/b-20260101T000001', sha: 'b'.repeat(40) },
        ],
      }),
    },
  });
  assert.equal(openGhBtn.hidden, false);
  assert.equal(undoBtn.hidden, false);
  assert.equal(undoBtn.disabled, false);
  assert.equal(restoreBtn.hidden, false);
  assert.equal(restoreBtn.disabled, false);
  assert.equal(restoreBtn.textContent, 'Restore branch (2)');

  posted.length = 0;
  docListeners.click({ target: openGhBtn, stopPropagation() {} });
  assert.deepEqual(posted.at(-1), { command: 'openOnGitHub' });

  messageHandler({ data: { type: 'state', state: baseState({ canUndoCommit: true, backupRefs: [{ ref: 'refs/workstation-backup/x', name: 'x', sha: 'a'.repeat(40) }] }) } });
  docListeners.click({ target: undoBtn, stopPropagation() {} });
  assert.deepEqual(posted.at(-1), { command: 'undoLastCommit' });

  messageHandler({ data: { type: 'state', state: baseState({ backupRefs: [{ ref: 'refs/workstation-backup/x', name: 'x', sha: 'a'.repeat(40) }] }) } });
  docListeners.click({ target: restoreBtn, stopPropagation() {} });
  assert.deepEqual(posted.at(-1), { command: 'restoreBranch' });

  // 6. showNotice actionPayload serialization + click dispatch + malformed JSON resilience
  const backupRef = 'refs/workstation-backup/feat/demo-20260101T000000';
  messageHandler({ data: { type: 'state', state: baseState() } });
  messageHandler({
    data: {
      type: 'notice',
      level: 'ok',
      text: 'Deleted: feat/demo.',
      sticky: true,
      action: 'restoreBranch',
      actionPayload: { ref: backupRef },
    },
  });
  const noticeAction = doc.getElementById('noticeAction');
  assert.equal(noticeAction.hidden, false);
  assert.equal(noticeAction.textContent, 'Restore branch');
  assert.equal(noticeAction.dataset.command, 'restoreBranch');
  assert.equal(noticeAction.dataset.payload, JSON.stringify({ ref: backupRef }));
  docListeners.click({ target: noticeAction, stopPropagation() {} });
  assert.deepEqual(posted.at(-1), { command: 'restoreBranch', ref: backupRef });

  // Corrupted payload JSON still dispatches command cleanly without throwing
  messageHandler({ data: { type: 'state', state: baseState() } });
  noticeAction.dataset.payload = '{not-json';
  docListeners.click({ target: noticeAction, stopPropagation() {} });
  assert.deepEqual(posted.at(-1), { command: 'restoreBranch' });
});

test('undoLastCommit soft-resets an unpushed commit preserving file edits and refuses pushed, root, and merge commits', async t => {
  const f = makeTeamFixture(t);
  const panel = createPanel(f.devA);

  // Create and push a second non-root commit so we exercise the already-pushed guard specifically
  fs.writeFileSync(path.join(f.devA, 'pushed.ts'), 'export const pushed = true;\n');
  git(f.devA, 'add', 'pushed.ts');
  git(f.devA, 'commit', '-m', 'chore: pushed baseline');
  git(f.devA, 'push', 'origin', 'main');

  // 1. Already pushed non-root commit (ahead === 0 with remote) is refused
  const initialHead = git(f.devA, 'rev-parse', 'HEAD');
  await panel.send({ command: 'refresh' });
  assert.equal(panel.lastState().ahead, 0);
  assert.equal(panel.lastState().canUndoCommit, false);
  await panel.send({ command: 'undoLastCommit' });
  assert.ok(panel.notices('error').some(n => /already pushed/i.test(n.text)));
  assert.equal(git(f.devA, 'rev-parse', 'HEAD'), initialHead);

  // 2. Unpushed commit: declining confirmation leaves HEAD unchanged; accepting runs git reset --soft HEAD~1 keeping all edits
  fs.writeFileSync(path.join(f.devA, 'app.tsx'), 'export default function App() { return <main>v2</main>; }\n');
  fs.writeFileSync(path.join(f.devA, 'draft.ts'), 'export const draft = 123;\n');
  git(f.devA, 'add', '.');
  git(f.devA, 'commit', '-m', 'feat: draft work');
  const draftHead = git(f.devA, 'rev-parse', 'HEAD');

  await panel.send({ command: 'refresh' });
  assert.equal(panel.lastState().ahead, 1);
  assert.equal(panel.lastState().canUndoCommit, true);

  const declinedPanel = createPanel(f.devA, { confirmAnswer: null });
  await declinedPanel.send({ command: 'undoLastCommit' });
  assert.equal(git(f.devA, 'rev-parse', 'HEAD'), draftHead, 'declining confirmation keeps commit intact');
  assert.match(declinedPanel.prompts[0], /feat: draft work/);

  await panel.send({ command: 'undoLastCommit' });
  assert.equal(git(f.devA, 'rev-parse', 'HEAD'), initialHead, 'HEAD moves back one commit');
  assert.equal(fs.readFileSync(path.join(f.devA, 'app.tsx'), 'utf8'), 'export default function App() { return <main>v2</main>; }\n');
  assert.equal(fs.readFileSync(path.join(f.devA, 'draft.ts'), 'utf8'), 'export const draft = 123;\n');
  assert.match(git(f.devA, 'status', '--porcelain'), /M\s+app\.tsx/);
  assert.match(git(f.devA, 'status', '--porcelain'), /A\s+draft\.ts/);
  assert.ok(panel.notices('ok').some(n => /undone/i.test(n.text)));
  assert.equal(panel.lastState().canUndoCommit, false);

  // Clean working tree before merge commit test
  git(f.devA, 'reset', '--hard', 'HEAD');
  git(f.devA, 'clean', '-fd');

  // 3. Unpushed merge commit is refused
  git(f.devA, 'switch', '-c', 'side');
  fs.writeFileSync(path.join(f.devA, 'side.txt'), 'side\n');
  git(f.devA, 'add', 'side.txt');
  git(f.devA, 'commit', '-m', 'feat: side');
  git(f.devA, 'switch', 'main');
  fs.writeFileSync(path.join(f.devA, 'main-only.txt'), 'main\n');
  git(f.devA, 'add', 'main-only.txt');
  git(f.devA, 'commit', '-m', 'chore: main');
  git(f.devA, 'merge', '--no-ff', 'side', '-m', 'Merge branch side');
  const mergeHead = git(f.devA, 'rev-parse', 'HEAD');

  await panel.send({ command: 'undoLastCommit' });
  assert.ok(panel.notices('error').some(n => /merge commit/i.test(n.text)));
  assert.equal(git(f.devA, 'rev-parse', 'HEAD'), mergeHead);

  // 4. Root commit in a local-only repository is refused; a second local commit can be undone
  const localOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'github-panel-root-undo-'));
  t.after(() => fs.rmSync(localOnly, { recursive: true, force: true }));
  git(localOnly, 'init', '-b', 'main');
  git(localOnly, 'config', 'user.name', 'Local Dev');
  git(localOnly, 'config', 'user.email', 'local@example.invalid');
  fs.writeFileSync(path.join(localOnly, 'index.ts'), 'export const v = 1;\n');
  git(localOnly, 'add', '.');
  git(localOnly, 'commit', '-m', 'chore: root');
  const rootHead = git(localOnly, 'rev-parse', 'HEAD');

  const localPanel = createPanel(localOnly);
  await localPanel.send({ command: 'refresh' });
  assert.equal(localPanel.lastState().canUndoCommit, false);
  await localPanel.send({ command: 'undoLastCommit' });
  assert.ok(localPanel.notices('error').some(n => /root commit/i.test(n.text)));
  assert.equal(git(localOnly, 'rev-parse', 'HEAD'), rootHead);

  fs.writeFileSync(path.join(localOnly, 'index.ts'), 'export const v = 2;\n');
  git(localOnly, 'add', '.');
  git(localOnly, 'commit', '-m', 'feat: second');
  await localPanel.send({ command: 'refresh' });
  assert.equal(localPanel.lastState().canUndoCommit, true);
  await localPanel.send({ command: 'undoLastCommit' });
  assert.equal(git(localOnly, 'rev-parse', 'HEAD'), rootHead);
  assert.equal(fs.readFileSync(path.join(localOnly, 'index.ts'), 'utf8'), 'export const v = 2;\n');
});

test('restoreBranch recreates deleted unmerged branches at exact backup SHA, cleans refs, handles collisions, and exposes persistent backupRefs', async t => {
  const f = makeTeamFixture(t);
  const mainSha = git(f.devA, 'rev-parse', 'HEAD');

  // 1. Delete unmerged branch -> sticky notice with actionPayload.ref + persistent state.backupRefs -> 1-click restore
  git(f.devA, 'switch', '-c', 'feat/recover');
  fs.writeFileSync(path.join(f.devA, 'recover.ts'), 'export const recovered = true;\n');
  git(f.devA, 'add', 'recover.ts');
  git(f.devA, 'commit', '-m', 'feat: recover me');
  const recoverSha = git(f.devA, 'rev-parse', 'HEAD');
  git(f.devA, 'switch', 'main');

  const panel = createPanel(f.devA);
  await panel.send({ command: 'deleteBranches', branches: ['feat/recover'], scope: 'local' });
  assert.throws(() => git(f.devA, 'rev-parse', '--verify', 'refs/heads/feat/recover'));

  const deleteNotice = panel.notices('ok').at(-1);
  assert.equal(deleteNotice.sticky, true);
  assert.equal(deleteNotice.action, 'restoreBranch');
  assert.match(deleteNotice.actionPayload?.ref || '', /^refs\/workstation-backup\/feat\/recover-/);
  const backupRef = deleteNotice.actionPayload.ref;

  assert.equal(panel.lastState().backupRefs.length, 1);
  assert.equal(panel.lastState().backupRefs[0].ref, backupRef);
  assert.equal(panel.lastState().backupRefs[0].sha, recoverSha);

  await panel.send({ command: 'restoreBranch', ref: backupRef });
  assert.equal(git(f.devA, 'rev-parse', 'refs/heads/feat/recover'), recoverSha, 'restored branch points at exact backed-up commit SHA');
  assert.throws(() => git(f.devA, 'rev-parse', '--verify', backupRef), 'consumed backup ref is removed');
  assert.deepEqual(panel.lastState().backupRefs, []);

  // 2. Collision without showInputBox -> auto-suffixes <name>-restored without overwriting existing branch
  git(f.devA, 'switch', '-c', 'feat/collide');
  fs.writeFileSync(path.join(f.devA, 'collide1.ts'), 'export const c = 1;\n');
  git(f.devA, 'add', 'collide1.ts');
  git(f.devA, 'commit', '-m', 'feat: collide v1');
  const collideSha1 = git(f.devA, 'rev-parse', 'HEAD');
  git(f.devA, 'switch', 'main');

  await panel.send({ command: 'deleteBranches', branches: ['feat/collide'], scope: 'local' });
  git(f.devA, 'branch', 'feat/collide', 'main');
  await panel.send({ command: 'restoreBranch' });
  assert.equal(git(f.devA, 'rev-parse', 'refs/heads/feat/collide'), mainSha, 'existing branch stays untouched');
  assert.equal(git(f.devA, 'rev-parse', 'refs/heads/feat/collide-restored'), collideSha1, 'auto-suffixed branch gets backed-up SHA');
  assert.deepEqual(panel.lastState().backupRefs, []);

  // 3. Collision with showInputBox -> cancel keeps backup, custom name restores cleanly
  git(f.devA, 'switch', 'feat/collide');
  fs.writeFileSync(path.join(f.devA, 'collide2.ts'), 'export const c = 2;\n');
  git(f.devA, 'add', 'collide2.ts');
  git(f.devA, 'commit', '-m', 'feat: collide v2');
  const collideSha2 = git(f.devA, 'rev-parse', 'HEAD');
  git(f.devA, 'switch', 'main');

  await panel.send({ command: 'deleteBranches', branches: ['feat/collide'], scope: 'local' });
  git(f.devA, 'branch', 'feat/collide', 'main');

  const inputPrompts = [];
  const cancelInputPanel = createPanel(f.devA, {
    showInputBox: async opts => { inputPrompts.push(opts); return undefined; },
  });
  await cancelInputPanel.send({ command: 'restoreBranch' });
  assert.equal(inputPrompts.length, 1);
  assert.equal(inputPrompts[0].value, 'feat/collide-restored-2');
  assert.equal(cancelInputPanel.lastState().backupRefs.length, 1, 'cancelling showInputBox preserves backup ref');

  const customInputPanel = createPanel(f.devA, {
    showInputBox: async () => 'feat/collide-custom',
  });
  await customInputPanel.send({ command: 'restoreBranch' });
  assert.equal(git(f.devA, 'rev-parse', 'refs/heads/feat/collide-custom'), collideSha2);
  assert.deepEqual(customInputPanel.lastState().backupRefs, []);

  // 4. Multiple backups + QuickPick (cancel preserves both, selecting one restores only that branch)
  for (const [branch, file] of [['feat/one', 'one.ts'], ['feat/two', 'two.ts']]) {
    git(f.devA, 'switch', '-c', branch);
    fs.writeFileSync(path.join(f.devA, file), `export const x = '${branch}';\n`);
    git(f.devA, 'add', file);
    git(f.devA, 'commit', '-m', `feat: ${branch}`);
    git(f.devA, 'switch', 'main');
  }
  const shaTwo = git(f.devA, 'rev-parse', 'refs/heads/feat/two');
  await panel.send({ command: 'deleteBranches', branches: ['feat/one', 'feat/two'], scope: 'local' });
  assert.equal(panel.lastState().backupRefs.length, 2);

  const quickPickPanelCancel = createPanel(f.devA, { showQuickPick: async () => undefined });
  await quickPickPanelCancel.send({ command: 'restoreBranch' });
  assert.equal(quickPickPanelCancel.lastState().backupRefs.length, 2);

  let pickedItems = [];
  const quickPickPanel = createPanel(f.devA, {
    showQuickPick: async items => {
      pickedItems = items;
      return items.find(item => item.label === 'feat/two');
    },
  });
  await quickPickPanel.send({ command: 'restoreBranch' });
  assert.equal(pickedItems.length, 2);
  assert.equal(git(f.devA, 'rev-parse', 'refs/heads/feat/two'), shaTwo);
  assert.equal(quickPickPanel.lastState().backupRefs.length, 1);
});
