import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const { collectPayload } = require('../lib/owned-files');
const { homeTemplate } = require('../lib/profile-settings');
const { runInstaller } = require('../lib/installer');
const { getEnvironmentPaths } = require('../lib/paths');
const { createBackup, restoreBackup } = require('../lib/backup');
const { runDoctor } = require('../lib/doctor');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-audit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'User with spaces');
  const gitBashPath = path.join(base, 'Git/bin/bash.exe');
  fs.mkdirSync(path.dirname(gitBashPath), { recursive: true }); fs.writeFileSync(gitBashPath, 'fixture');
  const customRoots = { userProfile: home, gitBashPath };
  const env = getEnvironmentPaths(customRoots);
  return { base, home, env, customRoots, install: () => runInstaller({ customRoots, skipExtensions: true, skipAgentBrowser: true, skipPermissions: true, log() {} }) };
}

test('MCP dependencies installed in the source checkout never enter the managed payload', t => {
  const f = fixture(t);
  const source = path.join(f.base, 'source');
  for (const dir of ['rules', 'skills', 'scripts', 'resources/mcp-runtime/node_modules/.bin']) fs.mkdirSync(path.join(source, dir), { recursive: true });
  for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, 'resources/mcp-runtime', name), path.join(source, 'resources/mcp-runtime', name));
  fs.writeFileSync(path.join(source, 'resources/mcp-runtime/node_modules/.bin/foreign'), 'dependency');
  const payload = collectPayload(source, 'test');
  assert.deepEqual(payload.map(item => item.key).sort(), ['mcp-runtime/package-lock.json', 'mcp-runtime/package.json']);
});

test('npm packaging excludes installed MCP dependencies while retaining their pinned manifests', t => {
  const f = fixture(t), source = path.join(f.base, 'npm-package');
  fs.mkdirSync(path.join(source, 'resources/mcp-runtime/node_modules/private-fixture'), { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), fs.readFileSync(path.join(root, 'package.json')));
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, 'resources/mcp-runtime', file), path.join(source, 'resources/mcp-runtime', file));
  fs.writeFileSync(path.join(source, 'resources/mcp-runtime/node_modules/private-fixture/index.js'), 'must not be packed');
  const npmCli = [process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    '/usr/share/nodejs/npm/bin/npm-cli.js'].find(file => file && fs.existsSync(file));
  assert.ok(npmCli, 'The required npm CLI must be available');
  const output = execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--cache', path.join(f.base, 'npm-cache')],
    { cwd: source, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
  const parsed = JSON.parse(output);
  const packInfo = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(Array.isArray(packInfo?.files), 'npm pack --dry-run --json must report packed files');
  const files = packInfo.files.map(file => file.path);
  assert.ok(!files.some(file => file.includes('node_modules/')), 'Nested dependency tree must not be included');
  for (const file of ['package.json', 'package-lock.json']) assert.ok(files.includes('resources/mcp-runtime/' + file));
});

test('Template substitution preserves literal dollar patterns and JSON escapes', () => {
  const env = { userProfile: 'C:/Users/A$&B', nodeExe: 'D:/Node $&/node.exe', gitBashPath: 'D:/Git $&/bash.exe' };
  const result = JSON.parse(homeTemplate(env, 'config/mcp/active.template.json'));
  const browser = result.servers['chrome-devtools-mcp'];
  assert.equal(browser.command, env.nodeExe);
  assert.equal(browser.args[0], env.userProfile + '/.vscode-workstation/config/mcp-runtime/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js');
  assert.equal(Object.hasOwn(result.servers, 'gsd'), false, 'GSD is not part of the managed MCP catalog');
  assert.equal(Object.hasOwn(result.servers, 'sequential-thinking'), false, 'sequential-thinking is retired in favor of native Antigravity reasoning');
  const quoted = JSON.parse(homeTemplate({ ...env, userProfile: '/tmp/User "quoted"' }, 'config/mcp/active.template.json'));
  assert.ok(quoted.servers['chrome-devtools-mcp'].args[0].startsWith('/tmp/User "quoted"/'));
});

