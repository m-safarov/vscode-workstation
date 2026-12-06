'use strict';

const { runGit } = require('../git-runner');
const { collectState, getConflictFiles, readOriginUrl, readRemotes } = require('../git-state');
const { githubFetchArgs } = require('../github-cli');
const { PanelError } = require('../git-errors');
const { gitAuthorEnv } = require('../identity');
const { tr } = require('../text');
const { VISIBLE, loadReadyState, requireOrigin, fetchOrigin, checkBranchName } = require('./common');

async function fetchRemote(panel, cwd, remoteName = 'origin') {
  if (remoteName === 'origin') return fetchOrigin(panel, cwd);
  panel.progress(tr(`Получение данных с ${remoteName}…`, `Fetching from ${remoteName}…`));
  await runGit(await githubFetchArgs(panel, cwd, remoteName, ['fetch', remoteName, '--prune']), cwd, VISIBLE);
}

// The ↻ button: git fetch, so the panel shows what GitHub/remotes have now.
async function fetchChanges(panel) {
  const cwd = panel.workspaceRoot();
  const remotes = await readRemotes(cwd);
  const hasOrigin = remotes.includes('origin') || Boolean(await readOriginUrl(cwd));
  if (!hasOrigin && !remotes.length) {
    panel.notice('clear');
    return;
  }
  if (hasOrigin) await fetchOrigin(panel, cwd);
  for (const remote of remotes) {
    if (remote === 'origin') continue;
    await fetchRemote(panel, cwd, remote);
  }
  panel.notice('ok', tr('Обновлено из GitHub.', 'Synced with GitHub.'));
}

