import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createRequire } from 'node:module';

// The panel runs the configured Git executable and uses the saved GitHub CLI account for authentication.
const require = createRequire(import.meta.url);
const panelRoot = path.resolve(import.meta.dirname, '../extensions/git-branch-panel');
const runner = require(path.join(panelRoot, 'src/git-runner.js'));
const { explainError } = require(path.join(panelRoot, 'src/git-errors.js'));
const githubAuth = require('../lib/github-auth.js');
const { getEnvironmentPaths } = require('../lib/paths.js');

function fakeExecFile(t, reply) {
  const calls = [];
  mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, args, options });
    const { error = null, stdout = '', stderr = '' } = reply(args);
    setImmediate(() => callback(error, stdout, stderr));
  });
  t.after(() => mock.restoreAll());
  return calls;
}

test('Push and fetch run the configured git executable directly, never the editor Git API', async t => {
  runner.configureGit({ executable: 'D:/Git Portable/cmd/git.exe' });
  t.after(() => runner.configureGit({ executable: 'git' }));
  const calls = fakeExecFile(t, () => ({ stdout: '' }));
  await runner.runGit(['push', '-u', 'origin', 'feature'], 'D:/My Project');
  await runner.runGit(['fetch', 'origin', '--prune'], 'D:/My Project');
  assert.deepEqual(calls.map(call => [call.file, call.args.join(' '), call.options.cwd]), [
    ['D:/Git Portable/cmd/git.exe', 'push -u origin feature', 'D:/My Project'],
    ['D:/Git Portable/cmd/git.exe', 'fetch origin --prune', 'D:/My Project'],
  ]);
  for (const call of calls) {
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(Object.entries(call.options.env).find(([key]) => key.toLowerCase() === 'path')?.[1], process.env.PATH, 'the user environment, including the credential helper, is kept');
  }
});

test('A rejected sign-in shows what git printed and is never retried with another account', async t => {
  const stderr = "remote: Permission to octo/demo.git denied to someone-else.\nfatal: unable to access 'https://github.com/octo/demo.git/': The requested URL returned error: 403";
  const calls = fakeExecFile(t, () => ({ error: Object.assign(new Error('Command failed'), { code: 128 }), stderr }));
  const error = await runner.runGit(['push', 'origin', 'feature'], '/repo').then(() => null, failure => failure);
  assert.equal(error.message, stderr);
  assert.equal(calls.length, 1);
  const explained = explainError(error);
  assert.match(explained.text, /GitHub CLI/);
  assert.equal(explained.action, 'signIn');
  assert.equal(explained.details, stderr);
});

test('A command that does not answer in time stops with a clear timeout message', async t => {
  fakeExecFile(t, () => ({ error: Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }) }));
  const error = await runner.runGit(['push', 'origin', 'feature'], '/repo').then(() => null, failure => failure);
  assert.equal(error.timedOut, true);
  assert.match(error.message, /no answer within 120 s/);
  assert.match(explainError(error).text, /не ответил вовремя/);
});

test('A missing git executable is reported instead of a generic failure', async t => {
  fakeExecFile(t, () => ({ error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) }));
  const error = await runner.runGit(['status'], '/repo').then(() => null, failure => failure);
  assert.equal(error.notFound, true);
  assert.match(explainError(error).text, /Git for Windows/);
});

