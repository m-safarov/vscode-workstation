'use strict';

const fs = require('fs');
const { randomUUID } = require('node:crypto');
const path = require('path');
const { runGit } = require('../git-runner');
const { listBranches, listWorktrees } = require('../git-state');
const { PanelError } = require('../git-errors');
const { tr } = require('../text');
const { VISIBLE, loadReadyState, checkBranchName } = require('./common');
const { checkRemoteDeleteAuthorization } = require('./pull-requests');
const { githubPushArgs, githubFetchArgs } = require('../github-cli');

const ALLOWED_SCOPES = new Set(['local', 'remote', 'both']);

async function currentBranch(cwd) {
  return runGit(['branch', '--show-current'], cwd).catch(() => '');
}

// Fetching is useful but never required: branches are created, switched and
// deleted offline and in repositories without origin too. It runs quietly.
async function tryFetch(cwd, remote, remoteName = 'origin', panel = null) {
  if (!remote) return false;
  const args = panel
    ? await githubFetchArgs(panel, cwd, remoteName, ['fetch', remoteName, '--prune']).catch(() => ['fetch', remoteName, '--prune'])
    : ['fetch', remoteName, '--prune'];
  return runGit(args, cwd).then(() => true, () => false);
}

function requireSavedEditors(panel, cwd) {
  if (panel.hasUnsavedEditors(cwd)) throw new PanelError(tr('Есть несохранённые файлы. Сохрани их (Ctrl+S).', 'Some files are unsaved. Save them (Ctrl+S).'));
}

// Changes that block a branch switch wait in a named stash and come back
// when the user returns to that branch.
const keptChangesName = branch => 'workstation-autostash:' + branch;
const blocksSwitch = message => /overwritten by checkout|local changes|untracked working tree files would be|Please commit your changes or stash them/i.test(message || '');

async function keepChanges(cwd, branch) {
  await runGit(['stash', 'push', '--include-untracked', '-m', keptChangesName(branch)], cwd);
}

async function restoreKeptChanges(cwd, branch) {
  const list = await runGit(['stash', 'list', '--format=%gd%x09%gs'], cwd).catch(() => '');
  const entry = list.split(/\r?\n/).map(line => line.split('\t')).find(([, subject]) => subject && subject.endsWith(': ' + keptChangesName(branch)));
  if (!entry) return 'none';
  return runGit(['stash', 'pop', entry[0]], cwd).then(() => 'restored', () => 'conflict');
}

// The new branch starts from the chosen base and takes the current
// uncommitted changes along.
async function createFromOtherBase(cwd, name, baseRef, hasChanges) {
  if (!hasChanges) {
    await runGit(['switch', '--no-track', '-c', name, baseRef], cwd, VISIBLE);
    return;
  }
  const beforeStash = await runGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd).catch(() => '');
  const stashOut = await runGit(['stash', 'push', '--include-untracked', '-m', 'workstation-new-branch-' + name], cwd);
  const afterStash = await runGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd).catch(() => '');
  const noLocalChanges = /no local changes to save/i.test(String(stashOut || ''));
  const stashedNew = !noLocalChanges && (!beforeStash || afterStash !== beforeStash);
  try {
    await runGit(['switch', '--no-track', '-c', name, baseRef], cwd, VISIBLE);
  } catch (error) {
    if (stashedNew) await runGit(['stash', 'pop'], cwd).catch(() => {});
    throw error;
  }
  if (!stashedNew) return;
  try {
    await runGit(['stash', 'pop'], cwd);
  } catch {
    throw new PanelError(tr(`Ветка "${name}" создана, но изменения конфликтуют с её файлами. Они сохранены в git stash.`,
      `Branch "${name}" was created, but the changes conflict with its files. They are kept in git stash.`));
  }
}

