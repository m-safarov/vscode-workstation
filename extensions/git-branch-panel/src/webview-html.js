'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isRussian } = require('./text');

const RUSSIAN = {
  commit: 'Commit', refresh: 'Обновить из GitHub', fetch: 'Обновить из GitHub', files: 'Файлы', noFiles: 'Нет изменений', message: 'Сообщение commit',
  suggestTab: 'Tab →', suggestLocal: 'diff', suggestAi: 'AI', suggestAiLoading: 'AI…', suggestRefresh: 'Сгенерировать другую подсказку',
  openDiffHint: 'Кликни по имени файла, чтобы открыть Diff',
  push: 'Push', pull: 'Pull', sync: 'Push и Pull', toPush: 'Исходящие', incoming: 'Входящие', notOnGitHub: 'Ветки ещё нет в GitHub', noRemote: 'Проект не подключён к GitHub (нет origin).',
  noUpstream: 'upstream не настроен',
  behind: 'В GitHub новые commits этой ветки, нажми Pull', syncBranch: 'Получить и объединить', stashAndPull: 'Stash и Pull',
  initRepository: 'Создать репозиторий', connectGitHub: 'Подключить к GitHub', connectSavedPrefix: 'Подключить ',
  switchBranch: 'Переключить ветку', newBranch: 'Новая ветка', branchName: 'Имя', fromBranch: 'Из ветки', create: 'Создать',
  receive: 'Получить изменения', receiveFrom: 'Из ветки', receiveButton: 'Получить',
  pullRequest: 'Pull Request', prHead: 'Из ветки (head)', prBase: 'В ветку (base)', prTitle: 'Заголовок PR', prBody: 'Описание (необязательно)', prDraft: 'Draft PR', prCreate: 'Создать Pull Request', prSelectBranch: '— выбери ветку —',
  conflicts: 'Конфликты', ours: 'Моё', theirs: 'Из GitHub', oursAll: 'Всё моё', theirsAll: 'Всё из GitHub', apply: 'Применить', abortMerge: 'Отменить merge',
  abortRebase: 'Отменить rebase',
  deleteBranch: 'Удалить ветку', deleteScope: 'Область удаления', scopeBoth: 'Локально и в GitHub', scopeLocal: 'Только локально', scopeRemote: 'Только в GitHub', deleteButton: 'Удалить', noBranches: 'Нет веток для удаления', active: 'активная',
  fixAuthor: 'Исправить автора и отправить', signIn: 'Войти в GitHub', signInRepo: 'Войти в GitHub', switchAccount: 'Сменить аккаунт GitHub', syncGitCredentials: 'Войти в GitHub',
  openProfile: 'Открыть профиль на GitHub', openOnGitHub: 'Открыть в GitHub', undoLastCommit: 'Отменить последний commit', restoreBranch: 'Восстановить ветку',
  accountSignedOut: 'GitHub CLI · вход не выполнен', accountUnavailable: 'Не удалось проверить GitHub CLI', retryAccount: 'Проверить аккаунт GitHub',
  author: 'Автор commits', authorOwner: 'владелец репозитория', authorAccount: 'аккаунт GitHub CLI', authorGit: 'из git config', authorNotGitHub: 'не аккаунт GitHub: войди в GitHub', authorSignIn: 'не задан: войди в GitHub', authorNone: 'не задан: подключи репозиторий GitHub',
};