function createGitState(initial = {}) {
  const globalConfig = { ...initial };
  const calls = [];
  const run = (exe, args, opts) => {
    calls.push({ exe, args, env: opts?.env });
    if (exe === 'git') {
      if (args[0] === 'config' && args[1] === '--global' && args[2] === '--get') {
        const value = globalConfig[args[3]];
        return value !== undefined ? { status: 0, stdout: value + '\n', stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === '--global' && args[2] === '--') {
        globalConfig[args[3]] = args[4];
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === '--global' && args[2] === '--unset') {
        delete globalConfig[args[3]];
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    return null;
  };
  return { globalConfig, calls, run };
}

test('connectGitHubFirst connects user account, strips ambient tokens, handles account switch, and refreshes missing scopes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-gh-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envPaths = getEnvironmentPaths({ userProfile: path.join(root, 'User'), gitBashPath: process.execPath });

  // 1. Skip and dry-run short-circuit cleanly
  assert.deepEqual(githubAuth.connectGitHubFirst(envPaths, { skip: true, log() {} }), { skipped: true, reason: 'skipped' });
  assert.deepEqual(githubAuth.connectGitHubFirst(envPaths, { dryRun: true, log() {} }), { skipped: true, reason: 'dry-run' });

  // 2. Non-interactive with no saved session skips cleanly without invoking gh auth login
  const nonInteractiveCalls = [];
  const skippedNoSession = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: false, log() {},
    run: (exe, args) => {
      nonInteractiveCalls.push([exe, ...args].join(' '));
      return { status: 1, stdout: '', stderr: 'not logged in' };
    },
  });
  assert.deepEqual(skippedNoSession, { skipped: true, reason: 'no saved GitHub session in non-interactive mode' });
  assert.equal(nonInteractiveCalls.some(c => c.includes('auth login')), false);

  // 3. Interactive sign-in for Account A (alice) strips GH_TOKEN/GITHUB_TOKEN, sets managedGitAuthor, persists account file
  const gitState = createGitState();
  let loggedIn = false;
  let activeAccount = { login: 'alice-dev', id: 10101, name: 'Alice Developer' };
  let statusScopes = "Token scopes: 'repo', 'workflow', 'read:user', 'user:email'";
  const runFake = (exe, args, opts) => {
    const gitReply = gitState.run(exe, args, opts);
    if (gitReply) return gitReply;
    if (exe === 'gh') {
      assert.equal(opts.env.GH_TOKEN, undefined, 'ambient GH_TOKEN must be stripped');
      assert.equal(opts.env.GITHUB_TOKEN, undefined, 'ambient GITHUB_TOKEN must be stripped');
      assert.equal(opts.env.GH_DEBUG, undefined, 'ambient GH_DEBUG must be stripped');
      if (args[0] === 'api' && args.at(-1) === 'user') {
        return loggedIn
          ? { status: 0, stdout: JSON.stringify(activeAccount), stderr: '' }
          : { status: 1, stdout: '', stderr: 'HTTP 401' };
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return loggedIn
          ? { status: 0, stdout: `Logged in to github.com\n  - ${statusScopes}\n`, stderr: '' }
          : { status: 1, stdout: '', stderr: 'not logged in' };
      }
      if (args[0] === 'auth' && args[1] === 'login') {
        assert.equal(opts.env.GH_PROMPT_DISABLED, undefined, 'interactive login enables prompts');
        loggedIn = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'refresh') {
        assert.equal(opts.env.GH_PROMPT_DISABLED, undefined, 'interactive scope refresh enables prompts');
        statusScopes = "Token scopes: 'repo', 'workflow', 'read:user', 'user:email'";
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'setup-git') {
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    throw new Error(`Unexpected command: ${exe} ${args.join(' ')}`);
  };

  const first = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: true, log() {},
    env: { ...process.env, GH_TOKEN: 'leaked-token', GITHUB_TOKEN: 'leaked-token', GH_DEBUG: 'api' },
    run: runFake,
  });
  assert.equal(first.connected, true);
  assert.equal(first.identity.login, 'alice-dev');
  assert.equal(first.identity.email, '10101+alice-dev@users.noreply.github.com');
  assert.equal(gitState.globalConfig['user.name'], 'Alice Developer');
  assert.equal(gitState.globalConfig['user.email'], '10101+alice-dev@users.noreply.github.com');
  const savedA = githubAuth.readSavedGitHubAccount(envPaths);
  assert.deepEqual(savedA.managedGitAuthor, {
    login: 'alice-dev', name: 'Alice Developer', email: '10101+alice-dev@users.noreply.github.com',
  });

  // 4. Switch active gh account to Account B (bob) with missing 'workflow' scope -> refreshes scopes and updates managedGitAuthor
  activeAccount = { login: 'bob-builder', id: 20202, name: 'Bob Builder' };
  statusScopes = "Token scopes: 'repo', 'read:user', 'user:email'";
  gitState.calls.length = 0;
  const switched = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: true, log() {},
    env: { ...process.env },
    run: runFake,
  });
  assert.equal(switched.connected, true);
  assert.equal(switched.author.managedGitAuthor, true);
  assert.equal(switched.author.updatedName, true);
  assert.equal(switched.author.updatedEmail, true);
  assert.equal(gitState.globalConfig['user.name'], 'Bob Builder', 'account switch updates managed global user.name');
  assert.equal(gitState.globalConfig['user.email'], '20202+bob-builder@users.noreply.github.com', 'account switch updates managed global user.email');
  assert.ok(gitState.calls.some(c => c.exe === 'gh' && c.args[0] === 'auth' && c.args[1] === 'refresh'),
    'missing required scope triggers gh auth refresh');
  const savedB = githubAuth.readSavedGitHubAccount(envPaths);
  assert.deepEqual(savedB.managedGitAuthor, {
    login: 'bob-builder', name: 'Bob Builder', email: '20202+bob-builder@users.noreply.github.com',
  });
});