test('Restoring a fresh-profile backup removes configuration files that were absent before install', t => {
  const f = fixture(t), installed = f.install();
  assert.equal(installed.success, true);
  const files = [f.env.settingsJson, f.env.keybindingsJson, f.env.argvJson, path.join(f.env.workstationDir, 'WORKSTATION.md'),
    f.env.mcpJson];
  for (const file of files) assert.equal(fs.existsSync(file), true, file);
  restoreBackup(installed.backupInfo.backupDir, f.env, { dryRun: true });
  for (const file of files) assert.equal(fs.existsSync(file), true, 'preview preserves ' + file);
  restoreBackup(installed.backupInfo.backupDir, f.env);
  for (const file of files) assert.equal(fs.existsSync(file), false, 'restore original absence: ' + file);
});

test('Backup rejects a linked skill inventory before copying private data', t => {
  const f = fixture(t), personal = path.join(f.base, 'personal');
  const outside = path.join(personal, 'skill-inventory.json');
  fs.mkdirSync(personal); fs.writeFileSync(outside, '{"private":true}');
  fs.mkdirSync(path.dirname(f.env.workstationConfigDir), { recursive: true });
  if (process.platform === 'win32') {
    fs.symlinkSync(personal, f.env.workstationConfigDir, 'junction');
    assert.equal(fs.lstatSync(f.env.workstationConfigDir).isSymbolicLink(), true);
    t.diagnostic('Actual Windows directory junction; no file-symlink privilege required');
  } else {
    fs.mkdirSync(f.env.workstationConfigDir);
    fs.symlinkSync(outside, path.join(f.env.workstationConfigDir, 'skill-inventory.json'));
  }
  assert.throws(() => createBackup(f.env), /Linked setup path/);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{"private":true}');
  assert.equal(fs.existsSync(f.env.backupsDir), false, 'Rejected linked input must not create a backup');
});

test('Restore rejects dangling destination links before writing any file', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.env.settingsJson), { recursive: true }); fs.writeFileSync(f.env.settingsJson, '{}');
  const backup = createBackup(f.env);
  fs.unlinkSync(f.env.settingsJson);
  const missing = path.join(f.base, 'missing-personal-directory');
  const outside = path.join(missing, 'settings.json');
  if (process.platform === 'win32') {
    fs.rmdirSync(path.dirname(f.env.settingsJson));
    fs.mkdirSync(missing);
    fs.symlinkSync(missing, path.dirname(f.env.settingsJson), 'junction');
    fs.rmdirSync(missing);
    assert.equal(fs.lstatSync(path.dirname(f.env.settingsJson)).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.dirname(f.env.settingsJson)), false, 'The actual junction target is absent');
    t.diagnostic('Actual dangling Windows directory junction; target remains absent');
  } else fs.symlinkSync(outside, f.env.settingsJson);
  assert.throws(() => restoreBackup(backup.backupDir, f.env), /Linked setup path/);
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fs.existsSync(missing), false, 'Restore must not recreate a linked private target');
});

function fakeInventory(f, entries) {
  const file = path.join(f.base, 'inventory.cjs');
  fs.writeFileSync(file, '#!' + process.execPath + '\nconsole.log(' + JSON.stringify(entries.map(e => e.id + '@' + (e.version || '9.0.0')).join('\n')) + ');\n');
  if (process.platform === 'win32') {
    const cmd = path.join(f.base, 'inventory.cmd'); fs.writeFileSync(cmd, '@chcp 65001>nul\r\n@"' + process.execPath + '" "' + file + '" %*\r\n'); return cmd;
  }
  fs.chmodSync(file, 0o755); return file;
}

