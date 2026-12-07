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
const { checkGitHubDoctor, runDoctor } = require('../lib/doctor.js');
const setupCli = require('../bin/workstation-setup.js');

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

test('configureGitDefaultAuthor rolls back user.email atomically when saving user.name fails', () => {
  const accountA = {
    schema: 1,
    login: 'alice-dev',
    id: '10101',
    email: '10101+alice-dev@users.noreply.github.com',
    managedGitAuthor: {
      login: 'alice-dev',
      name: 'Alice Developer',
      email: '10101+alice-dev@users.noreply.github.com',
    },
  };
  const accountB = {
    login: 'bob-builder',
    id: '20202',
    name: 'Bob Builder',
    email: '20202+bob-builder@users.noreply.github.com',
  };

  // Case 1: Switching from Account A to Account B where user.name fails -> restores Account A's email
  const switchGit = createGitState({
    'user.name': 'Alice Developer',
    'user.email': '10101+alice-dev@users.noreply.github.com',
  });
  const failNameOnSwitch = (exe, args, opts) => {
    if (exe === 'git' && args[0] === 'config' && args[2] === '--' && args[3] === 'user.name') {
      return { status: 4, stdout: '', stderr: 'could not lock config file' };
    }
    return switchGit.run(exe, args, opts);
  };
  assert.throws(
    () => githubAuth.configureGitDefaultAuthor(accountB, { gitExe: 'git', run: failNameOnSwitch, previousAccount: accountA, log() {} }),
    /could not save the GitHub author name/,
  );
  assert.equal(switchGit.globalConfig['user.name'], 'Alice Developer');
  assert.equal(
    switchGit.globalConfig['user.email'],
    '10101+alice-dev@users.noreply.github.com',
    'failed user.name write during account switch must restore Account A email instead of leaving Account B or unsetting',
  );

  // Case 2: Initial empty global Git config where user.name fails -> unsets newly written user.email
  const emptyGit = createGitState();
  const failNameOnEmpty = (exe, args, opts) => {
    if (exe === 'git' && args[0] === 'config' && args[2] === '--' && args[3] === 'user.name') {
      return { status: 4, stdout: '', stderr: 'could not lock config file' };
    }
    return emptyGit.run(exe, args, opts);
  };
  assert.throws(
    () => githubAuth.configureGitDefaultAuthor(accountB, { gitExe: 'git', run: failNameOnEmpty, previousAccount: null, log() {} }),
    /could not save the GitHub author name/,
  );
  assert.equal(emptyGit.globalConfig['user.email'], undefined, 'empty initial user.email is unset on user.name rollback');
  assert.equal(emptyGit.globalConfig['user.name'], undefined);
});

