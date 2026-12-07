'use strict';

// Shared GitHub CLI auth-first and Git author identity helper used by the
// Windows CLI (bin/workstation-setup.js) and macOS setup (scripts/macos-setup.cjs).
// Always connects and verifies the user's own GitHub CLI keyring session (never
// temporary CI tokens or hardcoded repository owners) and binds HTTPS credentials
// and global Git user.name / user.email safely.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REQUIRED_SCOPES = Object.freeze(['repo', 'workflow', 'read:user', 'user:email']);

function cleanGitHubEnv(baseEnv = process.env, gitExe = null) {
  const env = { ...baseEnv };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_DEBUG;
  env.GH_NO_UPDATE_NOTIFIER = '1';
  env.GH_PROMPT_DISABLED = '1';
  if (gitExe) {
    const gitDir = path.dirname(gitExe);
    const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
    env[pathKey] = gitDir + path.delimiter + (env[pathKey] || '');
  }
  return env;
}

function findExecutableOnPath(names, env = process.env, exists = fs.existsSync, platform = process.platform) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const entries = String(env[pathKey] || '').split(platform === 'win32' ? ';' : ':').map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const paths = platform === 'win32' ? path.win32 : path;
  for (const dir of entries) {
    for (const name of names) {
      const candidate = paths.join(dir, name);
      try { if (exists(candidate)) return candidate; } catch {}
    }
  }
  return '';
}

function findGitHubCli(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const exists = options.existsSync || fs.existsSync;
  const paths = platform === 'win32' ? path.win32 : path;
  if (env.GH_PATH && exists(env.GH_PATH)) return env.GH_PATH;
  const onPath = findExecutableOnPath(platform === 'win32' ? ['gh.exe'] : ['gh'], env, exists, platform);
  if (onPath) return onPath;
  const candidates = platform === 'win32'
    ? [
      env.ProgramFiles && paths.join(env.ProgramFiles, 'GitHub CLI', 'gh.exe'),
      env['ProgramFiles(x86)'] && paths.join(env['ProgramFiles(x86)'], 'GitHub CLI', 'gh.exe'),
      env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe'),
    ]
    : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return '';
}

function findGitExecutable(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const exists = options.existsSync || fs.existsSync;
  const paths = platform === 'win32' ? path.win32 : path;
  const onPath = findExecutableOnPath(platform === 'win32' ? ['git.exe'] : ['git'], env, exists, platform);
  if (onPath) return onPath;
  if (options.gitBashPath) {
    let gitRoot = paths.dirname(paths.dirname(options.gitBashPath));
    if (paths.basename(gitRoot).toLowerCase() === 'usr') gitRoot = paths.dirname(gitRoot);
    for (const rel of ['cmd/git.exe', 'bin/git.exe']) {
      const candidate = paths.join(gitRoot, ...rel.split('/'));
      if (exists(candidate)) return candidate;
    }
  }
  const candidates = platform === 'win32'
    ? [
      env.ProgramFiles && paths.join(env.ProgramFiles, 'Git', 'cmd', 'git.exe'),
      env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
    ]
    : ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return '';
}

function parseGitHubIdentity(jsonText) {
  if (typeof jsonText !== 'string' || !jsonText.trim()) return null;
  try {
    const obj = JSON.parse(jsonText);
    const login = String(obj?.login || '');
    const id = String(obj?.id || '');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login) || !/^[1-9][0-9]*$/.test(id)) {
      return null;
    }
    const name = String(obj?.name || '').replace(/[<>\r\n]/g, ' ').trim() || login;
    return {
      login,
      id,
      name,
      email: `${id}+${login}@users.noreply.github.com`,
    };
  } catch {
    return null;
  }
}

function parseAuthScopes(statusOutput) {
  const match = /Token scopes:\s*(.+)/i.exec(String(statusOutput || ''));
  if (!match) return null;
  const scopes = new Set();
  for (const raw of match[1].split(',')) {
    const cleaned = raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
    if (cleaned) scopes.add(cleaned);
  }
  return scopes;
}

