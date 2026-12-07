'use strict';

const vscode = acquireVsCodeApi();
// The extension refreshes the panel on every file and .git change; this slow
// check only covers changes the editor's file watcher does not report.
const REFRESH_INTERVAL_MS = 20000;
const SUGGEST_DEBOUNCE_MS = 450;
// A plain success message leaves after this time; errors, warnings, progress and
// messages the extension marks sticky (a link, a backup, kept changes) stay.
const NOTICE_HIDE_MS = 5000;
let noticeTimer = null;
// The panel moves up when the message goes, so while the pointer is over the
// panel the message waits and leaves when the pointer does: nothing jumps under a click.
let pointerInPanel = false;
let hideWhenPointerLeaves = false;
let state = null;
let busy = false;
let renderedFilesKey = '';
let renderedBranchesKey = '';
let activeSuggestion = '';
let activeSuggestionSource = 'none';
let activeSuggestionLoadingAi = false;
let suggestRequestId = 0;
let suggestTimer = null;
let lastSuggestionContextKey = '';
let lastPullAction = { command: 'syncBranch', data: {} };

function byId(id) {
  return document.getElementById(id);
}

function span(className, text) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function hint(text) {
  const element = document.createElement('div');
  element.className = 'hint-text';
  element.textContent = text;
  return element;
}

function runAction(command, data) {
  if (busy) return;
  busy = true;
  renderControls();
  vscode.postMessage(Object.assign({ command }, data || {}));
}

function toggleBlock(id) {
  const content = byId('content-' + id);
  setBlockOpen(id, content.hidden);
}

// The repository card is an accordion, closed by default: one line with the
// repository, branch, ↓↑ and Refresh; open, it also shows the commit author.
// The choice is kept while the panel lives.
const viewState = Object.assign({ repoOpen: false }, typeof vscode.getState === 'function' ? vscode.getState() : null);

function setRepoOpen(open) {
  viewState.repoOpen = open;
  const card = byId('repoCard');
  if (card.classList && typeof card.classList.toggle === 'function') card.classList.toggle('open', open);
  else card.className = open ? 'repo-card open' : 'repo-card';
  byId('repoToggle').setAttribute('aria-expanded', String(open));
  if (typeof vscode.setState === 'function') vscode.setState(viewState);
}

