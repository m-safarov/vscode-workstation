'use strict';

const { runGit } = require('../git-runner');
const { githubPushArgs } = require('../github-cli');
const { gitAuthorEnv } = require('../identity');
const { PanelError } = require('../git-errors');
const { tr } = require('../text');
const { VISIBLE, loadReadyState, requireOrigin, fetchOrigin } = require('./common');

// --no-verify: the author change does not alter files, and the commit hooks
// already ran when the commits were created.
const RESET_AUTHOR = 'git commit --amend --reset-author --no-edit --no-verify --allow-empty';

function filesToCommit(changedFiles, requested) {
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new PanelError(tr('Отметь хотя бы один файл.', 'Tick at least one file.'));
  }
  const byName = new Map(changedFiles.map(item => [item.file, item]));
  const selected = [...new Set(requested)].map(file => byName.get(file));
  if (selected.some(item => !item)) {
    throw new PanelError(tr('Список файлов изменился. Отметь файлы ещё раз.', 'The file list changed. Tick the files again.'));
  }
  if (selected.some(item => item.secret)) {
    throw new PanelError(tr('Среди отмеченных файлов есть секретный файл. Добавь его в .gitignore.', 'A ticked file looks like a secret. Add it to .gitignore.'));
  }
  return selected;
}

async function commitFiles(panel, cwd, state, files, message) {
  const selected = filesToCommit(state.changedFiles, files);
  const paths = selected.flatMap(item => item.originalFile && item.status.includes('R') ? [item.file, item.originalFile] : [item.file]);
  const root = state.root || cwd;
  const identity = await panel.requireIdentity(cwd, state);
  const beforeHead = state.hasCommits ? await runGit(['rev-parse', 'HEAD'], root).catch(() => '') : '';
  panel.progress(tr('Commit…', 'Committing…'));
  // --only takes the selected working-tree content and preserves other index entries,
  // including on the first commit. Git must know new paths before it can select them.
  const newPaths = selected.filter(item => item.status === '??').map(item => item.file);
  if (newPaths.length) await runGit(['--literal-pathspecs', 'add', '--intent-to-add', '--', ...newPaths], root, VISIBLE);
  await runGit(['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...paths], root, { ...VISIBLE, authorEnv: gitAuthorEnv(identity) });
  // Verify HEAD exists and advanced on real repos (catches silent hook failures when ConPTY drops exit codes).
  let afterHead = '';
  try {
    afterHead = (await runGit(['rev-parse', 'HEAD'], root)).trim();
  } catch {
    throw new PanelError(tr('Commit не подтвердился в HEAD.', 'The commit could not be verified at HEAD.'));
  }
  if (/^[0-9a-f]{40,64}$/i.test(beforeHead) && afterHead === beforeHead) {
    throw new PanelError(tr('Commit не создан (возможно, его остановил pre-commit hook или нечего коммитить). Проверь вывод терминала GitHub.',
      'The commit was not created (a pre-commit hook may have stopped it, or there was nothing to commit). Check the GitHub terminal output.'));
  }
  return afterHead ? afterHead.slice(0, 7) : '';
}

async function commit(panel, request) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  const message = typeof request.message === 'string' ? request.message.trim() : '';
  if (!message) throw new PanelError(tr('Напиши сообщение commit.', 'Write a commit message.'));
  const sha = await commitFiles(panel, cwd, state, request.files, message);
  const suffix = sha ? ` (${sha})` : '';
  panel.notice('ok', tr(`Commit создан${suffix}.`, `Commit created${suffix}.`), { clear: 'commitMessage' });
}

async function pushCurrentBranch(panel, cwd, branch) {
  const upstream = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd).catch(() => '');
  const trimmed = upstream.trim();
  let remote = 'origin';
  let targetBranch = branch;
  let args;
  if (trimmed && trimmed.includes('/')) {
    const slash = trimmed.indexOf('/');
    remote = trimmed.slice(0, slash);
    targetBranch = trimmed.slice(slash + 1);
    args = targetBranch === branch ? ['push', remote, branch] : ['push', remote, `HEAD:refs/heads/${targetBranch}`];
  } else {
    args = ['push', '-u', 'origin', branch];
  }
  const dest = `${remote}/${targetBranch}`;
  panel.progress(`Push ${branch} → ${dest}…`);
  await runGit(await githubPushArgs(panel, cwd, remote, args), cwd, VISIBLE);
  panel.notice('ok', tr(`Отправлено в ${dest}.`, `Pushed to ${dest}.`));
}