const ENGLISH = {
  commit: 'Commit', refresh: 'Update from GitHub', fetch: 'Update from GitHub', files: 'Files', noFiles: 'No changes', message: 'Commit message',
  suggestTab: 'Tab →', suggestLocal: 'diff', suggestAi: 'AI', suggestAiLoading: 'AI…', suggestRefresh: 'Generate another suggestion',
  openDiffHint: 'Click file name to open Diff',
  push: 'Push', pull: 'Pull', sync: 'Push and Pull', toPush: 'Outgoing', incoming: 'Incoming', notOnGitHub: 'The branch is not on GitHub yet', noRemote: 'The project is not connected to GitHub (no origin).',
  noUpstream: 'no upstream configured',
  behind: 'GitHub has newer commits on this branch, press Pull', syncBranch: 'Get and merge', stashAndPull: 'Stash & Pull',
  initRepository: 'Create repository', connectGitHub: 'Connect to GitHub', connectSavedPrefix: 'Connect ',
  switchBranch: 'Switch branch', newBranch: 'New branch', branchName: 'Name', fromBranch: 'From branch', create: 'Create',
  receive: 'Get changes', receiveFrom: 'From branch', receiveButton: 'Get',
  pullRequest: 'Pull Request', prHead: 'Source branch (head)', prBase: 'Target branch (base)', prTitle: 'PR title', prBody: 'Description (optional)', prDraft: 'Draft PR', prCreate: 'Create Pull Request', prSelectBranch: '— select branch —',
  conflicts: 'Conflicts', ours: 'Mine', theirs: 'From GitHub', oursAll: 'All mine', theirsAll: 'All from GitHub', apply: 'Apply', abortMerge: 'Cancel merge',
  abortRebase: 'Cancel rebase',
  deleteBranch: 'Delete branch', deleteScope: 'Delete scope', scopeBoth: 'Local and GitHub', scopeLocal: 'Local only', scopeRemote: 'GitHub only', deleteButton: 'Delete', noBranches: 'No branches to delete', active: 'active',
  fixAuthor: 'Fix author and push', signIn: 'Sign in to GitHub', signInRepo: 'Sign in to GitHub', switchAccount: 'Switch GitHub account', syncGitCredentials: 'Sign in to GitHub',
  openProfile: 'Open GitHub profile', openOnGitHub: 'Open on GitHub', undoLastCommit: 'Undo last commit', restoreBranch: 'Restore branch',
  accountSignedOut: 'GitHub CLI · signed out', accountUnavailable: 'Could not verify GitHub CLI', retryAccount: 'Check GitHub account',
  author: 'Commit author', authorOwner: 'repository owner', authorAccount: 'GitHub CLI account', authorGit: 'from git config', authorNotGitHub: 'not a GitHub account: sign in to GitHub', authorSignIn: 'not set: sign in to GitHub', authorNone: 'not set: connect a GitHub repository',
};