const STATUS_ICONS = {
  ok: '<svg class="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error: '<svg class="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  warn: '<svg class="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2L14 13H2L8 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.3v3.2M8 11.4h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  info: '<svg class="icon-svg spin-svg" width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

const AUTHOR_ICONS = {
  ok: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 1.5l5 2v4.3c0 3.1-2.1 5.6-5 6.7-2.9-1.1-5-3.6-5-6.7V3.5l5-2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M5.7 8.1l1.6 1.6 3.1-3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg class="icon-svg" width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 2.2L14 13H2L8 2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M8 6.4v3M8 11.3h.01" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
};

const LOCK_SVG = '<svg class="icon-svg" width="11" height="11" viewBox="0 0 16 16" fill="none"><rect x="3.5" y="7" width="9" height="6.8" rx="1.4" stroke="currentColor" stroke-width="1.35"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';

function setBlockOpen(id, open) {
  byId('content-' + id).hidden = !open;
  const blockEl = byId('block-' + id);
  if (blockEl) {
    if (blockEl.classList && typeof blockEl.classList.toggle === 'function') blockEl.classList.toggle('open', open);
    else blockEl.className = open ? 'block open' : 'block';
  }
}

// Commit message suggestion (debounced, Tab-accepted only when empty, never auto-commits)

function clearCommitSuggestion() {
  activeSuggestion = '';
  activeSuggestionSource = 'none';
  activeSuggestionLoadingAi = false;
  const bar = byId('commitSuggestionBar');
  if (bar) bar.hidden = true;
}

function acceptCommitSuggestion() {
  if (busy) return false;
  const box = byId('commitMessage');
  if (!activeSuggestion || !box || box.value.trim().length > 0) return false;
  box.value = activeSuggestion;
  clearCommitSuggestion();
  renderControls();
  return true;
}

function renderCommitSuggestion() {
  const bar = byId('commitSuggestionBar');
  const box = byId('commitMessage');
  if (!bar || !box) return;
  const hasManual = Boolean(box.value && box.value.trim().length > 0);
  if (!activeSuggestion || hasManual || !checkedFiles().length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const textEl = byId('commitSuggestionText');
  const badgeEl = byId('commitSuggestionBadge');
  if (textEl) textEl.textContent = activeSuggestion;
  if (badgeEl) {
    badgeEl.textContent = activeSuggestionLoadingAi
      ? (UI.suggestAiLoading || 'AI…')
      : (activeSuggestionSource === 'ai' ? UI.suggestAi : UI.suggestLocal);
  }
}

function scheduleCommitSuggestion(forceRefresh) {
  if (typeof clearTimeout === 'function' && suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  const box = byId('commitMessage');
  const files = checkedFiles();
  if (!state || state.error || !files.length || (box && box.value.trim().length > 0)) {
    lastSuggestionContextKey = '';
    clearCommitSuggestion();
    return;
  }
  const contextKey = JSON.stringify([state.root, state.branch, files, renderedFilesKey, state.diffStamp || '']);
  if (!forceRefresh && contextKey === lastSuggestionContextKey && activeSuggestion) {
    renderCommitSuggestion();
    return;
  }
  lastSuggestionContextKey = contextKey;
  if (!forceRefresh) clearCommitSuggestion();
  else {
    activeSuggestionLoadingAi = true;
    renderCommitSuggestion();
  }
  const reqId = ++suggestRequestId;
  const dispatch = () => {
    suggestTimer = null;
    if (reqId !== suggestRequestId) return;
    if (box && box.value.trim().length > 0) return;
    vscode.postMessage({ command: 'suggestCommit', files, requestId: reqId, forceRefresh: Boolean(forceRefresh) });
  };
  if (!forceRefresh && typeof setTimeout === 'function') suggestTimer = setTimeout(dispatch, SUGGEST_DEBOUNCE_MS);
  else dispatch();
}

function handleCommitSuggestionResponse(message) {
  if (!message || message.requestId !== suggestRequestId) return;
  const box = byId('commitMessage');
  if (box && box.value.trim().length > 0) {
    clearCommitSuggestion();
    return;
  }
  activeSuggestion = typeof message.suggestion === 'string' ? message.suggestion.trim() : '';
  activeSuggestionSource = message.source || 'local';
  activeSuggestionLoadingAi = Boolean(message.loadingAi);
  renderCommitSuggestion();
}

function handleCommitKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !byId('commitButton').disabled) {
    commit();
    return;
  }
  if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    if (acceptCommitSuggestion()) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
    }
  }
}

// Files

function fileInputs() {
  return Array.from(byId('changedFiles').querySelectorAll('input'));
}

function selectableFiles() {
  return fileInputs().filter(input => input.dataset.secret !== 'true');
}

function checkedFiles() {
  return selectableFiles().filter(input => input.checked).map(input => input.dataset.file);
}

function statusBadgeClass(code) {
  const s = String(code || '').trim();
  if (s === '??' || s.includes('A')) return 'file-status st-add';
  if (s.includes('D')) return 'file-status st-del';
  if (s.includes('R')) return 'file-status st-ren';
  return 'file-status st-mod';
}

function fileRow(item, previous) {
  const row = document.createElement('div');
  row.className = 'check-row' + (item.secret ? ' secret-file' : '');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !item.secret && (previous.has(item.file) ? previous.get(item.file) : true);
  input.dataset.file = item.file;
  input.dataset.secret = String(item.secret);
  input.addEventListener('change', () => {
    renderControls();
    scheduleCommitSuggestion();
  });
  const name = (item.originalFile ? item.originalFile + ' → ' : '') + item.file;
  const fileEl = span('file-name file-link', name);
  fileEl.title = UI.openDiffHint || '';
  if (item.secret) {
    const lock = document.createElement('span');
    lock.className = 'secret-lock';
    lock.innerHTML = LOCK_SVG;
    fileEl.appendChild(lock);
  }
  fileEl.addEventListener('click', () => {
    vscode.postMessage({ command: 'openDiff', file: item.file, originalFile: item.originalFile || '', status: item.status });
  });
  row.append(input, span(statusBadgeClass(item.status), item.status), fileEl);
  return row;
}

