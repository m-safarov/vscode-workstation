'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { requestGitHub } = require('./github-api');
const { PanelError } = require('./git-errors');
const { runGit } = require('./git-runner');
const { parseGitHubRemote } = require('./git-state');
const { commandLine } = require('./shell');
const { tr } = require('./text');

const HOST = 'github.com';
const SESSION_CACHE_MS = 60000;

function findGhExecutable() {
  const folders = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')];
  if (process.platform === 'win32') {
    for (const folder of folders.filter(Boolean)) {
      const candidate = path.join(folder, 'GitHub CLI', 'gh.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'gh';
}

function readCliToken(executable = findGhExecutable()) {
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|GH_DEBUG)$/i.test(key)) delete env[key];
  }
  return new Promise(resolve => {
    childProcess.execFile(executable, ['auth', 'token', '--hostname', HOST], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 16384, env,
    }, (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
}

class GitHubCliSession {
  constructor({ readToken = readCliToken, request = requestGitHub } = {}) {
    this.readToken = readToken;
    this.request = request;
    this.checkedAt = -Infinity;
    this.session = null;
    this.error = null;
    this.pending = null;
  }

  invalidate() {
    this.checkedAt = -Infinity;
  }

  getSession({ fresh = false } = {}) {
    if (this.pending) {
      return fresh ? this.pending.catch(() => {}).then(() => this.getSession({ fresh })) : this.pending;
    }
    if (!fresh && performance.now() - this.checkedAt < SESSION_CACHE_MS) return this.error ? Promise.reject(this.error) : Promise.resolve(this.session);
    this.error = null;
    this.pending = this.load().catch(error => {
      this.error = error;
      throw error;
    }).finally(() => {
      this.checkedAt = performance.now();
      this.pending = null;
    });
    return this.pending;
  }

  async load() {
    const token = await this.readToken();
    if (!token) {
      this.session = null;
    } else if (this.session?.accessToken !== token) {
      this.session = null;
      const result = await this.request('GET', '/user', { token, timeout: 5000 }).catch(() => null);
      const user = result?.data;
      if (result?.status !== 200 || !user?.login || !user?.id) {
        throw new PanelError(tr('Не удалось проверить активный аккаунт GitHub CLI.', 'Could not verify the active GitHub CLI account.'),
          { action: 'signIn', details: result ? `HTTP ${result.status}` : undefined });
      }
      this.session = { account: { label: user.login, id: String(user.id), name: user.name }, accessToken: token };
    }
    return this.session;
  }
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
  const gh = findGhExecutable().replace(/\\/g, '/');
  const helper = '!' + commandLine(['env', '-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', '-u', 'GH_DEBUG', gh, 'auth', 'git-credential']);
  return ['-c', 'credential.https://github.com.helper=', '-c', `credential.https://github.com.helper=${helper}`,
    '-c', `credential.https://github.com.username=${account.login}`, '-c', 'http.https://github.com/.extraHeader=', ...args];
}

module.exports = { GitHubCliSession, findGhExecutable, readCliToken, githubPushArgs };
