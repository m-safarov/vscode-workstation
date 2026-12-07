'use strict';

const fs = require('fs');
const path = require('path');
const { runGit } = require('./git-runner');
const { tr } = require('./text');

const SECRET_PATTERNS = [
  /^\.env$/i, /^\.env\..+$/i,
  /\.pem$/i, /\.key$/i,
  /^id_rsa$/i, /^id_ed25519$/i,
  /credentials\.json$/i,
  /service-account.*\.json$/i,
];
const SECRET_ALLOWED = [/^\.env\.example$/i];

function checkSecretFiles(files) {
  return files.filter(file => {
    const name = path.basename(file);
    return !SECRET_ALLOWED.some(pattern => pattern.test(name)) && SECRET_PATTERNS.some(pattern => pattern.test(name));
  });
}

// `git status --porcelain -z`: "XY path\0", renames add "\0original path".
function parsePorcelainZ(output) {
  if (!output) return [];
  const entries = output.split('\0').filter(Boolean);
  const files = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length <= 3) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    const originalFile = /[RC]/.test(status) ? entries[++index] : null;
    const paths = originalFile ? [file, originalFile] : [file];
    files.push({ file, ...(originalFile ? { originalFile } : {}), status, secret: checkSecretFiles(paths).length > 0 });
  }
  return files;
}

function normalizeV2Status(xy) {
  return String(xy || '  ').slice(0, 2).replace(/\./g, ' ');
}

// Parses `git status --porcelain=v2 --branch -z --untracked-files=all` in one pass,
// extracting branch, upstream, ahead/behind, changed files and unmerged conflicts.
// Falls back cleanly when a test fixture supplies porcelain v1 output.
function parsePorcelainV2Z(output) {
  if (!output) return { isV2: false, changedFiles: [], conflicts: [] };
  const entries = output.split('\0');
  const firstNonEmpty = entries.find(Boolean) || '';
  const looksV2 = firstNonEmpty.startsWith('# branch.') || /^(?:[12u?] )/.test(firstNonEmpty) && firstNonEmpty.includes('\0') === false
    && (entries.some(e => e.startsWith('# branch.')) || /^(?:1 [MADRCU.]{2} |2 [MADRCU.]{2} |u [ADU]{2} )/.test(firstNonEmpty));
  if (!looksV2) {
    return { isV2: false, changedFiles: parsePorcelainZ(output), conflicts: [] };
  }
  const result = {
    isV2: true,
    oid: '',
    branch: null,
    detached: false,
    hasCommits: true,
    upstream: '',
    upstreamRemote: '',
    upstreamBranch: '',
    ahead: null,
    behind: null,
    changedFiles: [],
    conflicts: [],
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.startsWith('# branch.oid ')) {
      result.oid = entry.slice('# branch.oid '.length).trim();
      if (result.oid === '(initial)') result.hasCommits = false;
      continue;
    }
    if (entry.startsWith('# branch.head ')) {
      const head = entry.slice('# branch.head '.length).trim();
      if (head === '(detached)') {
        result.branch = '';
        result.detached = true;
      } else {
        result.branch = head;
      }
      continue;
    }
    if (entry.startsWith('# branch.upstream ')) {
      const up = entry.slice('# branch.upstream '.length).trim();
      const slash = up.indexOf('/');
      if (slash > 0) {
        result.upstream = up;
        result.upstreamRemote = up.slice(0, slash);
        result.upstreamBranch = up.slice(slash + 1);
      }
      continue;
    }
    if (entry.startsWith('# branch.ab ')) {
      const m = entry.match(/^# branch\.ab \+(\d+) -(\d+)/);
      if (m) {
        result.ahead = Number(m[1]) || 0;
        result.behind = Number(m[2]) || 0;
      }
      continue;
    }
    if (entry.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI <path>
      const parts = entry.split(' ');
      if (parts.length >= 9) {
        const status = normalizeV2Status(parts[1]);
        const file = parts.slice(8).join(' ');
        result.changedFiles.push({ file, status, secret: checkSecretFiles([file]).length > 0 });
      }
      continue;
    }
    if (entry.startsWith('2 ')) {
      // 2 XY sub mH mI mW hH hI Xscore <path>\0<origPath>
      const parts = entry.split(' ');
      if (parts.length >= 10) {
        const status = normalizeV2Status(parts[1]);
        const file = parts.slice(9).join(' ');
        const originalFile = entries[++i] || null;
        const paths = originalFile ? [file, originalFile] : [file];
        result.changedFiles.push({ file, ...(originalFile ? { originalFile } : {}), status, secret: checkSecretFiles(paths).length > 0 });
      }
      continue;
    }
    if (entry.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 <path>
      const parts = entry.split(' ');
      if (parts.length >= 11) {
        const status = normalizeV2Status(parts[1]);
        const file = parts.slice(10).join(' ');
        result.changedFiles.push({ file, status, secret: checkSecretFiles([file]).length > 0 });
        result.conflicts.push(file);
      }
      continue;
    }
    if (entry.startsWith('? ')) {
      const file = entry.slice(2);
      result.changedFiles.push({ file, status: '??', secret: checkSecretFiles([file]).length > 0 });
    }
  }
  return result;
}