// Rebuilt only when the list changed, so ticks survive live refreshes.
function updateChangedFiles(files) {
  const key = JSON.stringify(files);
  if (key === renderedFilesKey) return;
  renderedFilesKey = key;
  const list = byId('changedFiles');
  const previous = new Map(fileInputs().map(input => [input.dataset.file, input.checked]));
  list.innerHTML = '';
  if (!files.length) list.appendChild(hint(UI.noFiles));
  for (const item of files) list.appendChild(fileRow(item, previous));
}

function updateSelectAll() {
  const all = selectableFiles();
  const checked = all.filter(input => input.checked).length;
  byId('selectAll').checked = all.length > 0 && checked === all.length;
  byId('selectAll').indeterminate = checked > 0 && checked < all.length;
  byId('filesTitle').textContent = UI.files + (all.length ? ' (' + checked + '/' + all.length + ')' : '');
}

function selectAllFiles(checked) {
  selectableFiles().forEach(input => { input.checked = checked; });
  renderControls();
  scheduleCommitSuggestion();
}

// Repository / Push / Pull

function updateRepoSummary(current) {
  const card = byId('repoCard');
  const summary = byId('repoSummary');
  const openGitHub = byId('openGitHubButton');
  if (openGitHub) openGitHub.hidden = !current || !current.isRepo || Boolean(current.error) || !current.isGitHub;
  if (!summary) return;
  if (!current || !current.isRepo || current.error) {
    summary.hidden = true;
    if (card) card.hidden = true;
    return;
  }
  const repoLabel = current.repoName || current.root || '';
  const upstreamLabel = current.upstream ? current.upstream : UI.noUpstream;
  summary.hidden = false;
  if (card) card.hidden = false;
  summary.textContent = repoLabel + ' · ' + current.branch + ' (' + upstreamLabel + ') · ↓' + (current.behind || 0) + ' ↑' + (current.ahead || 0);
}

function canPush(current) {
  const hasSomethingToPush = current.ahead > 0 || !current.remoteBranchExists;
  // With newer commits in GitHub a push is rejected; "Get and merge" comes first.
  return Boolean(current.remote) && current.hasCommits && hasSomethingToPush && current.behind === 0 && !current.mergeInProgress;
}

// Pull merges the tracking branch (configured upstream or origin/<branch>).
function canPull(current) {
  return Boolean(current.remote) && current.remoteBranchExists && !current.mergeInProgress;
}

function updatePush(current) {
  const connected = Boolean(current.remote);
  const targetRef = current.upstream || ('origin/' + current.branch);
  let summary = UI.noRemote;
  if (connected) {
    summary = 'Push: ' + current.branch + ' → ' + targetRef;
    if (current.ahead > 0) summary += ' · ' + UI.toPush + ': ' + current.ahead;
    else if (!current.remoteBranchExists) summary += ' · ' + UI.notOnGitHub;
  }
  byId('pushSummary').textContent = summary;
  const dirEl = byId('syncDirectionSummary');
  if (dirEl) {
    dirEl.hidden = !connected;
    dirEl.textContent = connected
      ? 'Pull: ' + targetRef + ' → ' + current.branch + (current.behind > 0 ? ' · ' + UI.incoming + ': ' + current.behind : '')
      : '';
  }
  byId('syncRow').hidden = !connected;
  byId('connectButton').hidden = connected;
  const savedBtn = byId('connectSavedButton');
  if (savedBtn) {
    const saved = !connected && current.savedDefaultRepo && current.savedDefaultRepo.slug && current.savedDefaultRepo.url
      ? current.savedDefaultRepo : null;
    savedBtn.hidden = !saved;
    savedBtn.textContent = saved ? ((UI.connectSavedPrefix || 'Connect ') + saved.slug) : '';
    savedBtn.dataset.savedUrl = saved ? saved.url : '';
  }
  byId('pushButton').textContent = current.ahead > 0 ? UI.push + ' (' + current.ahead + ')' : UI.push;
  byId('syncButton').textContent = current.behind > 0 ? UI.pull + ' (' + current.behind + ')' : UI.pull;
  byId('behindText').hidden = !(connected && current.behind > 0);
  byId('behindText').textContent = UI.behind + ': ' + current.behind;
}

function readSelectedPullSource(current) {
  const select = byId('pullSource');
  if (!select || !select.value) return { remote: '', branch: '' };
  const raw = select.value;
  const sep = raw.indexOf('\0');
  if (sep > 0) {
    return { remote: raw.slice(0, sep), branch: raw.slice(sep + 1) };
  }
  return { remote: (current && current.upstreamRemote) || 'origin', branch: raw };
}