test('configureGitDefaultAuthor fills half-configured global git fields and preserves deliberately configured unrelated custom author', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-git-author-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envPaths = getEnvironmentPaths({ userProfile: path.join(root, 'User'), gitBashPath: process.execPath });
  const identity = {
    login: 'alice-dev',
    id: '10101',
    name: 'Alice Developer',
    email: '10101+alice-dev@users.noreply.github.com',
  };

  // Case 1: Half-configured global git (user.name set to personal name, user.email empty) -> fills user.email, preserves user.name, marks managedGitAuthor false, logs kept name
  const halfName = createGitState({ 'user.name': 'Personal Name' });
  const halfLogs = [];
  const resHalfName = githubAuth.configureGitDefaultAuthor(identity, { gitExe: 'git', run: halfName.run, envPaths, log: line => halfLogs.push(line) });
  assert.equal(resHalfName.configured, true);
  assert.equal(resHalfName.updatedEmail, true);
  assert.equal(resHalfName.updatedName, false);
  assert.equal(resHalfName.managedGitAuthor, false, 'half-custom name must not mark global author as fully managed');
  assert.equal(resHalfName.name, 'Personal Name');
  assert.equal(resHalfName.email, identity.email);
  assert.equal(halfName.globalConfig['user.name'], 'Personal Name', 'existing user.name is kept');
  assert.equal(halfName.globalConfig['user.email'], identity.email, 'missing user.email is filled with GitHub noreply');
  assert.ok(halfLogs.some(line => line.includes('Personal Name') && !line.includes(identity.name)),
    'log must report the effective kept user.name instead of identity.name');

  // Case 2: Half-configured global git (user.email set, user.name empty) -> fills user.name, preserves user.email, marks managedGitAuthor false
  const halfEmail = createGitState({ 'user.email': 'personal@example.test' });
  const resHalfEmail = githubAuth.configureGitDefaultAuthor(identity, { gitExe: 'git', run: halfEmail.run, envPaths, log() {} });
  assert.equal(resHalfEmail.configured, true);
  assert.equal(resHalfEmail.updatedName, true);
  assert.equal(resHalfEmail.updatedEmail, false);
  assert.equal(resHalfEmail.managedGitAuthor, false, 'half-custom email must not mark global author as fully managed');
  assert.equal(halfEmail.globalConfig['user.name'], identity.name, 'missing user.name is filled');
  assert.equal(halfEmail.globalConfig['user.email'], 'personal@example.test', 'existing user.email is kept');

  // Case 3: Both user.name and user.email set to an unrelated custom author -> preserved untouched with zero writes
  const custom = createGitState({ 'user.name': 'Corporate Author', 'user.email': 'corp@company.example' });
  const resCustom = githubAuth.configureGitDefaultAuthor(identity, { gitExe: 'git', run: custom.run, envPaths, log() {} });
  assert.deepEqual(resCustom, { configured: false, preservedCustom: true, managedGitAuthor: false });
  assert.equal(custom.globalConfig['user.name'], 'Corporate Author');
  assert.equal(custom.globalConfig['user.email'], 'corp@company.example');
  assert.equal(custom.calls.some(c => c.args.includes('--')), false, 'unrelated custom author triggers zero git config writes');

  // Case 4: v4.0.4 upgrade account switch (previousAccount has email but no managedGitAuthor metadata) -> updates both user.name and user.email
  const v404Previous = {
    schema: 1,
    login: 'alice-dev',
    id: '10101',
    email: '10101+alice-dev@users.noreply.github.com',
    source: 'gh-oauth',
  };
  const bobIdentity = {
    login: 'bob-builder',
    id: '20202',
    name: 'Bob Builder',
    email: '20202+bob-builder@users.noreply.github.com',
  };
  const v404Git = createGitState({
    'user.name': 'Alice Developer',
    'user.email': '10101+alice-dev@users.noreply.github.com',
  });
  const resV404 = githubAuth.configureGitDefaultAuthor(bobIdentity, {
    gitExe: 'git',
    run: v404Git.run,
    previousAccount: v404Previous,
    log() {},
  });
  assert.equal(resV404.configured, true);
  assert.equal(resV404.managedGitAuthor, true);
  assert.equal(resV404.updatedName, true);
  assert.equal(resV404.updatedEmail, true);
  assert.equal(v404Git.globalConfig['user.name'], 'Bob Builder', 'v4.0.4 upgrade switch updates user.name');
  assert.equal(v404Git.globalConfig['user.email'], '20202+bob-builder@users.noreply.github.com', 'v4.0.4 upgrade switch updates user.email');
});

test('findGitHubCli on Windows resolves gh.exe and ignores gh.cmd shims that throw EINVAL in Node 24', () => {
  const existing = new Set(['C:\\Shim\\gh.cmd', 'C:\\Program Files\\GitHub CLI\\gh.exe']);
  const found = githubAuth.findGitHubCli({
    platform: 'win32',
    env: { PATH: 'C:\\Shim', ProgramFiles: 'C:\\Program Files' },
    existsSync: file => existing.has(file),
  });
  assert.equal(found, 'C:\\Program Files\\GitHub CLI\\gh.exe');
});