function realPathSafe(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

async function realPathSafeAsync(target) {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function pathExistsAsync(target) {
  return fs.promises.access(target).then(() => true, () => false);
}

// Fast zero-spawn filesystem discovery for standard repositories and worktrees.
function findGitRootFast(cwd) {
  if (!cwd) return null;
  let dir = realPathSafe(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const candidate = path.join(dir, '.git');
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isDirectory()) {
        if (fs.existsSync(path.join(candidate, 'HEAD'))) {
          const gitDir = realPathSafe(candidate);
          return { root: dir, gitDir, commonDir: gitDir };
        }
        return null;
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(candidate, 'utf8').trim();
        const m = content.match(/^gitdir:\s*(.+)$/i);
        if (m) {
          const gitDir = realPathSafe(path.resolve(dir, m[1].trim()));
          let commonDir = gitDir;
          const commondirFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commondirFile)) {
            const relCommon = fs.readFileSync(commondirFile, 'utf8').trim();
            if (relCommon) commonDir = realPathSafe(path.resolve(gitDir, relCommon));
          }
          if (fs.existsSync(path.join(gitDir, 'HEAD'))) return { root: dir, gitDir, commonDir };
        }
        return null;
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function findGitRootFastAsync(cwd) {
  if (!cwd) return null;
  let dir = await realPathSafeAsync(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const candidate = path.join(dir, '.git');
    try {
      const stat = await fs.promises.lstat(candidate);
      if (stat.isDirectory()) {
        if (await pathExistsAsync(path.join(candidate, 'HEAD'))) {
          const gitDir = await realPathSafeAsync(candidate);
          return { root: dir, gitDir, commonDir: gitDir };
        }
        return null;
      }
      if (stat.isFile()) {
        const content = (await fs.promises.readFile(candidate, 'utf8')).trim();
        const m = content.match(/^gitdir:\s*(.+)$/i);
        if (m) {
          const gitDir = await realPathSafeAsync(path.resolve(dir, m[1].trim()));
          let commonDir = gitDir;
          const commondirFile = path.join(gitDir, 'commondir');
          try {
            const relCommon = (await fs.promises.readFile(commondirFile, 'utf8')).trim();
            if (relCommon) commonDir = await realPathSafeAsync(path.resolve(gitDir, relCommon));
          } catch {}
          if (await pathExistsAsync(path.join(gitDir, 'HEAD'))) return { root: dir, gitDir, commonDir };
        }
        return null;
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function parseGitConfigRemotesText(text) {
  if (/^\s*\[include(?:If)?[\s\]]/im.test(text)) return null;
  const remotes = [];
  const urls = new Map();
  let currentRemote = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const m = line.match(/^\[remote\s+"([^"]+)"\]$/i);
      currentRemote = m ? m[1] : null;
      if (currentRemote && !remotes.includes(currentRemote)) remotes.push(currentRemote);
      continue;
    }
    if (currentRemote) {
      const eq = line.indexOf('=');
      if (eq > 0 && line.slice(0, eq).trim().toLowerCase() === 'url') {
        let val = line.slice(eq + 1).trim();
        if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
          val = val.slice(1, -1).replace(/\\(["\\])/g, '$1');
        } else {
          val = val.replace(/\s+[#;].*$/, '').trim();
        }
        if (val) urls.set(currentRemote, val);
      }
    }
  }
  return { remotes, originUrl: urls.get('origin') || null };
}

// Reads remote names and origin URL directly from .git/config in <0.2ms (0 git spawns).
// Falls back to real `git config` when `[include]` / `[includeIf]` directives exist.
function readGitConfigRemotesFast(gitDir, commonDir = gitDir) {
  try {
    const configPath = path.join(commonDir || gitDir, 'config');
    if (!fs.existsSync(configPath)) return null;
    return parseGitConfigRemotesText(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

async function readGitConfigRemotesFastAsync(gitDir, commonDir = gitDir) {
  try {
    const configPath = path.join(commonDir || gitDir, 'config');
    return parseGitConfigRemotesText(await fs.promises.readFile(configPath, 'utf8'));
  } catch {
    return null;
  }
}

function buildRepoMeta(cwd, located, parsed) {
  const gh = parseGitHubRemote(parsed.originUrl);
  return {
    cwd,
    root: located.root,
    gitDir: located.gitDir,
    isRepo: true,
    remote: parsed.originUrl,
    remotes: parsed.remotes,
    isGitHub: gh !== null,
    repoName: gh ? `${gh.owner}/${gh.repository}` : path.basename(located.root),
  };
}

// Fast startup helper for syncWorkspaceIdentity: resolves root + origin without spawning git.exe.
function readRepoMetaFast(cwd) {
  const located = findGitRootFast(cwd);
  if (!located) return null;
  const parsed = readGitConfigRemotesFast(located.gitDir, located.commonDir);
  if (!parsed) return null;
  return buildRepoMeta(cwd, located, parsed);
}

async function readRepoMetaFastAsync(cwd) {
  const located = await findGitRootFastAsync(cwd);
  if (!located) return null;
  const parsed = await readGitConfigRemotesFastAsync(located.gitDir, located.commonDir);
  if (!parsed) return null;
  return buildRepoMeta(cwd, located, parsed);
}

function parseGitHubRemote(remote) {
  if (typeof remote !== 'string') return null;
  const match = remote.trim().match(/^(?:https:\/\/(?:[^@/\s]+@)?github\.com(?::443)?\/|git@github\.com:|ssh:\/\/git@(?:github\.com(?::22)?|ssh\.github\.com:443)\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return match ? { owner: match[1], repository: match[2] } : null;
}

// Only a project connected to GitHub gets the GitHub identity. A project
// without origin or on another server keeps its own git config untouched.
function usesGitHubIdentity(remote) {
  return parseGitHubRemote(remote) !== null;
}

async function readOriginUrl(cwd) {
  // The configured URL, not `remote get-url`, which expands url.insteadOf.
  return runGit(['config', '--get', 'remote.origin.url'], cwd).catch(() => null);
}

async function readRemotes(cwd) {
  const output = await runGit(['remote'], cwd).catch(() => '');
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

async function readUpstream(cwd) {
  const raw = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd).catch(() => '');
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes('/')) return { upstream: '', upstreamRemote: '', upstreamBranch: '' };
  const slash = trimmed.indexOf('/');
  return {
    upstream: trimmed,
    upstreamRemote: trimmed.slice(0, slash),
    upstreamBranch: trimmed.slice(slash + 1),
  };
}

async function listWorktrees(cwd) {
  const output = await runGit(['worktree', 'list', '--porcelain', '-z'], cwd, { raw: true });
  const byBranch = new Map();
  let currentPath = '';
  for (const line of output.split('\0')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length);
    } else if (line.startsWith('branch refs/heads/') && currentPath) {
      byBranch.set(line.slice('branch refs/heads/'.length).trim(), currentPath);
    } else if (line === 'detached' && currentPath) {
      // A rebase or bisect detaches HEAD while still reserving its original branch.
      const gitDir = await runGit(['rev-parse', '--absolute-git-dir'], currentPath);
      for (const name of ['rebase-merge/head-name', 'rebase-apply/head-name', 'BISECT_START', 'rebase-merge/update-refs']) {
        let contents;
        try { contents = await fs.promises.readFile(path.join(gitDir, name), 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        for (const ref of contents.trim().split(/\r?\n/)) {
          if (ref.startsWith('refs/heads/')) byBranch.set(ref.slice('refs/heads/'.length), currentPath);
          else if (name === 'BISECT_START' && ref) byBranch.set(ref, currentPath);
        }
      }
    } else if (!line) {
      currentPath = '';
    }
  }
  return byBranch;
}

async function readRefs(cwd) {
  const output = await runGit(
    ['for-each-ref', '--format=%(refname)%09%(symref:short)%09%(objectname)', 'refs/heads', 'refs/remotes', 'refs/workstation-backup'],
    cwd,
  ).catch(() => '');
  const local = new Set();
  const remote = new Set();
  const remoteByHost = new Map();
  const backupRefs = [];
  let originHead = '';
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    const ref = cols[0] || '';
    const symref = cols[1] || '';
    const sha = (cols[2] || '').trim();
    if (ref.startsWith('refs/heads/')) {
      local.add(ref.slice('refs/heads/'.length));
    } else if (ref === 'refs/remotes/origin/HEAD') {
      originHead = symref.replace(/^origin\//, '');
    } else if (ref.startsWith('refs/remotes/')) {
      const rest = ref.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) continue;
      const remoteName = rest.slice(0, slash);
      const branchName = rest.slice(slash + 1);
      if (branchName === 'HEAD') continue;
      if (!remoteByHost.has(remoteName)) remoteByHost.set(remoteName, new Set());
      remoteByHost.get(remoteName).add(branchName);
      if (remoteName === 'origin') remote.add(branchName);
    } else if (ref.startsWith('refs/workstation-backup/')) {
      if (backupRefs.length < 20) {
        backupRefs.push({ ref, name: ref.slice('refs/workstation-backup/'.length), sha });
      }
    }
  }
  return { local, remote, remoteByHost, originHead, backupRefs };
}

async function readCurrentBranchFast(gitDir) {
  try {
    const head = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length);
    if (/^[0-9a-f]{40,64}$/i.test(head)) return '';
  } catch {}
  return null;
}

function pickDefaultBranch(refs, currentBranch) {
  if (refs.originHead) return refs.originHead;
  for (const name of ['main', 'master']) {
    if (refs.remote.has(name) || refs.local.has(name)) return name;
  }
  return [...refs.local][0] || currentBranch || 'main';
}

function describeBranches(refs, defaultBranch, currentBranch) {
  const names = [...new Set([...refs.local, ...refs.remote])].sort((a, b) => {
    if (a === defaultBranch) return -1;
    if (b === defaultBranch) return 1;
    return a.localeCompare(b);
  });
  return names.map(name => ({
    name,
    isLocal: refs.local.has(name),
    isRemote: refs.remote.has(name),
    isCurrent: name === currentBranch,
    isDefault: name === defaultBranch || name === 'main' || name === 'master',
  }));
}

async function listBranches(cwd, currentBranch) {
  const refs = await readRefs(cwd);
  const defaultBranch = pickDefaultBranch(refs, currentBranch);
  return { refs, defaultBranch, branches: describeBranches(refs, defaultBranch, currentBranch) };
}

async function getConflictFiles(cwd) {
  const output = await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], cwd, { raw: true });
  return output.split('\0').filter(Boolean);
}

async function readOperation(gitDir) {
  const [mergeInProgress, rebaseMerge, rebaseApply] = await Promise.all([
    pathExistsAsync(path.join(gitDir, 'MERGE_HEAD')),
    pathExistsAsync(path.join(gitDir, 'rebase-merge')),
    pathExistsAsync(path.join(gitDir, 'rebase-apply')),
  ]);
  return {
    mergeInProgress,
    rebaseInProgress: rebaseMerge || rebaseApply,
  };
}

async function countNumber(args, cwd) {
  const value = Number(await runGit(args, cwd).catch(() => '0'));
  return Number.isSafeInteger(value) ? value : 0;
}

// ahead: commits on this computer not on the tracking remote yet;
// behind: incoming commits on the tracking remote (upstream or origin/<branch>).
async function countAheadBehind(cwd, branch, refs, remote, upstreamInfo) {
  if (!refs.local.has(branch) || !remote) return { ahead: 0, behind: 0 };
  const trackRemote = upstreamInfo?.upstreamRemote || 'origin';
  const trackBranch = upstreamInfo?.upstreamBranch || branch;
  const hostSet = refs.remoteByHost?.get(trackRemote) || (trackRemote === 'origin' ? refs.remote : null);
  if (!hostSet || !hostSet.has(trackBranch)) {
    return { ahead: await countNumber(['rev-list', '--count', 'HEAD', '--not', `--remotes=${trackRemote}`], cwd), behind: 0 };
  }
  const output = await runGit(['rev-list', '--left-right', '--count', `HEAD...refs/remotes/${trackRemote}/${trackBranch}`], cwd).catch(() => '0 0');
  const [ahead, behind] = output.split(/\s+/).map(Number);
  return { ahead: ahead || 0, behind: behind || 0 };
}

async function computeDiffStamp(root, changedFiles) {
  if (!root || !Array.isArray(changedFiles) || !changedFiles.length) return '';
  const items = changedFiles.slice(0, 20).filter(item => item?.file && !item.secret);
  const parts = await Promise.all(items.map(async item => {
    try {
      const stat = await fs.promises.lstat(path.join(root, item.file));
      return `${item.file}:${item.status}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      return `${item.file}:${item.status}:0`;
    }
  }));
  return parts.join('|');
}

function emptyState(cwd) {
  return {
    cwd, root: null, gitDir: null, repoName: '', isRepo: false, branch: null, detached: false, headShort: '',
    remote: null, remotes: [], upstream: '', upstreamRemote: '', upstreamBranch: '', isGitHub: false,
    defaultBranch: 'main', branches: [], remoteBranches: [], backupRefs: [], changedFiles: [], diffStamp: '', conflicts: [],
    mergeInProgress: false, rebaseInProgress: false,
    hasCommits: false, remoteBranchExists: false, ahead: 0, behind: 0, canUndoCommit: false, error: null,
  };
}

async function collectState(cwd) {
  const state = emptyState(cwd);
  if (!cwd) {
    state.error = tr('Открой папку проекта.', 'Open a project folder.');
    return state;
  }
  const fastRepo = await findGitRootFastAsync(cwd);
  const fastConfig = fastRepo ? await readGitConfigRemotesFastAsync(fastRepo.gitDir, fastRepo.commonDir) : null;
  // On real repositories: 2 git.exe calls total (status --porcelain=v2 + for-each-ref),
  // reading .git/config directly from disk instead of 7 separate subprocess spawns.
  const [location, remote, remotes, refs, statusRaw] = await Promise.all([
    fastRepo ? Promise.resolve(`${fastRepo.root}\n${fastRepo.gitDir}`) : runGit(['rev-parse', '--show-toplevel', '--absolute-git-dir'], cwd).catch(() => null),
    fastConfig ? Promise.resolve(fastConfig.originUrl) : readOriginUrl(cwd),
    fastConfig ? Promise.resolve(fastConfig.remotes) : readRemotes(cwd),
    readRefs(cwd),
    runGit(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], cwd, { raw: true }).catch(() => null),
  ]);
  if (!location) {
    state.error = tr('Эта папка не подключена к Git.', 'This folder is not a Git repository.');
    return state;
  }
  [state.root, state.gitDir] = location.split(/\r?\n/);
  state.isRepo = true;
  const gh = parseGitHubRemote(remote);
  state.repoName = gh ? `${gh.owner}/${gh.repository}` : path.basename(state.root || cwd);
  state.remote = remote;
  state.remotes = remotes.length ? remotes : (remote ? ['origin'] : []);
  state.isGitHub = gh !== null;
  Object.assign(state, await readOperation(state.gitDir));
  if (statusRaw === null) {
    state.stale = true;
    state.error = tr('Не удалось прочитать git status. Обнови панель.', 'Could not read git status. Refresh the panel.');
    return state;
  }

  const parsedStatus = parsePorcelainV2Z(statusRaw);
  const changedFiles = parsedStatus.changedFiles;
  if (parsedStatus.isV2 && parsedStatus.branch !== null) {
    state.branch = parsedStatus.branch;
  } else {
    const fastBranch = await readCurrentBranchFast(state.gitDir);
    state.branch = fastBranch !== null ? fastBranch : await runGit(['branch', '--show-current'], cwd).catch(() => '');
  }
  if (!state.branch) {
    state.detached = !state.rebaseInProgress;
    state.headShort = parsedStatus.isV2 && /^[0-9a-f]{7,}$/i.test(parsedStatus.oid)
      ? parsedStatus.oid.slice(0, 7)
      : await runGit(['rev-parse', '--short', 'HEAD'], cwd).catch(() => '');
    state.error = state.rebaseInProgress
      ? tr('Идёт rebase.', 'A rebase is in progress.')
      : tr(`Сейчас не выбрана ни одна ветка (detached HEAD${state.headShort ? ' @ ' + state.headShort : ''}).`,
        `No branch is checked out (detached HEAD${state.headShort ? ' @ ' + state.headShort : ''}).`);
    return state;
  }
  const defaultBranch = pickDefaultBranch(refs, state.branch);
  const branches = describeBranches(refs, defaultBranch, state.branch);
  const remoteBranches = [];
  for (const [remoteName, set] of refs.remoteByHost.entries()) {
    for (const branchName of [...set].sort()) {
      remoteBranches.push({ remote: remoteName, branch: branchName, ref: `${remoteName}/${branchName}` });
    }
  }
  state.defaultBranch = defaultBranch;
  state.branches = branches;
  state.remoteBranches = remoteBranches;
  state.backupRefs = refs.backupRefs || [];
  state.hasCommits = refs.local.has(state.branch);
  if (parsedStatus.isV2 && /^[0-9a-f]{7,}$/i.test(parsedStatus.oid)) state.headShort = parsedStatus.oid.slice(0, 7);
  state.changedFiles = changedFiles;

  const upstreamInfo = parsedStatus.isV2
    ? { upstream: parsedStatus.upstream, upstreamRemote: parsedStatus.upstreamRemote, upstreamBranch: parsedStatus.upstreamBranch }
    : (state.hasCommits ? await readUpstream(cwd) : { upstream: '', upstreamRemote: '', upstreamBranch: '' });
  state.upstream = upstreamInfo.upstream;
  state.upstreamRemote = upstreamInfo.upstreamRemote;
  state.upstreamBranch = upstreamInfo.upstreamBranch;
  const trackRemote = upstreamInfo.upstreamRemote || 'origin';
  const trackBranch = upstreamInfo.upstreamBranch || state.branch;
  state.remoteBranchExists = Boolean(refs.remoteByHost.get(trackRemote)?.has(trackBranch) || (trackRemote === 'origin' && refs.remote.has(state.branch)));

  const conflictsPromise = parsedStatus.isV2
    ? Promise.resolve(parsedStatus.conflicts)
    : (state.mergeInProgress ? getConflictFiles(cwd).catch(() => []) : Promise.resolve([]));
  const aheadBehindPromise = (parsedStatus.isV2 && parsedStatus.ahead !== null && parsedStatus.behind !== null)
    ? Promise.resolve({ ahead: parsedStatus.ahead, behind: parsedStatus.behind })
    : countAheadBehind(cwd, state.branch, refs, remote, upstreamInfo);
  const checkLocalParent = !state.remote && state.hasCommits && !state.detached && !state.mergeInProgress && !state.rebaseInProgress;
  const hasParentPromise = checkLocalParent
    ? runGit(['rev-parse', '--verify', '--quiet', 'HEAD~1'], cwd).then(() => true, () => false)
    : Promise.resolve(false);

  const [diffStamp, conflicts, aheadBehind, hasParent] = await Promise.all([
    computeDiffStamp(state.root, changedFiles),
    conflictsPromise,
    aheadBehindPromise,
    hasParentPromise,
  ]);
  state.diffStamp = diffStamp;
  state.conflicts = conflicts;
  Object.assign(state, aheadBehind);
  state.canUndoCommit = Boolean(
    state.hasCommits && !state.detached && !state.mergeInProgress && !state.rebaseInProgress &&
    (state.remote ? state.ahead > 0 : hasParent)
  );
  return state;
}

module.exports = {
  checkSecretFiles,
  parsePorcelainZ,
  parsePorcelainV2Z,
  parseGitHubRemote,
  usesGitHubIdentity,
  findGitRootFast,
  findGitRootFastAsync,
  readGitConfigRemotesFast,
  readGitConfigRemotesFastAsync,
  readRepoMetaFast,
  readRepoMetaFastAsync,
  readOriginUrl,
  readRemotes,
  readUpstream,
  listWorktrees,
  listBranches,
  getConflictFiles,
  collectState,
};