function updatePullSummary(current) {
  const el = byId('pullSummary');
  if (!el || !current) return;
  const picked = readSelectedPullSource(current);
  el.textContent = picked.branch ? (picked.remote + '/' + picked.branch + ' → ' + current.branch) : '—';
}

// Branches & Pull Requests

function fillBranchSelect(id, branches, fallback, keepPrevious, emptyOptionLabel) {
  const select = byId(id);
  if (!select) return;
  const previous = select.value;
  const selected = keepPrevious && branches.some(branch => (branch.value || branch.name) === previous) ? previous : fallback;
  select.innerHTML = '';
  if (emptyOptionLabel) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = emptyOptionLabel;
    emptyOpt.selected = !selected;
    select.appendChild(emptyOpt);
  }
  for (const branch of branches) {
    const option = document.createElement('option');
    const value = branch.value || branch.name;
    option.value = value;
    option.textContent = branch.label || (branch.name + (branch.isCurrent ? ' (' + UI.active + ')' : ''));
    option.selected = value === selected;
    select.appendChild(option);
  }
}

function updateBranchLists(current) {
  const remote = current.branches.filter(branch => branch.isRemote);
  const remoteList = Array.isArray(current.remoteBranches) && current.remoteBranches.length
    ? current.remoteBranches
    : remote.map(branch => ({ remote: 'origin', branch: branch.name, ref: 'origin/' + branch.name }));
  const uniqueRemotes = new Set(remoteList.map(item => item.remote));
  const multiRemote = uniqueRemotes.size > 1;
  const pullOptions = remoteList.map(item => ({
    name: item.branch,
    value: item.remote + '\0' + item.branch,
    label: multiRemote ? item.ref : item.branch,
    isCurrent: false,
  }));
  const defaultRemote = current.upstreamRemote || 'origin';
  const upstreamKey = current.upstreamBranch ? (defaultRemote + '\0' + current.upstreamBranch) : '';
  const currentKey = defaultRemote + '\0' + current.branch;
  const fallbackKey = 'origin\0' + current.defaultBranch;
  const pullFallback = pullOptions.some(opt => opt.value === upstreamKey) ? upstreamKey
    : pullOptions.some(opt => opt.value === currentKey) ? currentKey
    : pullOptions.some(opt => opt.value === fallbackKey) ? fallbackKey
    : (pullOptions[0] ? pullOptions[0].value : '');
  fillBranchSelect('branchSelect', current.branches, current.branch, false);
  fillBranchSelect('newBranchBase', current.branches, current.branch, true);
  fillBranchSelect('pullSource', pullOptions, pullFallback, true);
  updatePullSummary(current);
  // PR selectors: explicit choices; never silently force main when user chose another base.
  fillBranchSelect('prHead', remote, remote.some(b => b.name === current.branch) ? current.branch : '', true, UI.prSelectBranch);
  const prBaseDefault = remote.some(b => b.name === current.defaultBranch && b.name !== current.branch) ? current.defaultBranch : '';
  fillBranchSelect('prBase', remote, prBaseDefault, true, UI.prSelectBranch);
}

function showPrResult(pr) {
  const box = byId('prResult');
  if (!box) return;
  if (!pr || !pr.url) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.textContent = '#' + pr.number + ' (' + pr.head + ' → ' + pr.base + '): ' + pr.url;
  const draftBox = byId('prDraft');
  if (!pr.existing && draftBox) draftBox.checked = false;
}

function deleteSelection() {
  return Array.from(byId('deleteChecklist').querySelectorAll('input')).filter(input => input.checked).map(input => input.dataset.branch);
}

function updateDeleteList(branches, current) {
  const list = byId('deleteChecklist');
  const previous = new Set(deleteSelection());
  list.innerHTML = '';
  const deletable = branches.filter(branch => !branch.isDefault);
  if (!deletable.length) list.appendChild(hint(UI.noBranches));
  for (const branch of deletable) {
    const row = document.createElement('label');
    row.className = 'branch-item';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.branch = branch.name;
    input.checked = previous.has(branch.name);
    input.addEventListener('change', renderControls);
    const scopeHint = branch.isLocal && branch.isRemote ? '' : (branch.isLocal ? ' [local]' : ' [remote]');
    row.append(input, span('', (branch.name === current ? branch.name + ' (' + UI.active + ')' : branch.name) + scopeHint));
    list.appendChild(row);
  }
}