async function requireRemoteBranch(cwd, branch, remoteName = 'origin') {
  try {
    await runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteName}/${branch}`], cwd);
  } catch {
    throw new PanelError(tr(`Ветки "${remoteName}/${branch}" нет на удалённом сервере (возможно, она удалена).`,
      `Remote branch "${remoteName}/${branch}" does not exist (it may have been deleted).`));
  }
}

// A project connected to a GitHub repository that was created with its own
// first commit (README) has no common history with it; git asks for
// --allow-unrelated-histories before it merges them.
async function merge(cwd, sourceRef, identity) {
  const args = ['merge', '--no-edit', sourceRef];
  const options = { ...VISIBLE, authorEnv: gitAuthorEnv(identity) };
  try {
    await runGit(args, cwd, options);
  } catch (error) {
    if (!/refusing to merge unrelated histories/i.test(error.message)) throw error;
    await runGit([...args, '--allow-unrelated-histories'], cwd, options);
  }
}

// Returns false when git stopped on conflicts; they then show in the panel.
async function mergeFromRemote(panel, cwd, sourceRef, identity) {
  panel.progress(tr(`Объединение с ${sourceRef}…`, `Merging ${sourceRef}…`));
  try {
    await merge(cwd, sourceRef, identity);
    // Guard against Windows ConPTY dropping the non-zero exit code on merge conflict.
    const postConflicts = await getConflictFiles(cwd).catch(() => []);
    if (postConflicts.length) {
      panel.notice('warn', tr(`Конфликт в файлах: ${postConflicts.length}. Выбери версию каждого файла ниже.`,
        `Conflicts in ${postConflicts.length} file(s). Choose a version for each file below.`));
      return false;
    }
    return true;
  } catch (error) {
    const conflicts = await getConflictFiles(cwd).catch(() => []);
    if (!conflicts.length) throw error;
    panel.notice('warn', tr(`Конфликт в файлах: ${conflicts.length}. Выбери версию каждого файла ниже.`,
      `Conflicts in ${conflicts.length} file(s). Choose a version for each file below.`));
    return false;
  }
}

async function withAutoStashOption(panel, cwd, state, stashFirst, runMerge) {
  if (!state.changedFiles.length) return runMerge();
  if (!stashFirst) {
    throw new PanelError(
      tr('Сначала сделай Commit своих изменений.', 'Commit your changes first.'),
      { action: 'stashAndPull' },
    );
  }
  if (panel.hasUnsavedEditors?.(cwd)) {
    throw new PanelError(tr('Сохрани открытые файлы перед Stash и Pull.', 'Save open files before Stash & Pull.'));
  }
  const beforeStash = await runGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd).catch(() => '');
  panel.progress(tr('Сохранение изменений во временный stash…', 'Stashing local changes before Pull…'));
  const stashOut = await runGit(['stash', 'push', '-u', '-m', 'workstation-auto-stash-pull'], cwd, VISIBLE);
  const afterStash = await runGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd).catch(() => '');
  const noLocalChanges = /no local changes to save/i.test(String(stashOut || ''));
  const stashedNew = !noLocalChanges && (!beforeStash || afterStash !== beforeStash);
  let merged = false;
  try {
    merged = await runMerge();
  } catch (error) {
    if (stashedNew) await runGit(['stash', 'pop'], cwd, VISIBLE).catch(() => {});
    throw error;
  }
  if (!merged) {
    if (stashedNew) {
      panel.notice('warn', tr('Конфликт при Pull. Твои незакоммиченные изменения сохранены в git stash.',
        'Pull paused on conflicts. Your uncommitted changes remain safely in git stash.'));
    }
    return false;
  }
  if (!stashedNew) return true;
  try {
    await runGit(['stash', 'pop'], cwd, VISIBLE);
    return true;
  } catch {
    panel.notice('warn', tr('Pull выполнен, но при возврате stash возник конфликт. Изменения сохранены в git stash.',
      'Pull succeeded, but restoring stashed changes hit a conflict. Your changes remain safely in git stash.'));
    return false;
  }
}

// Pull: fetch configured upstream (or origin/<current branch>) and merge into current local branch.
async function syncBranch(panel, request) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  requireOrigin(state);
  const remoteName = state.upstreamRemote || 'origin';
  const sourceBranch = state.upstreamBranch || state.branch;
  const sourceRef = `${remoteName}/${sourceBranch}`;
  await withAutoStashOption(panel, cwd, state, Boolean(request?.stashFirst), async () => {
    const identity = await panel.requireIdentity(cwd, state);
    await fetchRemote(panel, cwd, remoteName);
    await requireRemoteBranch(cwd, sourceBranch, remoteName);
    if (await mergeFromRemote(panel, cwd, sourceRef, identity)) {
      panel.notice('ok', tr(`Изменения из ${sourceRef} добавлены в ${state.branch}.`,
        `Changes from ${sourceRef} merged into ${state.branch}.`));
      return true;
    }
    return false;
  });
}

function parseSourceSelection(rawSource, defaultRemote = 'origin') {
  const value = typeof rawSource === 'string' ? rawSource.trim() : '';
  if (!value) return { remoteName: defaultRemote, branchName: '' };
  return { remoteName: defaultRemote, branchName: value };
}

async function pullBranch(panel, request) {
  const cwd = panel.workspaceRoot();
  const state = await loadReadyState(cwd);
  requireOrigin(state);
  const rawRemote = typeof request?.sourceRemote === 'string' && request.sourceRemote.trim()
    ? request.sourceRemote.trim()
    : (state.upstreamRemote || 'origin');
  if (rawRemote.startsWith('-') || (Array.isArray(state.remotes) && state.remotes.length && !state.remotes.includes(rawRemote))) {
    throw new PanelError(tr(`Удалённый репозиторий "${rawRemote}" не найден.`, `Remote "${rawRemote}" was not found.`));
  }
  const parsed = parseSourceSelection(request?.sourceBranch, rawRemote);
  const source = await checkBranchName(cwd, parsed.branchName);
  const sourceRef = `${parsed.remoteName}/${source}`;
  // Ask confirmation BEFORE auto-stashing so cancelling never leaves local edits stashed.
  if (source !== state.branch || parsed.remoteName !== (state.upstreamRemote || 'origin')) {
    const question = tr(`Получить изменения из "${source}" (${sourceRef}) и объединить с локальной веткой "${state.branch}"?`,
      `Merge changes from "${source}" (${sourceRef}) into local branch "${state.branch}"?`);
    if (!await panel.confirm(question, tr('Получить', 'Get changes'))) return;
  }
  await withAutoStashOption(panel, cwd, state, Boolean(request?.stashFirst), async () => {
    const identity = await panel.requireIdentity(cwd, state);
    await fetchRemote(panel, cwd, parsed.remoteName);
    await requireRemoteBranch(cwd, source, parsed.remoteName);
    if (await mergeFromRemote(panel, cwd, sourceRef, identity)) {
      panel.notice('ok', tr(`Изменения из "${sourceRef}" добавлены в "${state.branch}".`,
        `Changes from "${sourceRef}" were added to "${state.branch}".`));
      return true;
    }
    return false;
  });
}

async function useVersion(root, file, side) {
  const stage = side === 'ours' ? 2 : 3;
  const exists = await runGit(['cat-file', '-e', `:${stage}:${file}`], root).then(() => true, () => false);
  if (!exists) {
    await runGit(['rm', '-f', '--', file], root);
    return;
  }
  await runGit(['checkout', side === 'ours' ? '--ours' : '--theirs', '--', file], root);
  await runGit(['add', '--', file], root);
}

async function resolveConflicts(panel, request) {
  const cwd = panel.workspaceRoot();
  const state = await collectState(cwd);
  if (!state.mergeInProgress) throw new PanelError(tr('Сейчас нет merge.', 'No merge is in progress.'));
  const choices = request.resolutions && typeof request.resolutions === 'object' ? request.resolutions : {};
  if (state.conflicts.some(file => !['ours', 'theirs'].includes(choices[file]))) {
    throw new PanelError(tr('Выбери версию для каждого файла.', 'Choose a version for every file.'));
  }
  const root = state.root || cwd;
  const identity = await panel.requireIdentity(cwd, state);
  for (const file of state.conflicts) await useVersion(root, file, choices[file]);
  const remaining = await getConflictFiles(root);
  if (remaining.length) throw new PanelError(tr('Остались конфликты: ', 'Conflicts remain: ') + remaining.join(', '));
  await runGit(['commit', '--no-edit'], root, { ...VISIBLE, authorEnv: gitAuthorEnv(identity) });
  panel.notice('ok', tr('Конфликты разрешены.', 'Conflicts resolved.'));
}

async function abortOperation(panel) {
  const cwd = panel.workspaceRoot();
  const state = await collectState(cwd);
  if (state.rebaseInProgress) await runGit(['rebase', '--abort'], cwd, VISIBLE);
  else if (state.mergeInProgress) await runGit(['merge', '--abort'], cwd, VISIBLE);
  else return;
  panel.notice('ok', tr('Отменено: файлы вернулись к прежнему виду.', 'Cancelled: the files are back as they were.'));
}

module.exports = { fetchChanges, syncBranch, pullBranch, resolveConflicts, abortOperation };