async function newBranch(panel, request) {
  const cwd = panel.workspaceRoot();
  const name = await checkBranchName(cwd, request.name);
  const state = await loadReadyState(cwd);
  requireSavedEditors(panel, cwd);
  panel.progress(tr(`Создание ветки "${name}"…`, `Creating branch "${name}"…`));
  const baseName = typeof request.baseBranch === 'string' && request.baseBranch.trim() ? request.baseBranch.trim() : state.branch;
  let branches = state.branches;
  const knownLocalBase = branches.find(branch => branch.name === baseName && branch.isLocal);
  if (!knownLocalBase && state.remote) {
    await tryFetch(cwd, state.remote, 'origin', panel);
    ({ branches } = await listBranches(cwd, state.branch));
  }
  if (branches.some(branch => branch.name === name)) throw new PanelError(tr(`Ветка "${name}" уже есть.`, `Branch "${name}" already exists.`));
  const base = branches.find(branch => branch.name === baseName);
  if (!base) throw new PanelError(tr(`Ветка "${baseName}" не найдена.`, `Branch "${baseName}" was not found.`));
  if (baseName === state.branch) await runGit(['switch', '-c', name], cwd, VISIBLE);
  else await createFromOtherBase(cwd, name, base.isLocal ? baseName : 'origin/' + baseName, state.changedFiles.length > 0);
  if (await currentBranch(cwd) !== name) throw new PanelError(tr('Ветка не создалась.', 'The branch was not created.'));
  panel.notice('ok', tr(`Ветка "${name}" создана из "${baseName}".`, `Branch "${name}" was created from "${baseName}".`), { clear: 'newBranchName' });
}

async function switchWithKeptChanges(cwd, from, run) {
  try {
    await run();
    return false;
  } catch (error) {
    if (!blocksSwitch(error.message)) throw error;
  }
  await keepChanges(cwd, from);
  try {
    await run();
  } catch (error) {
    await restoreKeptChanges(cwd, from);
    throw error;
  }
  return true;
}

// Switching never asks to push first.
async function switchBranch(panel, request) {
  const cwd = panel.workspaceRoot();
  const name = await checkBranchName(cwd, request.name);
  const state = await loadReadyState(cwd);
  if (name === state.branch) return;
  requireSavedEditors(panel, cwd);
  const target = state.branches.find(branch => branch.name === name);
  if (!target) throw new PanelError(tr(`Ветка "${name}" не найдена.`, `Branch "${name}" was not found.`));
  const run = () => target.isLocal
    ? runGit(['switch', name], cwd, VISIBLE)
    : runGit(['switch', '--track', '-c', name, `origin/${name}`], cwd, VISIBLE);
  panel.progress(tr(`Переключение на "${name}"…`, `Switching to "${name}"…`));
  const kept = await switchWithKeptChanges(cwd, state.branch, run);
  if (await currentBranch(cwd) !== name) throw new PanelError(tr('Ветка не переключилась.', 'The branch was not switched.'));
  const restored = await restoreKeptChanges(cwd, name);
  let text = tr(`Ветка "${name}".`, `Switched to "${name}".`);
  if (kept) text += tr(` Изменения ветки "${state.branch}" отложены до возвращения на неё.`, ` Changes of "${state.branch}" are kept until you return to it.`);
  if (restored === 'restored') text += tr(' Отложенные изменения этой ветки возвращены.', ' The kept changes of this branch are back.');
  if (restored === 'conflict') text += tr(' Отложенные изменения не применились: они в git stash.', ' The kept changes could not be applied: they are in git stash.');
  // A note about kept changes stays on screen; a plain switch message leaves by itself.
  panel.notice('ok', text, kept || restored === 'restored' || restored === 'conflict' ? { sticky: true } : {});
}

async function validateDeleteNames(cwd, names) {
  if (!Array.isArray(names) || names.length === 0) throw new PanelError(tr('Отметь ветки для удаления.', 'Tick the branches to delete.'));
  const valid = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name || name.startsWith('-')) throw new PanelError(tr('Недопустимое имя ветки.', 'Invalid branch name.'));
    valid.push(await checkBranchName(cwd, name));
  }
  return [...new Set(valid)];
}

async function resolveSha(cwd, ref) {
  return runGit(['rev-parse', '--verify', '--quiet', ref], cwd).catch(() => null);
}

async function remoteSha(cwd, branch, remoteName = 'origin', panel = null) {
  const baseArgs = ['ls-remote', '--heads', remoteName, `refs/heads/${branch}`];
  const args = panel ? await githubFetchArgs(panel, cwd, remoteName, baseArgs).catch(() => baseArgs) : baseArgs;
  const line = await runGit(args, cwd).catch(() => '');
  const sha = line.trim().split(/\s+/)[0];
  return /^[a-f0-9]{40,64}$/i.test(sha || '') ? sha : null;
}

