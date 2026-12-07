'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { requestGitHub } = require('./github-api');
const { PanelError } = require('./git-errors');
const { runGit } = require('./git-runner');
const { parseGitHubRemote } = require('./git-state');
const { commandLine } = require('./shell');
const { tr } = require('./text');

const HOST = 'github.com';
const SESSION_CACHE_MS = 60000;
const ERROR_CACHE_MS = 5000;

let cachedGh = null;

function ghEnvKey() {
  if (process.platform !== 'win32') return process.platform;
  return [
    process.platform,
    process.env.ProgramFiles || '',
    process.env['ProgramFiles(x86)'] || '',
    process.env.LOCALAPPDATA || '',
    process.env.Path || process.env.PATH || '',
  ].join('\0');
}

function invalidateGhExecutableCache() {
  cachedGh = null;
}

function findGhExecutable() {
  const key = ghEnvKey();
  if (cachedGh && cachedGh.key === key) return cachedGh.path;
  let resolved = 'gh';
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')];
    const installed = roots.filter(Boolean).map(root => path.join(root, 'GitHub CLI'));
    const onPath = (process.env.Path || process.env.PATH || '').split(path.delimiter)
      .map(dir => dir.trim().replace(/^"|"$/g, '')).filter(dir => path.isAbsolute(dir));
    for (const dir of [...installed, ...onPath]) {
      const executable = path.join(dir, 'gh.exe');
      try {
        if (fs.statSync(executable).isFile()) {
          resolved = executable;
          break;
        }
      } catch {}
    }
  }
  cachedGh = { key, path: resolved };
  return resolved;
}

// GitHub CLI's configuration directory precedence, shared by the host and Git Bash.
function githubConfigDirectory() {
  if (process.env.GH_CONFIG_DIR) return path.resolve(process.env.GH_CONFIG_DIR);
  if (process.env.XDG_CONFIG_HOME) return path.resolve(process.env.XDG_CONFIG_HOME, 'gh');
  if (process.platform === 'win32' && process.env.APPDATA) return path.join(process.env.APPDATA, 'GitHub CLI');
  return path.join(os.homedir(), '.config', 'gh');
}