test('Doctor fails missing required extensions and damaged installed MCP and payload', t => {
  const f = fixture(t);
  const catalog = require('../config/extensions.json');
  const healthyCli = fakeInventory(f, catalog);
  f.customRoots.cliPath = healthyCli;
  f.install();
  const healthy = runDoctor({ customRoots: { ...f.customRoots, cliPath: healthyCli }, log() {} });
  // Doctor also checks the operating system: off Windows (a cloud test run) that one check fails by design.
  const failures = healthy.failures.filter(check => process.platform === 'win32' || check.name !== 'Windows OS');
  assert.deepEqual(failures, [], 'An unchanged isolated installation must pass all applicable checks');
  assert.ok(healthy.checks.some(c => c.category === 'Payload' && c.status === 'pass'));
  const cliPath = fakeInventory(f, catalog.filter(e => e.id !== 'esbenp.prettier-vscode'));
  fs.unlinkSync(path.join(f.env.workstationConfigDir, 'workstation-unified/guides/design.md'));
  fs.writeFileSync(path.join(f.env.workstationSkillsDir, 'workstation-practice/SKILL.md'), 'broken');
  fs.writeFileSync(f.env.keybindingsJson, '[]');
  fs.writeFileSync(f.env.mcpJson, '{"servers":{}}');
  const result = runDoctor({ customRoots: { ...f.customRoots, cliPath }, log() {} });
  assert.ok(result.failures.some(c => c.category === 'Extensions' && c.name === 'esbenp.prettier-vscode (latest)'));
  assert.ok(result.failures.some(c => c.category === 'Payload'), 'Missing guide and altered skill must fail Doctor');
  assert.ok(result.failures.some(c => c.name === 'Managed keybindings'));
  assert.ok(result.failures.some(c => c.category === 'MCP' && c.name.includes('chrome-devtools-mcp launcher')));
});

test('Invalid source configuration stops before overwriting existing profile files', t => {
  const f = fixture(t), source = path.join(f.base, 'source');
  fs.cpSync(path.join(root, 'config'), path.join(source, 'config'), { recursive: true });
  fs.cpSync(path.join(root, 'rules'), path.join(source, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(source, 'skills'));
  fs.mkdirSync(path.join(source, 'scripts'));
  fs.writeFileSync(path.join(source, 'config/mcp/active.template.json'), '{broken');
  fs.mkdirSync(path.dirname(f.env.settingsJson), { recursive: true }); fs.writeFileSync(f.env.settingsJson, '{"personal":true}');
  assert.throws(() => runInstaller({ customRoots: f.customRoots, repoRoot: source, skipExtensions: true,
    skipAgentBrowser: true, skipPermissions: true, log() {} }), SyntaxError);
  assert.equal(fs.readFileSync(f.env.settingsJson, 'utf8'), '{"personal":true}');
  assert.equal(fs.existsSync(f.env.argvJson), false);
});

test('Backup restores nested personal rules and rejects untrusted absent-file targets', t => {
  const f = fixture(t), rule = path.join(f.env.workstationRulesDir, 'personal/team.md');
  fs.mkdirSync(path.dirname(rule), { recursive: true }); fs.writeFileSync(rule, 'original');
  const backup = createBackup(f.env);
  fs.writeFileSync(rule, 'edited');
  restoreBackup(backup.backupDir, f.env);
  assert.equal(fs.readFileSync(rule, 'utf8'), 'original');
  const manifestFile = path.join(backup.backupDir, 'backup-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.absent.push('../personal.txt'); fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(rule, 'preserve');
  assert.throws(() => restoreBackup(backup.backupDir, f.env), /Invalid absent-file/);
  assert.equal(fs.readFileSync(rule, 'utf8'), 'preserve');
});

test('A successful empty extension inventory is valid for a new IDE profile', t => {
  const f = fixture(t), cli = fakeInventory(f, []);
  const waits = [];
  assert.deepEqual(require('../lib/extensions').getInstalledExtensions(cli, { strict: true, sleep: ms => waits.push(ms) }), []);
  assert.deepEqual(waits, [500, 500]);
});

test('Gallery dry-run works without probing or launching an installed IDE', () => {
  const result = require('../lib/extensions').installGalleryExtensions(null,
    [{ id: 'esbenp.prettier-vscode', version: '11.0.0', source: 'gallery' }],
    { dryRun: true, log() {}, listInstalled() { throw new Error('Dry-run must not probe the IDE'); } });
  assert.deepEqual(result.failures, []);
});

test('GSD and obsolete agent workarounds are fully retired: no GSD runtime, sequential-thinking MCP or legacy verifier agent ship with setup', () => {
  for (const folder of ['resources/gsd-core', 'resources/hooks', 'resources/antigravity-runtime', 'resources/global-skills', 'agents']) {
    assert.equal(fs.existsSync(path.join(root, folder)), false, folder);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'skills')).filter(name => name.startsWith('gsd-')), []);
  assert.equal(fs.existsSync(path.join(root, 'config/hooks.json')), false);
  assert.equal(Object.hasOwn(require('../resources/mcp-runtime/package.json').dependencies, '@opengsd/gsd-core'), false);
  assert.equal(Object.hasOwn(require('../resources/mcp-runtime/package.json').dependencies, '@modelcontextprotocol/server-sequential-thinking'), false);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'resources/mcp-runtime/package-lock.json'), 'utf8'), /@opengsd|server-sequential-thinking/);
});