// Conflicts

function renderConflicts(files) {
  const list = byId('conflictList');
  const previous = new Map(Array.from(list.querySelectorAll('select'), select => [select.dataset.conflict, select.value]));
  list.innerHTML = '';
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'check-row';
    const select = document.createElement('select');
    select.dataset.conflict = file;
    for (const [value, label] of [['ours', UI.ours], ['theirs', UI.theirs]]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    if (previous.has(file)) select.value = previous.get(file);
    row.append(span('file-name', file), select);
    list.appendChild(row);
  }
}

function updateConflicts(current) {
  byId('conflictPanel').hidden = !current.mergeInProgress;
  byId('pullButton').hidden = current.mergeInProgress;
  if (!current.mergeInProgress) return;
  setBlockOpen('receive', true);
  renderConflicts(current.conflicts);
}

function conflictChoices() {
  const choices = {};
  byId('conflictList').querySelectorAll('select').forEach(select => { choices[select.dataset.conflict] = select.value; });
  return choices;
}

function chooseForAll(side) {
  byId('conflictList').querySelectorAll('select').forEach(select => { select.value = side; });
  runAction('resolveConflicts', { resolutions: conflictChoices() });
}

// State and controls

// A folder without Git offers to create the repository or connect GitHub.
function updateRepoProblem(current) {
  byId('repoProblem').hidden = !current.error;
  byId('repoProblemText').textContent = current.error || '';
  byId('abortRebaseButton').hidden = !current.rebaseInProgress;
  byId('startRow').hidden = current.isRepo || !current.cwd;
}

function accountInitials(name, login) {
  const source = String(name || '').trim() || String(login || '').trim().replace(/^@+/, '');
  if (!source) return '';
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (Array.from(parts[0])[0] + Array.from(parts[1])[0]).toUpperCase();
  }
  const single = parts[0] || source;
  return Array.from(single).slice(0, 2).join('').toUpperCase();
}

function showAccount({ account, unavailable }) {
  byId('accountCard').hidden = false;
  const avatar = byId('accountAvatar');
  const avatarUrl = account?.avatarUrl;
  if (avatar) {
    if (avatarUrl) avatar.src = avatarUrl;
    else if (typeof avatar.removeAttribute === 'function') avatar.removeAttribute('src');
    else delete avatar.src;
    avatar.hidden = !avatarUrl;
  }
  const initials = byId('accountInitials');
  if (initials) {
    initials.textContent = account ? accountInitials(account.name, account.login) : '';
    initials.hidden = !account || Boolean(avatarUrl);
  }
  const statusDot = byId('accountStatusDot');
  if (statusDot) statusDot.hidden = !account;
  const profile = byId('accountProfile');
  if (profile) {
    if (profile.dataset) profile.dataset.login = account?.login || '';
    profile.className = 'account-profile' + (account ? ' clickable' : '');
    profile.tabIndex = account ? 0 : -1;
    profile.title = account ? (UI.openProfile || 'Open GitHub profile') : '';
    if (typeof profile.setAttribute === 'function') {
      profile.setAttribute('tabindex', account ? '0' : '-1');
      profile.setAttribute('aria-label', account ? (UI.openProfile || 'Open GitHub profile') + ' @' + account.login : '');
    }
  }
  byId('accountName').textContent = account?.name || (unavailable ? UI.accountUnavailable : UI.accountSignedOut);
  const handle = byId('accountHandle');
  handle.textContent = account ? '@' + account.login + ' · GitHub CLI' : '';
  handle.hidden = !account;
  byId('signInAccountButton').hidden = Boolean(account) || unavailable;
  byId('switchAccountButton').hidden = !account;
  byId('retryAccountButton').hidden = !unavailable;
}