test('selectGitHubAccountAction and connectGitHubFirst support keeping or switching accounts interactively', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-gh-selector-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envPaths = getEnvironmentPaths({ userProfile: path.join(root, 'User'), gitBashPath: process.execPath });

  const alice = { login: 'alice-dev', id: 10101, name: 'Alice Developer' };
  const bob = { login: 'bob-builder', id: 20202, name: 'Bob Builder' };

  // Unit tests for selectGitHubAccountAction retries and defaults
  const retryInputs = ['invalid', '2'];
  let retryPrompts = 0;
  const retryLogs = [];
  const retryResult = githubAuth.selectGitHubAccountAction(alice, {
    promptChoice: () => retryInputs[retryPrompts++],
    log: line => retryLogs.push(line),
  });
  assert.equal(retryResult, 'new');
  assert.equal(retryPrompts, 2);
  assert.ok(retryLogs.some(line => line.includes('[Enter] Connect this account')));
  assert.ok(retryLogs.some(line => line.includes('[2]     Connect a new GitHub account')));
  assert.ok(retryLogs.some(line => line.includes('Please press Enter')));

  let maxAttempts = 0;
  assert.equal(githubAuth.selectGitHubAccountAction(alice, {
    promptChoice: () => { maxAttempts++; return 'wat'; },
    log() {},
  }), 'keep');
  assert.equal(maxAttempts, 5, 'defaults to keep after 5 invalid answers');
  assert.equal(githubAuth.selectGitHubAccountAction(alice, { promptChoice: () => null, log() {} }), 'keep');

  // connectGitHubFirst with promptChoice -> '' keeps Alice with 0 auth login calls
  const gitState = createGitState({
    'user.name': 'Alice Developer',
    'user.email': '10101+alice-dev@users.noreply.github.com',
  });
  let current = alice;
  const ghCalls = [];
  const runFake = (exe, args, opts) => {
    const gitReply = gitState.run(exe, args, opts);
    if (gitReply) return gitReply;
    if (exe === 'gh') {
      ghCalls.push(args.join(' '));
      if (args[0] === 'api' && args.at(-1) === 'user') {
        return current ? { status: 0, stdout: JSON.stringify(current), stderr: '' } : { status: 1, stdout: '', stderr: '401' };
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return current
          ? { status: 0, stdout: `Logged in to github.com account ${current.login}\n  - Token scopes: 'repo', 'workflow', 'read:user', 'user:email'\n`, stderr: '' }
          : { status: 1, stdout: '', stderr: 'not logged in' };
      }
      if (args[0] === 'auth' && args[1] === 'login') {
        assert.equal(opts.env.GH_PROMPT_DISABLED, undefined);
        current = bob;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'setup-git') {
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    throw new Error(`Unexpected command: ${exe} ${args.join(' ')}`);
  };

  let keepPrompts = 0;
  const kept = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: true, log() {},
    promptChoice: () => { keepPrompts++; return ''; },
    run: runFake,
  });
  assert.equal(keepPrompts, 1);
  assert.equal(kept.connected, true);
  assert.equal(kept.identity.login, 'alice-dev');
  assert.equal(ghCalls.some(c => c.startsWith('auth login')), false, 'Enter keeps saved account without running auth login');
  assert.equal(ghCalls.at(-1), 'auth setup-git --hostname github.com');

  // connectGitHubFirst with promptChoice -> '2' switches to Bob and updates global Git author + metadata
  ghCalls.length = 0;
  let switchPrompts = 0;
  const switched = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: true, log() {},
    promptChoice: () => { switchPrompts++; return '2'; },
    run: runFake,
  });
  assert.equal(switchPrompts, 1);
  assert.equal(switched.connected, true);
  assert.equal(switched.identity.login, 'bob-builder');
  assert.equal(ghCalls.filter(c => c.startsWith('auth login --hostname github.com --git-protocol https --web --clipboard --scopes repo,workflow,read:user,user:email')).length, 1);
  assert.equal(ghCalls.at(-1), 'auth setup-git --hostname github.com');
  assert.equal(gitState.globalConfig['user.name'], 'Bob Builder');
  assert.equal(gitState.globalConfig['user.email'], '20202+bob-builder@users.noreply.github.com');
  assert.equal(githubAuth.readSavedGitHubAccount(envPaths).login, 'bob-builder');

  // Non-interactive with saved account skips promptChoice and does not run auth login
  ghCalls.length = 0;
  let nonInteractivePrompts = 0;
  const nonInt = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: false, log() {},
    promptChoice: () => { nonInteractivePrompts++; return '2'; },
    run: runFake,
  });
  assert.equal(nonInteractivePrompts, 0);
  assert.equal(nonInt.identity.login, 'bob-builder');
  assert.equal(ghCalls.some(c => c.startsWith('auth login')), false);

  // No saved login calls auth login directly without calling promptChoice
  current = null;
  ghCalls.length = 0;
  let freshPrompts = 0;
  const fresh = githubAuth.connectGitHubFirst(envPaths, {
    ghExe: 'gh', gitExe: 'git', interactive: true, log() {},
    promptChoice: () => { freshPrompts++; return '2'; },
    run: runFake,
  });
  assert.equal(freshPrompts, 0);
  assert.equal(fresh.identity.login, 'bob-builder');
  assert.equal(ghCalls.filter(c => c.startsWith('auth login')).length, 1);
});