function missingRequiredScopes(scopes) {
  if (!scopes) return [];
  return REQUIRED_SCOPES.filter(scope => !scopes.has(scope));
}

function accountFilePath(envPaths) {
  return path.join(envPaths.workstationConfigDir, 'workstation-setup', 'github-account.json');
}

function readSavedGitHubAccount(envPaths) {
  const file = accountFilePath(envPaths);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

function saveGitHubAccount(envPaths, identity, options = {}) {
  if (!identity || !identity.login || !identity.id || !identity.email) return null;
  const file = accountFilePath(envPaths);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const managedGitAuthor = options.managedGitAuthor
    ? { login: String(identity.login), name: String(identity.name), email: String(identity.email) }
    : undefined;
  const current = readSavedGitHubAccount(envPaths);
  if (current && current.schema === 1 && current.source === 'gh-oauth'
    && current.login === identity.login && current.id === identity.id && current.email === identity.email
    && ((!managedGitAuthor && !current.managedGitAuthor)
      || (managedGitAuthor && current.managedGitAuthor
        && current.managedGitAuthor.login === managedGitAuthor.login
        && current.managedGitAuthor.name === managedGitAuthor.name
        && current.managedGitAuthor.email === managedGitAuthor.email))) {
    return file;
  }
  const payload = {
    schema: 1,
    login: String(identity.login),
    id: String(identity.id),
    email: String(identity.email),
    source: 'gh-oauth',
    connectedAt: new Date().toISOString(),
    ...(managedGitAuthor ? { managedGitAuthor } : {}),
  };
  const temporary = path.join(dir, `.github-account-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return file;
}

function isManagedAuthorValue(currentName, currentEmail, identity, previousAccount) {
  const knownLogins = new Set([identity.login, previousAccount?.login, previousAccount?.managedGitAuthor?.login].filter(Boolean).map(v => v.toLowerCase()));
  const knownNames = new Set([identity.name, previousAccount?.managedGitAuthor?.name].filter(Boolean));
  const knownEmails = new Set([identity.email, previousAccount?.email, previousAccount?.managedGitAuthor?.email].filter(Boolean).map(v => v.toLowerCase()));
  const noreplyMatch = /^\d+\+([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i.exec(currentEmail || '');
  const emailIsNoreply = Boolean(noreplyMatch);
  const noreplyLogin = noreplyMatch ? noreplyMatch[1].toLowerCase() : '';
  const emailMatchesPrevious = Boolean(previousAccount?.email && currentEmail && currentEmail.toLowerCase() === String(previousAccount.email).toLowerCase());
  const nameOwned = !currentName || knownNames.has(currentName) || knownLogins.has(currentName.toLowerCase())
    || (emailIsNoreply && currentName.toLowerCase() === noreplyLogin)
    || emailMatchesPrevious;
  const emailOwned = !currentEmail || knownEmails.has(currentEmail.toLowerCase()) || emailIsNoreply;
  return { nameOwned, emailOwned };
}

function configureGitDefaultAuthor(identity, options = {}) {
  const { gitExe, run = spawnSync, envPaths = null, env = process.env, log = console.log } = options;
  if (!gitExe) return { configured: false, reason: 'git unavailable' };
  const gitOpts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000, env };
  const nameRes = run(gitExe, ['config', '--global', '--get', 'user.name'], gitOpts);
  const emailRes = run(gitExe, ['config', '--global', '--get', 'user.email'], gitOpts);
  if (nameRes.error || ![0, 1].includes(nameRes.status) || emailRes.error || ![0, 1].includes(emailRes.status)) {
    throw new Error('Git could not read the global author settings.');
  }
  const currentName = String(nameRes.stdout || '').trim();
  const currentEmail = String(emailRes.stdout || '').trim();
  const previousAccount = options.previousAccount !== undefined
    ? options.previousAccount
    : (envPaths ? readSavedGitHubAccount(envPaths) : null);

  const { nameOwned, emailOwned } = isManagedAuthorValue(currentName, currentEmail, identity, previousAccount);

  // If both name and email are explicitly set to an unrelated custom author, preserve them.
  if (currentName && currentEmail && (!nameOwned || !emailOwned)) {
    log('  Existing global Git author kept. Git Branch Panel uses the verified GitHub CLI account.');
    return { configured: false, preservedCustom: true, managedGitAuthor: false };
  }

  let updatedEmail = false;
  let updatedName = false;
  if (!currentEmail || (emailOwned && currentEmail.toLowerCase() !== identity.email.toLowerCase())) {
    const saved = run(gitExe, ['config', '--global', '--', 'user.email', identity.email], gitOpts);
    if (saved.error || saved.status !== 0) throw new Error('Git could not save the GitHub author email.');
    updatedEmail = true;
  }
  if (!currentName || (nameOwned && currentName !== identity.name)) {
    const saved = run(gitExe, ['config', '--global', '--', 'user.name', identity.name], gitOpts);
    if (saved.error || saved.status !== 0) {
      if (updatedEmail) {
        if (currentEmail) {
          run(gitExe, ['config', '--global', '--', 'user.email', currentEmail], gitOpts);
        } else {
          run(gitExe, ['config', '--global', '--unset', 'user.email'], gitOpts);
        }
      }
      throw new Error('Git could not save the GitHub author name.');
    }
    updatedName = true;
  }
  const effectiveName = !currentName || nameOwned ? identity.name : currentName;
  const effectiveEmail = !currentEmail || emailOwned ? identity.email : currentEmail;
  const managedGitAuthor = Boolean(nameOwned && emailOwned);
  log(`  Terminal Git author: ${effectiveName} (@${identity.login}).`);
  return {
    configured: true,
    updatedName,
    updatedEmail,
    managedGitAuthor,
    name: effectiveName,
    email: effectiveEmail,
  };
}

function isInteractiveTty() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function readTerminalLineSync(promptText = '') {
  if (!isInteractiveTty()) return '';
  if (promptText) process.stdout.write(String(promptText));
  const chunks = [];
  const byte = Buffer.alloc(1);
  for (;;) {
    try {
      const bytesRead = fs.readSync(0, byte, 0, 1, null);
      if (bytesRead === 0) break;
      const ch = byte[0];
      if (ch === 0x0a) break;
      if (chunks.length < 256) chunks.push(ch);
    } catch (err) {
      if (err && err.code === 'EAGAIN') {
        Atomics.wait(SLEEP_BUFFER, 0, 0, 20);
        continue;
      }
      if (err && err.code === 'EINTR') continue;
      break;
    }
  }
  let line = Buffer.from(chunks).toString('utf8');
  if (line.endsWith('\r')) line = line.slice(0, -1);
  return line;
}

function selectGitHubAccountAction(identity, options = {}) {
  const { log = console.log } = options;
  const prompter = options.promptChoice || (isInteractiveTty() ? readTerminalLineSync : null);
  if (!prompter) return 'keep';
  log(`  Saved GitHub account found: ${identity.name} (@${identity.login})`);
  log(`    [Enter] Connect this account (${identity.name} / @${identity.login})`);
  log('    [2]     Connect a new GitHub account');
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = prompter('  Use this GitHub account? [Enter = Yes, 2 = Connect new]: ');
    if (raw === null || raw === undefined) return 'keep';
    const choice = String(raw).trim().toLowerCase();
    if (!choice || choice === '1' || choice === 'y' || choice === 'yes') return 'keep';
    if (choice === '2' || choice === 'n' || choice === 'no' || choice === 'new') return 'new';
    log('  Please press Enter (keep current) or type 2 (connect a new account).');
  }
  return 'keep';
}

function connectGitHubFirst(envPaths, options = {}) {
  const {
    dryRun = false,
    skip = false,
    interactive = isInteractiveTty(),
    promptChoice = null,
    run = spawnSync,
    env = process.env,
    platform = process.platform,
    existsSync = fs.existsSync,
    log = console.log,
  } = options;
  if (skip || dryRun) return { skipped: true, reason: skip ? 'skipped' : 'dry-run' };
  const gh = options.ghExe || findGitHubCli({ platform, env, existsSync });
  if (!gh) return { skipped: true, reason: 'gh CLI not found' };
  const gitExe = options.gitExe || findGitExecutable({ platform, env, existsSync, gitBashPath: envPaths?.gitBashPath });
  const ghEnv = cleanGitHubEnv(env, gitExe);
  const queryOpts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 20000, env: ghEnv };

  const queryUser = () => {
    const res = run(gh, ['api', '--hostname', 'github.com', 'user'], queryOpts);
    if (res.error || res.status !== 0) return null;
    return parseGitHubIdentity(res.stdout);
  };

  let identity = queryUser();
  let needLogin = false;
  if (!identity) {
    const status = run(gh, ['auth', 'status', '--active', '--hostname', 'github.com'], queryOpts);
    if (!status.error && status.status === 0) {
      throw new Error('A saved GitHub account exists, but GitHub could not verify it. Check your connection and retry.');
    }
    if (!interactive) {
      return { skipped: true, reason: 'no saved GitHub session in non-interactive mode' };
    }
    log('  GitHub sign-in: follow the one-time browser authorization to connect your GitHub account first.');
    needLogin = true;
  } else if (interactive) {
    const action = selectGitHubAccountAction(identity, { promptChoice, log });
    if (action === 'new') {
      log('  GitHub sign-in: authorize your new GitHub account in the browser (switch accounts in the browser if already signed in).');
      needLogin = true;
    }
  }

  if (needLogin) {
    const loginEnv = { ...ghEnv };
    delete loginEnv.GH_PROMPT_DISABLED;
    const loginRes = run(gh, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--clipboard', '--scopes', REQUIRED_SCOPES.join(',')], {
      stdio: 'inherit',
      windowsHide: false,
      env: loginEnv,
    });
    if (loginRes.error || loginRes.status !== 0) {
      throw new Error('GitHub sign-in was not completed.');
    }
    identity = queryUser();
    if (!identity) {
      throw new Error('GitHub sign-in completed, but GitHub did not return a valid account.');
    }
  } else if (interactive) {
    const status = run(gh, ['auth', 'status', '--active', '--hostname', 'github.com'], queryOpts);
    const scopes = parseAuthScopes(`${status.stdout || ''}\n${status.stderr || ''}`);
    const missing = missingRequiredScopes(scopes);
    if (missing.length) {
      log(`  GitHub token is missing scopes (${missing.join(', ')}); refreshing authorization in browser...`);
      const refreshEnv = { ...ghEnv };
      delete refreshEnv.GH_PROMPT_DISABLED;
      const refreshRes = run(gh, ['auth', 'refresh', '--hostname', 'github.com', '--scopes', REQUIRED_SCOPES.join(',')], {
        stdio: 'inherit',
        windowsHide: false,
        env: refreshEnv,
      });
      if (refreshRes.error || refreshRes.status !== 0) {
        throw new Error('GitHub scope refresh was not completed.');
      }
    }
  }

  const setupGit = run(gh, ['auth', 'setup-git', '--hostname', 'github.com'], queryOpts);
  if (setupGit.error || setupGit.status !== 0) {
    throw new Error('GitHub CLI could not configure the HTTPS credential helper.');
  }

  const author = configureGitDefaultAuthor(identity, { gitExe, run, envPaths, env, log });
  if (envPaths?.workstationConfigDir) {
    saveGitHubAccount(envPaths, identity, { managedGitAuthor: author.managedGitAuthor });
  }
  log(`  GitHub connected: ${identity.name} (@${identity.login}).`);
  return { connected: true, identity, author };
}

module.exports = {
  REQUIRED_SCOPES,
  cleanGitHubEnv,
  findGitHubCli,
  findGitExecutable,
  parseGitHubIdentity,
  parseAuthScopes,
  missingRequiredScopes,
  readSavedGitHubAccount,
  saveGitHubAccount,
  configureGitDefaultAuthor,
  readTerminalLineSync,
  selectGitHubAccountAction,
  connectGitHubFirst,
};