// Whose name the next commit carries: shown ONCE inside the unified repo card
// with a verified shield icon (or warning icon if not a GitHub address).
function showAuthor(author) {
  const line = byId('authorLine');
  const row = byId('authorRow');
  const icon = byId('authorIcon');
  line.hidden = !author;
  if (row) row.hidden = !author;
  if (!author) return;
  const isWarn = author.github === false || !author.name;
  const source = author.github === false ? UI.authorNotGitHub : { owner: UI.authorOwner, account: UI.authorAccount, git: UI.authorGit }[author.source];
  const unset = author.github === false ? UI.authorSignIn : UI.authorNone;
  line.textContent = UI.author + ': ' + (author.name ? author.name + ' · ' + source : unset);
  if (row) row.className = 'author-row' + (isWarn ? ' author-warn' : '');
  if (icon) icon.innerHTML = isWarn ? AUTHOR_ICONS.warn : AUTHOR_ICONS.ok;
}

function applyState(next) {
  const prevRoot = state ? state.root : null;
  const prevBranch = state ? state.branch : null;
  state = next;
  busy = Boolean(next.busy);
  updateRepoProblem(next);
  updateRepoSummary(next);
  byId('blocks').hidden = Boolean(next.error);
  if (next.error) {
    byId('authorLine').hidden = true;
    const row = byId('authorRow');
    if (row) row.hidden = true;
    clearCommitSuggestion();
  }
  if (!next.error) {
    if (prevRoot && prevRoot !== next.root) {
      renderedFilesKey = '';
      for (const id of ['commitMessage', 'newBranchName', 'prTitle', 'prBody']) {
        const el = byId(id);
        if (el) el.value = '';
      }
      const draftBox = byId('prDraft');
      if (draftBox) draftBox.checked = false;
      const notice = byId('notice');
      if (notice) notice.hidden = true;
    }
    if (prevRoot !== next.root || prevBranch !== next.branch) {
      lastSuggestionContextKey = '';
      clearCommitSuggestion();
      showPrResult(null);
    }
    updateChangedFiles(next.changedFiles);
    updatePush(next);
    const branchesKey = JSON.stringify([next.root, next.branch, next.defaultBranch, next.upstreamRemote,
      next.upstreamBranch, next.branches, next.remoteBranches]);
    if (branchesKey !== renderedBranchesKey) {
      updateBranchLists(next);
      updateDeleteList(next.branches, next.branch);
      renderedBranchesKey = branchesKey;
    }
    updateConflicts(next);
    scheduleCommitSuggestion();
  }
  renderControls();
}

function renderControls() {
  document.querySelectorAll('button, input, select, textarea').forEach(element => { element.disabled = busy; });
  const undoBtn = byId('undoCommitButton');
  const restoreBtn = byId('restoreBranchButton');
  if (!state || state.error) {
    if (undoBtn) undoBtn.hidden = true;
    if (restoreBtn) restoreBtn.hidden = true;
  }
  if (busy || !state || state.error) return;
  fileInputs().forEach(input => { input.disabled = input.dataset.secret === 'true'; });
  updateSelectAll();
  byId('selectAll').disabled = selectableFiles().length === 0;
  byId('commitButton').disabled = checkedFiles().length === 0 || !byId('commitMessage').value.trim();
  if (undoBtn) {
    const canUndo = Boolean(state && !state.error && state.hasCommits && !state.detached && !state.mergeInProgress && !state.rebaseInProgress && (state.ahead > 0 || state.canUndoCommit === true));
    undoBtn.hidden = !canUndo;
    undoBtn.disabled = !canUndo;
  }
  byId('pushButton').disabled = !canPush(state);
  byId('syncButton').disabled = !canPull(state);
  byId('pullButton').disabled = !byId('pullSource').value;
  byId('newBranchButton').disabled = !byId('newBranchName').value.trim();
  const prHead = byId('prHead')?.value || '';
  const prBase = byId('prBase')?.value || '';
  const prTitle = byId('prTitle')?.value?.trim() || '';
  const prBtn = byId('createPrButton');
  if (prBtn) prBtn.disabled = !state.isGitHub || !prHead || !prBase || prHead === prBase || !prTitle;
  byId('deleteButton').disabled = deleteSelection().length === 0;
  byId('deleteButton').textContent = UI.deleteButton + (deleteSelection().length ? ' (' + deleteSelection().length + ')' : '');
  if (restoreBtn) {
    const backupCount = Array.isArray(state?.backupRefs) ? state.backupRefs.length : 0;
    restoreBtn.hidden = backupCount === 0;
    restoreBtn.disabled = backupCount === 0;
    restoreBtn.textContent = backupCount > 0
      ? (UI.restoreBranch || 'Restore branch') + ' (' + backupCount + ')'
      : (UI.restoreBranch || 'Restore branch');
  }
}