test('bin/workstation-setup.js github command supports help, --dry-run, --json, --home, and error exitCode', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-cli-github-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const helpLines = [];
  setupCli.showHelp(text => helpLines.push(text));
  assert.match(helpLines.join('\n'), /github\s+Connect, verify, or switch GitHub CLI account and Git author/);

  const parsed = setupCli.parseArgs(['github', '--dry-run', '--json', '--home', root]);
  assert.equal(parsed.command, 'github');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.home, root);

  const savedExitCode = process.exitCode;
  t.after(() => { process.exitCode = savedExitCode; });

  // Dry-run JSON output
  const jsonOut = [];
  setupCli.main(['github', '--dry-run', '--json', '--home', root], {
    platform: 'win32',
    log: line => jsonOut.push(line),
    error: () => {},
    exit: () => {},
  });
  assert.equal(process.exitCode, 0);
  assert.deepEqual(JSON.parse(jsonOut.join('\n')), { skipped: true, reason: 'dry-run' });

  // Dry-run human output
  const textOut = [];
  setupCli.main(['github', '--dry-run', '--home', root], {
    platform: 'win32',
    log: line => textOut.push(line),
    error: () => {},
    exit: () => {},
  });
  assert.equal(process.exitCode, 0);
  assert.match(textOut.join('\n'), /DRY-RUN/);

  // Connected JSON output with --home forwarded
  let receivedRoot = null;
  const connOut = [];
  setupCli.main(['github', '--json', '--home', root], {
    platform: 'win32',
    log: line => connOut.push(line),
    error: () => {},
    exit: () => {},
    getEnvironmentPaths: customRoots => {
      receivedRoot = customRoots?.userProfile || null;
      return getEnvironmentPaths(customRoots);
    },
    connectGitHubFirst: () => ({
      connected: true,
      identity: { login: 'alice-dev', id: '10101', name: 'Alice Developer', email: '10101+alice-dev@users.noreply.github.com' },
      author: { configured: true, managedGitAuthor: true },
    }),
  });
  assert.equal(receivedRoot, path.resolve(root));
  assert.equal(process.exitCode, 0);
  assert.equal(JSON.parse(connOut.join('\n')).identity.login, 'alice-dev');

  // Error path sets exitCode = 1
  const errOut = [];
  setupCli.main(['github', '--json', '--home', root], {
    platform: 'win32',
    log: line => errOut.push(line),
    error: () => {},
    exit: () => {},
    connectGitHubFirst: () => { throw new Error('sign-in aborted'); },
  });
  assert.equal(process.exitCode, 1);
  assert.deepEqual(JSON.parse(errOut.join('\n')), { connected: false, error: 'sign-in aborted' });

  if (process.platform === 'win32') {
    const cliPath = path.resolve(import.meta.dirname, '../bin/workstation-setup.js');
    const spawned = childProcess.spawnSync(process.execPath, [cliPath, 'github', '--dry-run', '--json', '--home', root], { encoding: 'utf8' });
    assert.equal(spawned.status, 0, spawned.stderr);
    assert.deepEqual(JSON.parse(spawned.stdout), { skipped: true, reason: 'dry-run' });
  }
});