async function push(panel) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  requireOrigin(state);
  if (!state.hasCommits) throw new PanelError(tr('В ветке ещё нет commits.', 'The branch has no commits yet.'));
  const identity = await panel.requireIdentity(cwd, state);
  const targetBranch = state.upstreamBranch || state.branch;
  const isDefault = targetBranch === 'main' || targetBranch === 'master' || targetBranch === state.defaultBranch;
  const isTeamRepo = state.isGitHub && Boolean(identity) && identity.source !== 'owner';
  if (isTeamRepo && isDefault && panel.vscode?.window?.showWarningMessage) {
    const pushDirect = tr(`Отправить в ${state.branch}`, `Push to ${state.branch}`);
    const makeBranch = tr('Создать feature-ветку', 'Create feature branch');
    const choice = await panel.vscode.window.showWarningMessage(
      tr(`Командный репозиторий (${state.repoName}): отправить напрямую в "${state.branch}" или создать отдельную feature-ветку для Pull Request?`,
        `Team repository (${state.repoName}): push directly to "${state.branch}" or create a feature branch for a Pull Request?`),
      { modal: true },
      pushDirect,
      makeBranch,
    );
    if (choice === makeBranch) {
      const featureBranch = `feat/${state.branch}-changes-${Date.now().toString(36).slice(-4)}`;
      panel.progress(tr(`Создание ветки ${featureBranch}…`, `Creating branch ${featureBranch}…`));
      await runGit(['switch', '-c', featureBranch], cwd, VISIBLE);
      await pushCurrentBranch(panel, cwd, featureBranch);
      panel.notice('ok', tr(`Создана ветка "${featureBranch}" и отправлена в GitHub. Открой Pull Request в блоке ниже.`,
        `Created branch "${featureBranch}" and pushed to GitHub. Open a Pull Request in the section below.`), { sticky: true });
      return;
    }
    if (choice !== pushDirect) return;
  }
  await pushCurrentBranch(panel, cwd, state.branch);
}

async function listCommits(cwd, args) {
  const output = await runGit(['rev-list', ...args], cwd);
  return output.split(/\r?\n/).filter(Boolean);
}

async function findForkPoint(cwd, state) {
  const defaultIsRemote = state.branches.some(branch => branch.name === state.defaultBranch && branch.isRemote);
  let ref = null;
  if (state.remoteBranchExists) ref = `refs/remotes/${state.upstreamRemote || 'origin'}/${state.upstreamBranch || state.branch}`;
  else if (defaultIsRemote) ref = `refs/remotes/origin/${state.defaultBranch}`;
  if (!ref) return null;
  return runGit(['merge-base', 'HEAD', ref], cwd).catch(() => null);
}

// Only commits GitHub does not have yet may be rewritten: the range from the
// fork point to HEAD must be exactly the set of unpushed commits.
async function planAuthorRewrite(cwd, state) {
  const unpushed = await listCommits(cwd, ['HEAD', '--not', '--remotes=origin']);
  if (!unpushed.length) throw new PanelError(tr('Все commits этой ветки уже есть в GitHub.', 'GitHub already has every commit of this branch.'));
  const base = await findForkPoint(cwd, state);
  const range = base ? [`${base}..HEAD`] : ['HEAD'];
  const commits = await listCommits(cwd, range);
  const merges = await listCommits(cwd, ['--merges', ...range]);
  const unpushedSet = new Set(unpushed);
  if (merges.length || commits.length !== unpushed.length || commits.some(sha => !unpushedSet.has(sha))) {
    throw new PanelError(tr('Эти commits нельзя исправить автоматически: часть уже есть в GitHub или среди них есть merge.',
      'These commits cannot be fixed automatically: some are already on GitHub or one is a merge.'));
  }
  return { rebaseArgs: base ? [base] : ['--root'], count: commits.length };
}

async function rewriteAuthors(cwd, rebaseArgs, identity) {
  try {
    await runGit(['rebase', '--autostash', ...rebaseArgs, '--exec', RESET_AUTHOR], cwd, { authorEnv: gitAuthorEnv(identity) });
  } catch (error) {
    await runGit(['rebase', '--abort'], cwd).catch(() => {});
    throw new PanelError(tr('Не удалось исправить автора; ветка осталась как была.', 'Could not fix the author; the branch is unchanged.'),
      { details: error.stderr || error.message });
  }
}