function panelFixture(t) {
  const f = fixture(t), repo = path.join(f.base, 'git repository');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main'); git('config', 'user.name', 'Audit'); git('config', 'user.email', 'audit@example.invalid');
  fs.writeFileSync(path.join(repo, '.env'), 'fixture=original'); git('add', '.'); git('commit', '-m', 'fixture');
  git('remote', 'add', 'origin', path.join(f.base, 'unused-remote.git'));
  const { GithubPanelProvider } = require('../extensions/git-branch-panel/src/panel-provider.js');
  const vscode = { env: { language: 'en' }, workspace: { workspaceFolders: [{ uri: { fsPath: repo } }] }, window: {
    showWarningMessage: async (_message, _options, button) => button,
  } };
  const messages = [], provider = new GithubPanelProvider(vscode, {}, undefined, { authentication: { async getSession() { return null; } } });
  provider.resolveWebviewView({ webview: { postMessage: message => messages.push(message), onDidReceiveMessage: () => ({ dispose() {} }) } });
  const notices = level => messages.filter(message => message.type === 'notice' && message.level === level).map(message => message.text);
  return { ...f, repo, git, messages, notices, send: message => provider.handleMessage(message) };
}

test('GitHub panel preserves porcelain status bytes and rejects secrets before staging', async t => {
  const f = panelFixture(t);
  fs.writeFileSync(path.join(f.repo, '.env'), 'fixture=changed');
  const { runGit } = require('../extensions/git-branch-panel/src/git-runner.js');
  assert.equal(await runGit(['status', '--porcelain', '-z'], f.repo, { raw: true }), ' M .env\0');
  await f.send({ command: 'commit', message: 'must not commit', files: ['.env'] });
  assert.match(f.notices('error')[0], /secret/);
  assert.equal(f.git('diff', '--cached', '--name-only'), '', 'Secret must not enter the index');
});

test('GitHub panel validates all deletion names and blocks deletion during merge', async t => {
  const f = panelFixture(t);
  f.git('branch', 'feature');
  await f.send({ command: 'deleteBranches', branches: ['--all'] });
  assert.match(f.notices('error')[0], /Invalid branch name/);
  fs.writeFileSync(path.join(f.repo, '.git/MERGE_HEAD'), f.git('rev-parse', 'HEAD'));
  await f.send({ command: 'deleteBranches', branches: ['feature'] });
  assert.match(f.notices('error')[1], /merge/);
  assert.ok(f.git('branch', '--list', 'feature').includes('feature'));
});

test('GitHub panel verifies local/remote deletion and reports a rejected remote deletion', async t => {
  const f = panelFixture(t), remote = path.join(f.base, 'unused-remote.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote], { stdio: 'ignore' });
  f.git('push', '-u', 'origin', 'main');
  f.git('branch', 'feature'); f.git('push', 'origin', 'feature');
  await f.send({ command: 'deleteBranches', branches: ['feature'] });
  assert.match(f.notices('ok')[0], /Deleted: feature/);
  assert.equal(f.git('branch', '--list', 'feature').trim(), '');
  assert.equal(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feature').trim(), '');
  f.git('branch', 'blocked'); f.git('push', 'origin', 'blocked');
  const hook = path.join(remote, 'hooks/pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho "unable to delete: audit rejection" >&2\nexit 1\n'); fs.chmodSync(hook, 0o755);
  f.messages.length = 0;
  await f.send({ command: 'deleteBranches', branches: ['blocked'] });
  assert.ok(f.notices('warn').some(text => text.includes('audit rejection')));
  assert.deepEqual(f.notices('ok'), []);
  assert.ok(f.git('ls-remote', '--heads', 'origin', 'refs/heads/blocked').includes('refs/heads/blocked'));
});