function hideNoticeLater() {
  noticeTimer = null;
  if (pointerInPanel) hideWhenPointerLeaves = true;
  else byId('notice').hidden = true;
}

function showNotice(message) {
  const notice = byId('notice');
  if (noticeTimer && typeof clearTimeout === 'function') clearTimeout(noticeTimer);
  noticeTimer = null;
  hideWhenPointerLeaves = false;
  notice.hidden = message.level === 'clear';
  if (notice.hidden) return;
  if (message.level === 'ok' && !message.sticky && !message.action && typeof setTimeout === 'function') {
    noticeTimer = setTimeout(hideNoticeLater, NOTICE_HIDE_MS);
  }
  notice.className = 'status-bar status-' + message.level;
  const iconEl = byId('noticeIcon');
  if (iconEl) iconEl.innerHTML = STATUS_ICONS[message.level] || STATUS_ICONS.info;
  byId('noticeText').textContent = message.text;
  byId('noticeDetails').hidden = !message.details;
  byId('noticeDetails').textContent = message.details || '';
  const action = byId('noticeAction');
  action.hidden = !message.action;
  action.textContent = message.action ? (UI[message.action] || message.action) : '';
  action.dataset.command = message.action || '';
  action.dataset.payload = message.actionPayload ? JSON.stringify(message.actionPayload) : '';
  if (message.clear) {
    const targets = Array.isArray(message.clear) ? message.clear : [message.clear];
    for (const id of targets) {
      if (byId(id)) byId(id).value = '';
    }
  }
}

// Events

function onClick(event) {
  const commandButton = event.target.closest('[data-command]');
  if (commandButton) {
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    const cmd = commandButton.dataset.command;
    if (cmd === 'stashAndPull') {
      runAction(lastPullAction.command || 'syncBranch', Object.assign({}, lastPullAction.data || {}, { stashFirst: true }));
      return;
    }
    if (cmd === 'syncBranch') lastPullAction = { command: 'syncBranch', data: {} };
    if (cmd) {
      let payload;
      if (commandButton.dataset && commandButton.dataset.payload) {
        try { payload = JSON.parse(commandButton.dataset.payload); } catch {}
      }
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) runAction(cmd, payload);
      else runAction(cmd);
    }
    return;
  }
  const choose = event.target.closest('[data-choose]');
  if (choose) {
    chooseForAll(choose.dataset.choose);
    return;
  }
  if (event.target.closest('#repoToggle')) {
    setRepoOpen(!viewState.repoOpen);
    return;
  }
  const header = event.target.closest('.block-header');
  if (header) toggleBlock(header.dataset.block);
}

function commit() {
  runAction('commit', { message: byId('commitMessage').value, files: checkedFiles() });
}

function createBranch() {
  if (!byId('newBranchName').value.trim()) return;
  runAction('newBranch', { name: byId('newBranchName').value.trim(), baseBranch: byId('newBranchBase').value });
}

function createPr() {
  runAction('createPullRequest', {
    head: byId('prHead').value,
    base: byId('prBase').value,
    title: byId('prTitle').value.trim(),
    body: byId('prBody').value.trim(),
    draft: Boolean(byId('prDraft').checked),
  });
}