async function readHostsSignature(configDir = githubConfigDirectory()) {
  try {
    const stat = await fs.promises.stat(path.join(configDir, 'hosts.yml'));
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

async function readActiveCliUser(configDir = githubConfigDirectory()) {
  try {
    const text = await fs.promises.readFile(path.join(configDir, 'hosts.yml'), 'utf8');
    let inHost = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (!/^\s/.test(rawLine)) {
        inHost = trimmed.toLowerCase() === `${HOST}:`;
        continue;
      }
      if (inHost) {
        const match = rawLine.match(/^\s{2,4}user:\s*([^\s#]+)/);
        if (match) return match[1].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch {}
  return '';
}

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

async function readSavedCliUsers(configDir = githubConfigDirectory()) {
  try {
    const text = await fs.promises.readFile(path.join(configDir, 'hosts.yml'), 'utf8');
    let inHost = false;
    let inUsers = false;
    let usersIndent = -1;
    let userEntryIndent = -1;
    let activeUser = '';
    const users = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (!/^\s/.test(rawLine)) {
        inHost = trimmed.toLowerCase() === `${HOST}:`;
        inUsers = false;
        usersIndent = -1;
        userEntryIndent = -1;
        continue;
      }
      if (!inHost) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (inUsers && indent <= usersIndent) {
        inUsers = false;
        userEntryIndent = -1;
      }
      if (!inUsers && /^\s{2,4}users:\s*(?:#.*)?$/.test(rawLine)) {
        inUsers = true;
        usersIndent = indent;
        userEntryIndent = -1;
        continue;
      }
      if (inUsers) {
        if (userEntryIndent < 0) userEntryIndent = indent;
        if (indent !== userEntryIndent) continue;
        const entryMatch = rawLine.match(/^\s{4,}([^\s:#]+):/);
        if (entryMatch) {
          const login = entryMatch[1].replace(/^['"]|['"]$/g, '');
          if (LOGIN_RE.test(login)) users.push(login);
        }
        continue;
      }
      const activeMatch = rawLine.match(/^\s{2,4}user:\s*([^\s#]+)/);
      if (activeMatch) {
        const login = activeMatch[1].replace(/^['"]|['"]$/g, '');
        if (LOGIN_RE.test(login)) activeUser = login;
      }
    }
    const ordered = [];
    const seen = new Set();
    for (const login of activeUser ? [activeUser, ...users] : users) {
      const key = login.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push(login);
    }
    return ordered;
  } catch {
    return [];
  }
}

function cliShellArgs(...args) {
  return ['env', '-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', '-u', 'GH_DEBUG', '-u', 'GH_PROMPT_DISABLED',
    `GH_CONFIG_DIR=${githubConfigDirectory().replace(/\\/g, '/')}`, findGhExecutable().replace(/\\/g, '/'), ...args];
}

function execGhToken(executable, env) {
  return new Promise(resolve => {
    childProcess.execFile(executable, ['auth', 'token', '--hostname', HOST], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 16384, env,
    }, (error, stdout) => resolve({ error, token: error ? '' : stdout.trim() }));
  });
}

async function readCliToken(executable) {
  const usedDefault = executable === undefined;
  const bin = usedDefault ? findGhExecutable() : executable;
  const env = { ...process.env, GH_CONFIG_DIR: githubConfigDirectory(), GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|GH_DEBUG)$/i.test(key)) delete env[key];
  }
  const first = await execGhToken(bin, env);
  if (!first.error) return first.token;
  if (first.error.code === 'ENOENT' && usedDefault) {
    invalidateGhExecutableCache();
    const retryBin = findGhExecutable();
    if (retryBin !== bin) {
      const second = await execGhToken(retryBin, env);
      return second.token;
    }
  }
  return '';
}

class GitHubCliSession {
  constructor({ readToken = readCliToken, request = requestGitHub, readActiveUser } = {}) {
    this.readToken = readToken;
    this.request = request;
    this.readActiveUser = readActiveUser || (readToken === readCliToken ? readActiveCliUser : async () => '');
    this.checkedAt = -Infinity;
    this.session = null;
    this.authState = 'unknown';
    this.activeCliUser = '';
    this.error = null;
    this.pending = null;
    this.revision = 0;
    this.pendingRevision = null;
  }

  invalidate() {
    this.checkedAt = -Infinity;
    this.revision++;
  }

  isCacheExpired() {
    const ttl = this.error ? ERROR_CACHE_MS : SESSION_CACHE_MS;
    return performance.now() - this.checkedAt >= ttl;
  }

  getSession({ fresh = false } = {}) {
    if (this.pending) {
      return fresh || this.pendingRevision !== this.revision
        ? this.pending.catch(() => {}).then(() => this.getSession({ fresh })) : this.pending;
    }
    if (!fresh && !this.isCacheExpired()) return this.error ? Promise.reject(this.error) : Promise.resolve(this.session);
    const revision = this.revision;
    this.pendingRevision = revision;
    this.error = null;
    this.pending = this.load().catch(error => {
      this.error = error;
      throw error;
    }).finally(() => {
      if (revision === this.revision) this.checkedAt = performance.now();
      this.pending = null;
    });
    return this.pending;
  }

  async load() {
    const token = await this.readToken();
    if (!token) {
      this.session = null;
      this.authState = 'signed-out';
      this.activeCliUser = '';
      return null;
    }
    if (this.session?.accessToken === token) {
      this.authState = 'authenticated';
      this.activeCliUser = this.session.account?.label || '';
      return this.session;
    }
    const result = await this.request('GET', '/user', { token, timeout: 5000 }).catch(() => null);
    const user = result?.data;
    if (result?.status === 401) {
      this.session = null;
      this.authState = 'unauthorized';
      this.activeCliUser = '';
      return null;
    }
    if (result?.status !== 200 || !user?.login || !user?.id) {
      this.session = null;
      this.authState = 'offline';
      this.activeCliUser = await this.readActiveUser().catch(() => '');
      throw new PanelError(tr('Не удалось проверить активный аккаунт GitHub CLI.', 'Could not verify the active GitHub CLI account.'),
        { action: 'signIn', details: result ? `HTTP ${result.status}` : undefined });
    }
    this.session = { account: { label: user.login, id: String(user.id), name: user.name, avatarUrl: user.avatar_url }, accessToken: token };
    this.authState = 'authenticated';
    this.activeCliUser = user.login;
    return this.session;
  }
}

function githubCredentialConfigArgs(login) {
  const helper = '!' + commandLine(cliShellArgs('auth', 'git-credential'));
  return [
    '-c', 'credential.https://github.com.helper=',
    '-c', `credential.https://github.com.helper=${helper}`,
    '-c', `credential.https://github.com.username=${login}`,
    '-c', 'http.https://github.com/.extraHeader=',
  ];
}

// Pin the HTTPS request to the same CLI account even if another Git helper is configured.
async function githubPushArgs(panel, cwd, remote, args) {
  const result = await runGit(['remote', 'get-url', '--push', '--all', remote], cwd);
  const urls = result.split(/\r?\n/).filter(Boolean);
  if (!urls.some(parseGitHubRemote)) return args;
  if (urls.length !== 1 || !/^https:\/\/github\.com\//i.test(urls[0])) {
    throw new PanelError(tr('Для общего входа GitHub укажи один HTTPS-адрес отправки без логина или токена.',
      'Set one HTTPS push URL without a username or token to use the shared GitHub sign-in.'));
  }
  const account = await panel.identities.currentAccount({ fresh: true });
  if (!account) throw new PanelError(tr('Нужно войти в GitHub.', 'Sign in to GitHub first.'), { action: 'signIn' });
  return [...githubCredentialConfigArgs(account.login), ...args];
}

// Pin HTTPS fetch to the active CLI account when any targeted remote uses https://github.com/.
async function githubFetchArgs(panel, cwd, remotes, args) {
  const list = Array.isArray(remotes) ? remotes.filter(Boolean) : [remotes].filter(Boolean);
  if (!list.length || !panel?.identities?.currentAccount) return args;
  const results = await Promise.all(
    list.map(remote => runGit(['remote', 'get-url', '--all', remote], cwd).catch(() => '')),
  );
  const urls = results.flatMap(result => result.split(/\r?\n/).filter(Boolean));
  if (!urls.some(url => /^https:\/\/github\.com\//i.test(url))) return args;
  const account = await panel.identities.currentAccount({ fresh: true }).catch(() => null);
  if (!account) return args;
  return [...githubCredentialConfigArgs(account.login), ...args];
}

module.exports = {
  GitHubCliSession,
  findGhExecutable,
  invalidateGhExecutableCache,
  githubConfigDirectory,
  readHostsSignature,
  readActiveCliUser,
  readSavedCliUsers,
  cliShellArgs,
  readCliToken,
  githubPushArgs,
  githubFetchArgs,
};