const ICONS = {
  chevron: '<svg class="icon-svg chevron-svg" width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  repo: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 2.5A1.5 1.5 0 0 1 4.5 1h8A1.5 1.5 0 0 1 14 2.5v10a1.5 1.5 0 0 1-1.5 1.5H5.5m-2.5-11.5v10A1.5 1.5 0 0 0 4.5 14h1m-2.5-1.5A1.5 1.5 0 0 1 4.5 11h9.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  user: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="5.2" r="2.7" stroke="currentColor" stroke-width="1.35"/><path d="M2.8 13.8c.7-2.4 2.7-3.8 5.2-3.8s4.5 1.4 5.2 3.8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  refresh: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.7h-2.7" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  externalLink: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  commit: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="2.7" stroke="currentColor" stroke-width="1.45"/><path d="M1.5 8h3.8M10.7 8h3.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
  push: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 12.5v-9m0 0L2.5 6M5 3.5L7.5 6M11 3.5v9m0 0L8.5 10m2.5 2.5l2.5-2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  switch: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.7" stroke="currentColor" stroke-width="1.35"/><circle cx="4.5" cy="12.5" r="1.7" stroke="currentColor" stroke-width="1.35"/><circle cx="11.5" cy="6" r="1.7" stroke="currentColor" stroke-width="1.35"/><path d="M4.5 5.2v5.6M11.5 7.7c0 2-1.8 3-4.2 3H6.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  new: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  receive: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5v8m0 0l-3-3m3 3l3-3M2.5 13h11" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  pr: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="4.2" cy="3.8" r="1.7" stroke="currentColor" stroke-width="1.35"/><circle cx="4.2" cy="12.2" r="1.7" stroke="currentColor" stroke-width="1.35"/><circle cx="11.8" cy="12.2" r="1.7" stroke="currentColor" stroke-width="1.35"/><path d="M4.2 5.5v5M11.8 10.5V5.8a2 2 0 0 0-2-2H8.2m0 0l1.4-1.4M8.2 3.8l1.4 1.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  delete: '<svg class="icon-svg section-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.3A1.2 1.2 0 0 0 6.3 14h3.4a1.2 1.2 0 0 0 1.2-1.2l.6-8.3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  switchAccount: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="6" cy="5.2" r="2.3" stroke="currentColor" stroke-width="1.35"/><path d="M2 13.3c.6-2 2.1-3.1 4-3.1 1.4 0 2.6.6 3.4 1.7M10.5 4.2h3.5m0 0-1.4-1.4M14 4.2l-1.4 1.4M14 8.2h-3.5m0 0 1.4-1.4M10.5 8.2l1.4 1.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const assetCache = new Map();

function readAsset(name) {
  if (!assetCache.has(name)) {
    assetCache.set(name, fs.readFileSync(path.join(__dirname, 'webview', name), 'utf8'));
  }
  return assetCache.get(name);
}

function block(id, title, open, content, extraHeader = '') {
  const icon = ICONS[id] || '';
  return `
<div class="block${open ? ' open' : ''}" id="block-${id}">
  <div class="block-header" data-block="${id}">
    <div class="header-left"><span class="chevron">${ICONS.chevron}</span>${icon}<span>${title}</span></div>${extraHeader}
  </div>
  <div class="block-content" id="content-${id}"${open ? '' : ' hidden'}>${content}
  </div>
</div>`;
}

function renderBody(ui) {
  const commit = `
    <label class="check-row select-all"><input type="checkbox" id="selectAll"><span id="filesTitle">${ui.files}</span></label>
    <div class="file-list" id="changedFiles"></div>
    <textarea id="commitMessage" rows="2" placeholder="${ui.message}"></textarea>
    <div class="commit-suggestion" id="commitSuggestionBar" hidden>
      <span class="suggest-key">${ui.suggestTab}</span>
      <span class="suggest-text" id="commitSuggestionText" title="${ui.suggestTab}"></span>
      <span class="suggest-badge" id="commitSuggestionBadge"></span>
      <button class="suggest-refresh" id="commitSuggestionRefresh" type="button" title="${ui.suggestRefresh}">${ICONS.refresh}</button>
    </div>
    <button class="btn btn-primary" id="commitButton" disabled>${ui.commit}</button>
    <button class="btn btn-secondary" id="undoCommitButton" data-command="undoLastCommit" hidden>${ui.undoLastCommit}</button>`;
  const push = `
    <div class="target-summary" id="pushSummary">—</div>
    <div class="target-summary sub-summary" id="syncDirectionSummary" hidden>—</div>
    <div class="btn-row" id="syncRow">
      <button class="btn btn-primary" id="pushButton" disabled>${ui.push}</button>
      <button class="btn btn-secondary" id="syncButton" data-command="syncBranch">${ui.pull}</button>
    </div>
    <button class="btn btn-primary" id="connectButton" data-command="connectGitHub" hidden>${ui.connectGitHub}</button>
    <button class="btn btn-secondary" id="connectSavedButton" hidden></button>
    <div class="behind-text" id="behindText" hidden></div>`;
  const switchBranch = `
    <select id="branchSelect"></select>`;
  const newBranch = `
    <div class="field-label">${ui.branchName}</div><input type="text" id="newBranchName" placeholder="day-2">
    <div class="field-label">${ui.fromBranch}</div><select id="newBranchBase"></select>
    <button class="btn btn-secondary" id="newBranchButton">${ui.create}</button>`;
  const receive = `
    <div class="field-label">${ui.receiveFrom}</div><select id="pullSource"></select>
    <div class="target-summary sub-summary" id="pullSummary">—</div>
    <button class="btn btn-primary" id="pullButton">${ui.receiveButton}</button>
    <div id="conflictPanel" hidden>
      <div class="field-label">${ui.conflicts}</div>
      <div id="conflictList"></div>
      <div class="btn-row"><button class="btn btn-secondary" data-choose="ours">${ui.oursAll}</button><button class="btn btn-secondary" data-choose="theirs">${ui.theirsAll}</button></div>
      <button class="btn btn-primary" id="resolveButton">${ui.apply}</button>
      <button class="btn btn-secondary" data-command="abortOperation">${ui.abortMerge}</button>
    </div>`;
  const pr = `
    <div class="field-label">${ui.prHead}</div><select id="prHead"></select>
    <div class="field-label">${ui.prBase}</div><select id="prBase"></select>
    <div class="field-label">${ui.prTitle}</div><input type="text" id="prTitle" placeholder="feat: describe your change">
    <div class="field-label">${ui.prBody}</div><textarea id="prBody" rows="2" placeholder="${ui.prBody}"></textarea>
    <label class="check-row"><input type="checkbox" id="prDraft"><span>${ui.prDraft}</span></label>
    <button class="btn btn-primary" id="createPrButton" disabled>${ui.prCreate}</button>
    <div class="target-summary sub-summary" id="prResult" hidden></div>`;
  const remove = `
    <div class="field-label">${ui.deleteScope}</div>
    <select id="deleteScope">
      <option value="both">${ui.scopeBoth}</option>
      <option value="local">${ui.scopeLocal}</option>
      <option value="remote">${ui.scopeRemote}</option>
    </select>
    <div class="branch-checklist" id="deleteChecklist"></div>
    <button class="btn btn-danger" id="deleteButton" disabled>${ui.deleteButton}</button>
    <button class="btn btn-secondary" id="restoreBranchButton" data-command="restoreBranch" hidden>${ui.restoreBranch}</button>`;
  return `
<div class="account-card" id="accountCard" hidden>
  <div class="account-profile" id="accountProfile" role="button" tabindex="-1" title="${ui.openProfile}">
    <div class="account-avatar-wrap">
      <img class="account-avatar" id="accountAvatar" referrerpolicy="no-referrer" alt="" width="28" height="28" hidden>
      <span class="account-initials" id="accountInitials" aria-hidden="true" hidden></span>
      <span class="account-status-dot" id="accountStatusDot" aria-hidden="true" hidden></span>
    </div>
    <div class="account-label" aria-live="polite">
      <strong id="accountName"></strong>
      <span class="account-handle" id="accountHandle" hidden></span>
    </div>
  </div>
  <button class="refresh-btn" id="signInAccountButton" data-command="signIn" type="button" aria-label="${ui.signIn}" title="${ui.signIn}" hidden>${ICONS.user}</button>
  <button class="refresh-btn" id="switchAccountButton" data-command="switchAccount" type="button" aria-label="${ui.switchAccount}" title="${ui.switchAccount}" hidden>${ICONS.switchAccount}</button>
  <button class="refresh-btn" id="retryAccountButton" data-command="refresh" type="button" aria-label="${ui.retryAccount}" title="${ui.retryAccount}" hidden>${ICONS.refresh}</button>
</div>
<div class="status-bar" id="notice" hidden>
  <div class="status-head">
    <span class="status-icon" id="noticeIcon" aria-hidden="true"></span>
    <div class="status-text" id="noticeText"></div>
  </div>
  <pre id="noticeDetails" hidden></pre>
  <button class="btn btn-secondary" id="noticeAction" hidden></button>
</div>
<div class="status-bar status-warn" id="repoProblem" hidden>
  <div class="status-head">
    <span class="status-icon" aria-hidden="true"><svg class="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2L14 13H2L8 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.3v3.2M8 11.4h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>
    <div class="status-text" id="repoProblemText"></div>
  </div>
  <button class="btn btn-secondary" id="abortRebaseButton" data-command="abortOperation" hidden>${ui.abortRebase}</button>
  <div class="btn-row" id="startRow" hidden>
    <button class="btn btn-primary" data-command="initRepository">${ui.initRepository}</button>
    <button class="btn btn-secondary" data-command="connectGitHub">${ui.connectGitHub}</button>
  </div>
</div>
<div class="repo-card" id="repoCard" hidden>
  <div class="repo-row" id="repoToggle" role="button" tabindex="0" aria-expanded="false" aria-controls="authorRow">
    <span class="chevron">${ICONS.chevron}</span>
    <span class="repo-icon" aria-hidden="true">${ICONS.repo}</span>
    <div class="repo-summary" id="repoSummary" hidden></div>
    <button class="refresh-btn" id="openGitHubButton" data-command="openOnGitHub" title="${ui.openOnGitHub}" aria-label="${ui.openOnGitHub}" hidden>${ICONS.externalLink}</button>
    <button class="refresh-btn" data-command="fetch" title="${ui.refresh}" aria-label="${ui.refresh}">${ICONS.refresh}</button>
  </div>
  <div class="author-row" id="authorRow" hidden>
    <span class="author-icon" id="authorIcon" aria-hidden="true">${ICONS.user}</span>
    <div class="author-line" id="authorLine" hidden></div>
  </div>
</div>
<div id="blocks">${block('commit', ui.commit, true, commit)}${block('push', ui.sync, true, push)}${block('switch', ui.switchBranch, false, switchBranch)}${block('new', ui.newBranch, false, newBranch)}${block('receive', ui.receive, false, receive)}${block('pr', ui.pullRequest, false, pr)}${block('delete', ui.deleteBranch, false, remove)}
</div>`;
}

function renderHtml() {
  const ui = isRussian() ? RUSSIAN : ENGLISH;
  const nonce = crypto.randomBytes(16).toString('hex');
  return `<!DOCTYPE html>
<html lang="${isRussian() ? 'ru' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https://avatars.githubusercontent.com; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
${readAsset('view.css')}</style>
</head>
<body>${renderBody(ui)}
<script nonce="${nonce}">const UI = ${JSON.stringify(ui)};</script>
<script nonce="${nonce}">
${readAsset('view.js')}</script>
</body>
</html>`;
}

module.exports = { renderHtml, RUSSIAN, ENGLISH };