async function countMissingFrom(cwd, base, sha) {
  if (!base || !sha) return 0;
  const value = Number(await runGit(['rev-list', '--count', `${base}..${sha}`], cwd).catch(() => '0'));
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

async function normalizeFsPath(value) {
  try {
    return await fs.promises.realpath(value);
  } catch {
    return path.resolve(value);
  }
}

async function samePath(left, right, platform = process.platform) {
  if (!left || !right) return false;
  const [normLeft, normRight] = await Promise.all([normalizeFsPath(left), normalizeFsPath(right)]);
  return platform === 'win32' || platform === 'darwin'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

async function planDeletion(panel, cwd, names, state, online, scope, remoteName) {
  const base = await resolveSha(cwd, `refs/remotes/${remoteName}/${state.defaultBranch}`) || await resolveSha(cwd, `refs/heads/${state.defaultBranch}`);
  const worktrees = scope !== 'remote' ? await listWorktrees(cwd) : new Map();
  const plan = [];
  for (const branch of names) {
    const wantLocal = scope === 'local' || scope === 'both';
    const wantRemote = scope === 'remote' || scope === 'both';
    const local = wantLocal ? await resolveSha(cwd, `refs/heads/${branch}`) : null;
    if (local) {
      const checkedOutAt = worktrees.get(branch);
      if (checkedOutAt && !(await samePath(checkedOutAt, state.root))) {
        throw new PanelError(tr(`Ветка "${branch}" открыта в другом worktree (${checkedOutAt}). Закрой или переключи тот worktree сначала.`,
          `Branch "${branch}" is checked out in another worktree (${checkedOutAt}). Switch or remove that worktree first.`));
      }
    }
    const remote = wantRemote && state.remote && online ? await remoteSha(cwd, branch, remoteName, panel) : null;
    if (remote) {
      // Ensure the remote commit exists locally so unmerged counts & backups cannot miss commits pushed mid-flight.
      const hasRemoteCommit = await runGit(['cat-file', '-e', remote + '^{commit}'], cwd).then(() => true, () => false);
      if (!hasRemoteCommit) {
        await tryFetch(cwd, state.remote, remoteName, panel);
        const fetchedCommit = await runGit(['cat-file', '-e', remote + '^{commit}'], cwd).then(() => true, () => false);
        if (!fetchedCommit) {
          throw new PanelError(tr(`На ${remoteName} появились новые commits ветки "${branch}". Обнови из GitHub (↻) и повтори удаление.`,
            `New commits appeared on ${remoteName} for branch "${branch}". Refresh from GitHub (↻) and retry.`));
        }
      }
    }
    if (remote && state.isGitHub) {
      const authz = await checkRemoteDeleteAuthorization(panel, state.remote, branch);
      if (!authz.allowed) {
        throw new PanelError(authz.reason);
      }
    }
    if (!local && !remote) {
      if (scope !== 'local' && state.remote && !online) {
        throw new PanelError(tr(`Нет связи с ${remoteName}: невозможно удалить удалённую ветку "${branch}".`,
          `Cannot reach ${remoteName}: unable to delete remote branch "${branch}".`));
      }
      throw new PanelError(tr(`Ветка "${branch}" не найдена в выбранной области (${scope}).`, `Branch "${branch}" was not found in scope (${scope}).`));
    }
    plan.push({
      branch,
      remoteName,
      local,
      remote,
      localOnly: await countMissingFrom(cwd, base, local),
      remoteOnly: await countMissingFrom(cwd, base, remote),
    });
  }
  return plan;
}

function describeDeletion(plan, state, online, scope, remoteName) {
  const where = item => {
    if (item.local && item.remote) return tr('на компьютере и в GitHub', 'on this computer and in GitHub');
    return item.local ? tr('только на компьютере', 'on this computer only') : tr(`только в GitHub (${remoteName})`, `in GitHub only (${remoteName})`);
  };
  const header = tr(
    `Удалить ветки? (${state.repoName || path.basename(state.root || '')}, remote: ${remoteName}, область: ${scope})\n`,
    `Delete branches? (${state.repoName || path.basename(state.root || '')}, remote: ${remoteName}, scope: ${scope})\n`
  );
  const lines = plan.map(item => {
    const unmerged = Math.max(item.localOnly, item.remoteOnly);
    const backup = unmerged ? tr(`; ${unmerged} commit(ов) нет в ${state.defaultBranch} — они сохранятся в резервной копии`, `; ${unmerged} commit(s) not in ${state.defaultBranch} — kept in a backup`) : '';
    return `${item.branch} — ${where(item)}${backup}`;
  });
  if (scope !== 'local' && state.remote && !online) {
    lines.push(tr('GitHub недоступен: удаление только на компьютере.', 'GitHub is unreachable: deleting on this computer only.'));
  }
  return header + lines.join('\n');
}

async function findSafeSwitchTarget(cwd, branchesToDelete) {
  const output = await runGit(['branch', '--format=%(refname:short)'], cwd).catch(() => '');
  const local = output.split(/\r?\n/).map(name => name.trim()).filter(Boolean).filter(name => !branchesToDelete.includes(name));
  return ['main', 'master'].find(name => local.includes(name)) || local[0] || null;
}

// Returns the branch whose changes were kept in git stash, if any.
async function leaveBranch(cwd, branch, names) {
  const target = await findSafeSwitchTarget(cwd, names);
  if (!target) throw new PanelError(tr('Нет другой ветки, на которую можно переключиться. Ничего не удалено.', 'There is no other branch to switch to. Nothing was deleted.'));
  const kept = await switchWithKeptChanges(cwd, branch, () => runGit(['switch', target], cwd, VISIBLE));
  if (await currentBranch(cwd) !== target) throw new PanelError(tr(`Переключение на "${target}" не подтвердилось. Ничего не удалено.`, `Switch to "${target}" was not confirmed. Nothing was deleted.`));
  return kept ? branch : '';
}

async function backupUnmerged(cwd, item, stamp, backups) {
  for (const [sha, unmerged] of [[item.local, item.localOnly], [item.remote, item.remoteOnly]]) {
    if (!sha || !unmerged || backups.some(backup => backup.sha === sha)) continue;
    await runGit(['cat-file', '-e', sha + '^{commit}'], cwd);
    const first = `refs/workstation-backup/${item.branch}-${stamp}`;
    let ref = backups.some(backup => backup.ref === first) ? first + '-github' : first;
    const absent = '0'.repeat(sha.length);
    try {
      await runGit(['update-ref', ref, sha, absent], cwd);
    } catch (error) {
      if (!await resolveSha(cwd, ref)) throw error;
      ref += '-' + randomUUID();
      await runGit(['update-ref', ref, sha, absent], cwd);
    }
    backups.push({ ref, sha });
  }
}

// Treats local + remote deletion as two independent operations and reports partial outcomes accurately.
// The GitHub delete is leased to the commit shown in the confirmation, so a newer push by someone else is never removed.
async function deleteOne(panel, cwd, item, stamp, backups) {
  try {
    await backupUnmerged(cwd, item, stamp, backups);
  } catch {
    return { localDeleted: false, remoteDeleted: false, error: tr('резервная копия не создана', 'backup failed') };
  }
  let localDeleted = false;
  let remoteDeleted = false;
  const problems = [];

  if (item.local) {
    try {
      const checkedOutAt = (await listWorktrees(cwd)).get(item.branch);
      if (checkedOutAt) throw new PanelError(tr(`Ветка открыта в worktree (${checkedOutAt}).`, `Branch is checked out in a worktree (${checkedOutAt}).`));
      await runGit(['update-ref', '--no-deref', '-d', `refs/heads/${item.branch}`, item.local], cwd);
      localDeleted = true;
      if (!await resolveSha(cwd, `refs/heads/${item.branch}`)) {
        await runGit(['config', '--local', '--remove-section', `branch.${item.branch}`], cwd).catch(() => {});
      }
    } catch (error) {
      problems.push('local: ' + error.message);
    }
  }
  if (item.remote) {
    try {
      const args = ['push', `--force-with-lease=refs/heads/${item.branch}:${item.remote}`, item.remoteName, '--delete', '--', item.branch];
      await runGit(await githubPushArgs(panel, cwd, item.remoteName, args), cwd, VISIBLE);
      remoteDeleted = true;
      await runGit(['branch', '-dr', `${item.remoteName}/${item.branch}`], cwd).catch(() => {});
    } catch (error) {
      if (/remote ref does not exist/.test(error.message)) {
        remoteDeleted = true;
        await runGit(['branch', '-dr', `${item.remoteName}/${item.branch}`], cwd).catch(() => {});
      } else {
        problems.push('GitHub: ' + error.message);
      }
    }
  }
  if (problems.length && (localDeleted || remoteDeleted)) {
    const partialPrefix = localDeleted
      ? tr('локально удалена; ', 'local deleted; ')
      : tr('удалена на сервере; ', 'remote deleted; ');
    return { localDeleted, remoteDeleted, error: partialPrefix + problems.join('; ') };
  }
  return { localDeleted, remoteDeleted, error: problems.join('; ') };
}

function parseBackupBranchName(ref) {
  const raw = String(ref || '').startsWith('refs/workstation-backup/')
    ? ref.slice('refs/workstation-backup/'.length)
    : String(ref || '');
  const stripped = raw.replace(/-\d{8}[T-]\d{6}(?:-github)?(?:-[0-9a-f-]{8,})?$/i, '');
  return stripped || raw || 'restored-branch';
}

async function listBackupRefs(cwd) {
  const output = await runGit(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(objectname)%09%(subject)', 'refs/workstation-backup'],
    cwd,
  ).catch(() => '');
  const entries = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const ref = (cols[0] || '').trim();
    const sha = (cols[1] || '').trim();
    const subject = cols.slice(2).join('\t').trim();
    if (ref.startsWith('refs/workstation-backup/') && sha) {
      entries.push({ ref, sha, subject });
    }
  }
  return entries;
}

async function resolveFreeBranchName(cwd, candidate) {
  if (!await resolveSha(cwd, 'refs/heads/' + candidate)) return { name: candidate, existed: false };
  let target = `${candidate}-restored`;
  let suffix = 2;
  while (await resolveSha(cwd, 'refs/heads/' + target)) {
    target = `${candidate}-restored-${suffix++}`;
  }
  return { name: target, existed: true };
}

async function restoreBranch(panel, request = {}) {
  const cwd = panel.workspaceRoot();
  const entries = await listBackupRefs(cwd);
  if (!entries.length) {
    throw new PanelError(tr('Нет резервных копий удалённых веток.', 'No deleted-branch backups were found.'));
  }
  let entry = null;
  if (typeof request?.ref === 'string' && request.ref.startsWith('refs/workstation-backup/')) {
    entry = entries.find(item => item.ref === request.ref);
    if (!entry) {
      throw new PanelError(tr('Резервная копия ветки не найдена.', 'The branch backup was not found.'));
    }
  } else if (entries.length === 1) {
    entry = entries[0];
  } else if (typeof panel.vscode?.window?.showQuickPick === 'function') {
    const items = entries.map(item => ({
      label: parseBackupBranchName(item.ref),
      description: `${item.sha.slice(0, 7)} ${item.subject}`.trim(),
      entry: item,
    }));
    const picked = await panel.vscode.window.showQuickPick(items, {
      placeHolder: tr('Выбери резервную копию ветки для восстановления', 'Choose a branch backup to restore'),
    });
    if (!picked) return;
    entry = picked.entry || entries.find(item => item.ref === picked.ref) || null;
    if (!entry) return;
  } else {
    entry = entries[0];
  }

  const candidate = parseBackupBranchName(entry.ref);
  const resolved = await resolveFreeBranchName(cwd, candidate);
  let targetName = resolved.name;
  if (resolved.existed && typeof panel.vscode?.window?.showInputBox === 'function') {
    const entered = await panel.vscode.window.showInputBox({
      prompt: tr(
        `Ветка "${candidate}" уже существует. Введи имя для восстановленной ветки:`,
        `Branch "${candidate}" already exists. Enter a name for the restored branch:`,
      ),
      value: targetName,
    });
    if (entered === undefined) return;
    targetName = entered;
  }
  targetName = await checkBranchName(cwd, targetName);
  if (await resolveSha(cwd, 'refs/heads/' + targetName)) {
    throw new PanelError(tr(`Ветка "${targetName}" уже есть.`, `Branch "${targetName}" already exists.`));
  }
  panel.progress(tr(`Восстановление ветки "${targetName}"…`, `Restoring branch "${targetName}"…`));
  await runGit(['branch', '--', targetName, entry.sha], cwd, VISIBLE);
  const createdSha = (await resolveSha(cwd, 'refs/heads/' + targetName) || '').trim();
  if (createdSha !== entry.sha) {
    throw new PanelError(tr('Не удалось подтвердить восстановление ветки.', 'Could not verify the restored branch.'));
  }
  await runGit(['update-ref', '-d', entry.ref, entry.sha], cwd).catch(() => {});
  panel.notice('ok', tr(`Ветка "${targetName}" восстановлена.`, `Branch "${targetName}" restored.`), { sticky: true });
}

function deletionReport(deleted, failed, backups, keptBranch) {
  let notes = '';
  if (backups.length) notes += tr(' Резервная копия: ', ' Backup: ') + backups.map(backup => backup.ref).join(', ') + '.';
  if (keptBranch) notes += tr(` Изменения ветки "${keptBranch}" сохранены в git stash.`, ` Changes of "${keptBranch}" are kept in git stash.`);
  const done = tr('Удалено: ', 'Deleted: ') + (deleted.join(', ') || tr('нет', 'none'));
  const restoreExtra = backups.length > 0 ? { action: 'restoreBranch', actionPayload: { ref: backups[0].ref } } : {};
  if (!failed.length) return { level: 'ok', text: done + '.' + notes, sticky: Boolean(notes), ...restoreExtra };
  return { level: 'warn', text: done + tr('. Не удалось: ', '. Failed: ') + failed.map(item => `${item.name} (${item.error})`).join('; ') + notes, ...restoreExtra };
}

// Deletes branch(es) according to explicit scope ('local' | 'remote' | 'both').
// Commits the default branch does not have are backed up in refs/workstation-backup/ first.
async function deleteBranches(panel, request) {
  const cwd = panel.workspaceRoot();
  const scope = typeof request?.scope === 'string' && request.scope.trim() ? request.scope.trim().toLowerCase() : 'both';
  if (!ALLOWED_SCOPES.has(scope)) {
    throw new PanelError(tr('Недопустимая область удаления (выбери local, remote или both).', 'Invalid deletion scope (choose local, remote, or both).'));
  }
  const names = await validateDeleteNames(cwd, request.branches);
  const state = await loadReadyState(cwd);
  const remoteName = typeof request?.remote === 'string' && request.remote.trim() ? request.remote.trim() : 'origin';
  const forbidden = new Set(['main', 'master', state.defaultBranch]);
  const mainBranch = names.find(name => forbidden.has(name));
  if (mainBranch) throw new PanelError(tr(`Ветку "${mainBranch}" удалять нельзя: это основная ветка.`, `"${mainBranch}" is the main branch and cannot be deleted.`));
  const deletingCurrentLocal = scope !== 'remote' && names.includes(state.branch);
  if (deletingCurrentLocal) requireSavedEditors(panel, cwd);
  panel.progress(tr('Подготовка удаления…', 'Preparing deletion…'));
  const online = scope === 'local' ? false : await tryFetch(cwd, state.remote, remoteName, panel);
  const plan = await planDeletion(panel, cwd, names, state, online, scope, remoteName);
  if (!await panel.confirm(describeDeletion(plan, state, online, scope, remoteName), tr('Удалить', 'Delete'))) return;
  if (deletingCurrentLocal && (await currentBranch(cwd) !== state.branch ||
      await resolveSha(cwd, `refs/heads/${state.branch}`) !== plan.find(item => item.branch === state.branch).local)) {
    throw new PanelError(tr('Текущая ветка изменилась. Обнови панель и повтори удаление.', 'The current branch changed. Refresh the panel and retry deletion.'));
  }
  const keptBranch = deletingCurrentLocal ? await leaveBranch(cwd, state.branch, names) : '';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const backups = [], deleted = [], failed = [];
  for (const item of plan) {
    const outcome = await deleteOne(panel, cwd, item, stamp, backups);
    if (outcome.error) failed.push({ name: item.branch, error: outcome.error });
    else deleted.push(item.branch);
  }
  if (scope !== 'local') await tryFetch(cwd, state.remote, remoteName, panel);
  const report = deletionReport(deleted, failed, backups, keptBranch);
  const extra = {};
  if (report.sticky) extra.sticky = true;
  if (report.action) extra.action = report.action;
  if (report.actionPayload) extra.actionPayload = report.actionPayload;
  panel.notice(report.level, report.text, extra);
}

module.exports = { newBranch, switchBranch, deleteBranches, restoreBranch, deletionReport, findSafeSwitchTarget };