function wireControls() {
  document.addEventListener('click', onClick);
  const page = document.documentElement;
  if (page && page.addEventListener) {
    page.addEventListener('mousemove', () => { pointerInPanel = true; });
    page.addEventListener('mouseleave', () => {
      pointerInPanel = false;
      if (!hideWhenPointerLeaves) return;
      hideWhenPointerLeaves = false;
      byId('notice').hidden = true;
    });
  }
  const avatar = byId('accountAvatar');
  if (avatar && typeof avatar.addEventListener === 'function') {
    avatar.addEventListener('error', () => {
      avatar.hidden = true;
      const initials = byId('accountInitials');
      if (initials && initials.textContent) initials.hidden = false;
    });
  }
  const profile = byId('accountProfile');
  if (profile && typeof profile.addEventListener === 'function') {
    const openAccountProfile = () => {
      const login = profile.dataset && profile.dataset.login;
      if (login) vscode.postMessage({ command: 'openProfile', login });
    };
    profile.addEventListener('click', openAccountProfile);
    profile.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      openAccountProfile();
    });
  }
  const repoToggle = byId('repoToggle');
  repoToggle.addEventListener('keydown', event => {
    if (event.target !== repoToggle || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    setRepoOpen(!viewState.repoOpen);
  });
  setRepoOpen(viewState.repoOpen);
  byId('selectAll').addEventListener('change', event => selectAllFiles(event.target.checked));
  byId('commitMessage').addEventListener('input', () => {
    renderCommitSuggestion();
    renderControls();
    if (!byId('commitMessage').value.trim()) scheduleCommitSuggestion();
  });
  byId('commitMessage').addEventListener('keydown', handleCommitKeydown);
  const suggestText = byId('commitSuggestionText');
  if (suggestText) suggestText.addEventListener('click', () => acceptCommitSuggestion());
  const suggestRefresh = byId('commitSuggestionRefresh');
  if (suggestRefresh) suggestRefresh.addEventListener('click', () => scheduleCommitSuggestion(true));
  const savedConnect = byId('connectSavedButton');
  if (savedConnect) savedConnect.addEventListener('click', () => {
    const savedUrl = savedConnect.dataset.savedUrl;
    if (savedUrl) runAction('connectGitHub', { savedUrl });
  });
  byId('commitButton').addEventListener('click', commit);
  byId('pushButton').addEventListener('click', () => runAction('push'));
  byId('branchSelect').addEventListener('change', event => {
    if (state && event.target.value !== state.branch) runAction('switchBranch', { name: event.target.value });
  });
  byId('newBranchName').addEventListener('input', renderControls);
  byId('newBranchName').addEventListener('keydown', event => { if (event.key === 'Enter') createBranch(); });
  byId('newBranchButton').addEventListener('click', createBranch);
  byId('pullSource').addEventListener('change', () => updatePullSummary(state));
  byId('pullButton').addEventListener('click', () => {
    const picked = readSelectedPullSource(state);
    lastPullAction = { command: 'pullBranch', data: { sourceRemote: picked.remote, sourceBranch: picked.branch } };
    runAction('pullBranch', { sourceRemote: picked.remote, sourceBranch: picked.branch });
  });
  byId('resolveButton').addEventListener('click', () => runAction('resolveConflicts', { resolutions: conflictChoices() }));
  byId('prHead').addEventListener('change', renderControls);
  byId('prBase').addEventListener('change', renderControls);
  byId('prTitle').addEventListener('input', renderControls);
  byId('createPrButton').addEventListener('click', createPr);
  byId('deleteButton').addEventListener('click', () => runAction('deleteBranches', {
    branches: deleteSelection(),
    scope: byId('deleteScope')?.value || 'both',
  }));
}

let refreshInterval = null;
let hostVisible = true;

function isPanelVisible() {
  if (!hostVisible) return false;
  if (document.hidden === true) return false;
  if (document.visibilityState && document.visibilityState !== 'visible') return false;
  return true;
}

function stopRefreshTimer() {
  if (refreshInterval !== null && typeof clearInterval === 'function') {
    clearInterval(refreshInterval);
  }
  refreshInterval = null;
}

function syncRefreshTimer() {
  if (isPanelVisible()) {
    if (refreshInterval === null && typeof setInterval === 'function') {
      refreshInterval = setInterval(() => {
        if (!busy && isPanelVisible()) vscode.postMessage({ command: 'refresh', background: true });
      }, REFRESH_INTERVAL_MS);
    }
  } else {
    stopRefreshTimer();
  }
}

window.addEventListener('message', event => {
  const message = event.data;
  if (message && message.type === 'state') applyState(message.state);
  if (message && message.type === 'notice') showNotice(message);
  if (message && message.type === 'author') showAuthor(message.author);
  if (message && message.type === 'account') showAccount(message);
  if (message && message.type === 'commitSuggestion') handleCommitSuggestionResponse(message);
  if (message && message.type === 'prResult') showPrResult(message.pr);
  if (message && message.type === 'visibility') {
    hostVisible = message.visible !== false;
    syncRefreshTimer();
  }
});

document.addEventListener('visibilitychange', syncRefreshTimer);
wireControls();
vscode.postMessage({ command: 'ready' });
syncRefreshTimer();