// Authors of the commits GitHub does not have yet, other than email.
async function otherAuthors(cwd, email) {
  const output = await runGit(['log', '--format=%ae', 'HEAD', '--not', '--remotes=origin'], cwd).catch(() => '');
  return [...new Set(output.split(/\r?\n/).filter(author => author && author !== email))];
}

// Gives the commits GitHub does not have yet the GitHub author after one
// confirmation. Returns false when the user declined.
async function rewriteUnpushedAuthors(panel, cwd, state, identity) {
  const plan = await planAuthorRewrite(cwd, state);
  const question = tr(`Заменить автора в ${plan.count} commit(ах) ветки "${state.branch}", которых ещё нет в GitHub, на ${identity.login} <${identity.email}> и отправить?`,
    `Change the author of ${plan.count} commit(s) on "${state.branch}" that GitHub does not have yet to ${identity.login} <${identity.email}> and push?`);
  if (!await panel.confirm(question, tr('Исправить и отправить', 'Fix and push'))) return false;
  panel.progress(tr('Исправление автора…', 'Fixing the author…'));
  await rewriteAuthors(cwd, plan.rebaseArgs, identity);
  return true;
}

// After GitHub rejected a push with GH007: the not-yet-pushed commits get the
// GitHub noreply author and the branch is pushed again.
async function fixAuthorAndPush(panel) {
  const cwd = panel.workspaceRoot();
  requireOrigin(await loadReadyState(cwd));
  await fetchOrigin(panel, cwd);
  const state = await loadReadyState(cwd);
  const identity = await panel.requireIdentity(cwd, state);
  if (!identity) throw new PanelError(tr('Нужно войти в GitHub.', 'Sign in to GitHub first.'), { action: 'signIn' });
  if (await rewriteUnpushedAuthors(panel, cwd, state, identity)) await pushCurrentBranch(panel, cwd, state.branch);
}

async function undoLastCommit(panel) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  if (!state.hasCommits) {
    throw new PanelError(tr('В ветке ещё нет commits.', 'The branch has no commits yet.'));
  }
  if (state.detached || state.mergeInProgress || state.rebaseInProgress) {
    throw new PanelError(tr('Сейчас нельзя отменить последний commit.', 'Cannot undo the last commit right now.'));
  }
  const parentsOut = (await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], cwd)).trim();
  const parents = parentsOut.split(/\s+/).filter(Boolean);
  if (parents.length <= 1) {
    throw new PanelError(tr('Первый (корневой) commit нельзя отменить этой кнопкой.', 'The initial root commit cannot be undone here.'));
  }
  if (parents.length > 2) {
    throw new PanelError(tr('Merge-commit нельзя отменить этой кнопкой.', 'A merge commit cannot be undone here.'));
  }
  if (state.remote) {
    const unpushed = await listCommits(cwd, ['HEAD', '--not', '--remotes=' + (state.upstreamRemote || 'origin')]);
    if (!unpushed.length) {
      throw new PanelError(tr('Последний commit уже отправлен в GitHub — его нельзя отменить этой кнопкой.', 'The last commit is already pushed to GitHub and cannot be undone here.'));
    }
  }
  const summary = (await runGit(['log', '-1', '--format=%h %s', 'HEAD'], cwd).catch(() => '')).trim();
  const confirmed = await panel.confirm(
    tr(
      `Отменить последний commit${summary ? ' "' + summary + '"' : ''}? Все изменения кода сохранятся в файлах.`,
      `Undo the last commit${summary ? ' "' + summary + '"' : ''}? All code changes stay in your files.`,
    ),
    tr('Отменить commit', 'Undo commit'),
  );
  if (!confirmed) return;
  panel.progress(tr('Отмена последнего commit…', 'Undoing the last commit…'));
  await runGit(['reset', '--soft', 'HEAD~1'], cwd, VISIBLE);
  panel.notice('ok', tr('Последний commit отменён — изменения сохранены в файлах.', 'Last commit undone — all changes kept in files.'));
}

module.exports = { commit, push, fixAuthorAndPush, undoLastCommit, commitFiles, pushCurrentBranch, otherAuthors, rewriteUnpushedAuthors };