test('checkGitHubDoctor reports healthy, missing-scopes, missing-credential-helper, mismatched-author, and signed-out states without failing offline CI', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-gh-doctor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envPaths = getEnvironmentPaths({ userProfile: path.join(root, 'User'), gitBashPath: process.execPath });

  const makeMockRun = ({
    signedIn = true,
    login = 'alice-dev',
    scopes = "'repo', 'workflow', 'read:user', 'user:email'",
    ghHelper = "\n!'C:\\Program Files\\GitHub CLI\\gh.exe' auth git-credential\n",
    globalHelper = '',
    gitName = 'Alice Developer',
    gitEmail = '10101+alice-dev@users.noreply.github.com',
  } = {}) => (exe, args, opts) => {
    if (exe === 'gh') {
      assert.equal(opts.env.GH_TOKEN, undefined, 'Doctor strips ambient GH_TOKEN before probing gh');
      assert.equal(opts.env.GITHUB_TOKEN, undefined, 'Doctor strips ambient GITHUB_TOKEN before probing gh');
      if (args[0] === 'auth' && args[1] === 'status') {
        return signedIn
          ? { status: 0, stdout: `github.com\n  Logged in to github.com account ${login} (keyring)\n  - Token scopes: ${scopes}\n`, stderr: '' }
          : { status: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' };
      }
    }
    if (exe === 'git') {
      if (args.includes('credential.https://github.com.helper')) {
        return ghHelper ? { status: 0, stdout: ghHelper, stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      if (args.includes('credential.helper')) {
        return globalHelper ? { status: 0, stdout: globalHelper, stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      if (args.includes('user.name')) {
        return gitName ? { status: 0, stdout: gitName + '\n', stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      if (args.includes('user.email')) {
        return gitEmail ? { status: 0, stdout: gitEmail + '\n', stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
    }
    throw new Error(`Unexpected command: ${exe} ${args.join(' ')}`);
  };

  const baseOpts = {
    findGitHubCli: () => 'gh',
    findGitExecutable: () => 'git',
    env: { ...process.env, GH_TOKEN: 'ambient-ci-token', GITHUB_TOKEN: 'ambient-ci-token' },
  };

  // 1. Healthy
  const healthy = checkGitHubDoctor(envPaths, { ...baseOpts, run: makeMockRun() });
  assert.equal(healthy.checks.every(c => c.status === 'pass'), true, JSON.stringify(healthy.checks));
  assert.equal(healthy.activeLogin, 'alice-dev');
  assert.deepEqual(healthy.scopesMissing, []);
  assert.equal(healthy.hasCredentialHelper, true);

  // 2. Missing scopes -> warn with gh auth refresh command, zero fail
  const missingScopes = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ scopes: "'repo', 'read:user', 'user:email'" }),
  });
  const scopeCheck = missingScopes.checks.find(c => c.name === 'GitHub CLI session');
  assert.equal(scopeCheck.status, 'warn');
  assert.match(scopeCheck.detail, /gh auth refresh --hostname github\.com --scopes repo,workflow,read:user,user:email/);
  assert.equal(missingScopes.checks.some(c => c.status === 'fail'), false);

  // 3. Missing credential helper -> warn with gh auth setup-git; fallback credential.helper with gh -> pass
  const noHelper = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ ghHelper: '', globalHelper: 'manager-core\n' }),
  });
  const helperCheck = noHelper.checks.find(c => c.name === 'Git HTTPS credential helper');
  assert.equal(helperCheck.status, 'warn');
  assert.match(helperCheck.detail, /gh auth setup-git --hostname github\.com/);
  assert.equal(noHelper.checks.some(c => c.status === 'fail'), false);

  const globalGhHelper = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ ghHelper: '', globalHelper: '!/usr/bin/gh auth git-credential\n' }),
  });
  assert.equal(globalGhHelper.checks.find(c => c.name === 'Git HTTPS credential helper').status, 'pass');

  // 4. Mismatched global Git author (panel shows bob-builder, terminal commits as alice-dev) & missing author -> warn with npm run github
  const mismatched = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ login: 'bob-builder', gitName: 'Alice Developer', gitEmail: '10101+alice-dev@users.noreply.github.com' }),
  });
  const mismatchCheck = mismatched.checks.find(c => c.name === 'Global Git author');
  assert.equal(mismatchCheck.status, 'warn');
  assert.match(mismatchCheck.detail, /@bob-builder/);
  assert.match(mismatchCheck.detail, /npm run github/);
  assert.equal(mismatched.checks.some(c => c.status === 'fail'), false);

  const missingAuthor = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ gitName: '', gitEmail: '' }),
  });
  const missingAuthorCheck = missingAuthor.checks.find(c => c.name === 'Global Git author');
  assert.equal(missingAuthorCheck.status, 'warn');
  assert.match(missingAuthorCheck.detail, /npm run github/);

  // 5. Signed out & missing gh CLI -> warn (never fail!)
  const signedOut = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    run: makeMockRun({ signedIn: false }),
  });
  const sessionOut = signedOut.checks.find(c => c.name === 'GitHub CLI session');
  assert.equal(sessionOut.status, 'warn');
  assert.match(sessionOut.detail, /npm run github/);
  assert.equal(signedOut.checks.some(c => c.status === 'fail'), false);

  const noGh = checkGitHubDoctor(envPaths, {
    ...baseOpts,
    findGitHubCli: () => '',
    run: makeMockRun(),
  });
  assert.equal(noGh.checks.find(c => c.name === 'GitHub CLI (gh)').status, 'warn');
  assert.equal(noGh.checks.some(c => c.status === 'fail'), false);

  // 6. runDoctor with checkGitHubLive: true preserves github-account.json info check AND runs checkGitHubDoctor
  githubAuth.saveGitHubAccount(envPaths, {
    login: 'alice-dev',
    id: '10101',
    name: 'Alice Developer',
    email: '10101+alice-dev@users.noreply.github.com',
  });
  const doctorResult = runDoctor({
    customRoots: { userProfile: path.join(root, 'User'), gitBashPath: process.execPath },
    checkGitHubLive: true,
    skipExtensions: true,
    log() {},
    ...baseOpts,
    run: makeMockRun({ signedIn: false }),
  });
  assert.ok(doctorResult.checks.some(c => c.category === 'GitHub' && c.name === 'Last account confirmed by setup' && c.status === 'info'));
  assert.ok(doctorResult.checks.some(c => c.category === 'GitHub' && c.name === 'GitHub CLI session' && c.status === 'warn'));
  assert.equal(doctorResult.failures.some(c => c.category === 'GitHub'), false, 'GitHub warnings must never become Doctor failures');
});
