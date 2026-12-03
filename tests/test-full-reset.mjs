import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fullReset, resetTargets, CACHE_FOLDERS } = require('../lib/full-reset.js');

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t, { portable = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-full-reset-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const appData = path.join(home, 'AppData', 'Roaming');
  const ideRoot = path.join(home, 'Programs', 'Microsoft VS Code');
  const workstationDir = path.join(home, '.vscode-workstation');
  const portableData = portable ? path.join(ideRoot, 'data') : null;
  const userDataDir = portable ? path.join(portableData, 'user-data') : path.join(appData, 'Code');
  const extensionsDir = path.join(portableData || path.join(home, '.vscode'), 'extensions');
  const argvJson = path.join(portableData || path.join(home, '.vscode'), 'argv.json');
  const backupsDir = path.join(workstationDir, 'backups');
  const env = { userProfile: home, appData, ideRoot, workstationDir, portableData, userDataDir, extensionsDir, argvJson, backupsDir };
  const dataArea = portable ? 'portable/user-data' : 'appdata/Code';
  const extensionArea = portable ? 'portable' : 'home/.vscode';
  const entries = [
    [path.join(userDataDir, 'User/settings.json'), dataArea + '/User/settings.json', '{"personal":true}'],
    [path.join(userDataDir, 'User/keybindings.json'), dataArea + '/User/keybindings.json', '[]'],
    [path.join(userDataDir, 'User/snippets/mine.code-snippets'), dataArea + '/User/snippets/mine.code-snippets', '{}'],
    [path.join(userDataDir, 'User/profiles/Work/settings.json'), dataArea + '/User/profiles/Work/settings.json', '{}'],
    [path.join(userDataDir, 'User/globalStorage/state.vscdb'), dataArea + '/User/globalStorage/state.vscdb', 'sign-in and agent preferences'],
    [path.join(userDataDir, 'User/workspaceStorage/a/state.vscdb'), dataArea + '/User/workspaceStorage/a/state.vscdb', 'workspace'],
    [path.join(userDataDir, 'User/workspaceStorage/a/chatSessions/session.json'), dataArea + '/User/workspaceStorage/a/chatSessions/session.json', 'chat'],
    [path.join(userDataDir, 'User/prompts/lesson.instructions.md'), dataArea + '/User/prompts/lesson.instructions.md', 'personal instructions'],
    [path.join(userDataDir, 'User/prompts/my-agent.agent.md'), dataArea + '/User/prompts/my-agent.agent.md', 'personal agent'],
    [path.join(userDataDir, 'User/mcp.json'), dataArea + '/User/mcp.json', '{"servers":{"mine":{}}}'],
    [path.join(extensionsDir, 'foreign.ext-1.0.0/package.json'), extensionArea + '/extensions/foreign.ext-1.0.0/package.json', '{}'],
    [argvJson, extensionArea + '/argv.json', '{"locale":"en"}'],
    [path.join(workstationDir, 'config/skills/my-skill/SKILL.md'), 'workstation/config/skills/my-skill/SKILL.md', 'personal skill'],
    [path.join(workstationDir, 'config/rules/my-rule.md'), 'workstation/config/rules/my-rule.md', 'personal rule'],
    [path.join(workstationDir, 'scripts/custom-script.ps1'), 'workstation/scripts/custom-script.ps1', 'personal script'],
  ];
  const untouched = {
    [path.join(backupsDir, 'setup-backup-old/manifest.json')]: 'earlier backup',
    [path.join(ideRoot, 'Code.exe')]: 'binary',
    [path.join(ideRoot, 'resources/app/product.json')]: '{}',
    [path.join(appData, 'Code - Insiders/User/settings.json')]: '{"separate":true}',
    [path.join(appData, 'Code - Insiders/logs/example.log')]: 'other editor logs',
    [path.join(appData, 'GitHub CLI/hosts.yml')]: 'synthetic CLI account metadata',
    [path.join(home, '.vscode-shared/sharedStorage/state.vscdb')]: 'shared VS Code credentials',
    [path.join(home, 'projects/shop/.vscode/settings.json')]: '{"project":true}',
    [path.join(home, '.gitconfig')]: '[user]',
    [portable ? path.join(appData, 'Code/User/settings.json') : path.join(home, 'Portable Editor/data/user-data/User/settings.json')]: '{"inactive":true}',
  };
  for (const [file, , text] of entries) put(file, text);
  for (const [file, text] of Object.entries(untouched)) put(file, text);
  return { home, env, entries, untouched, dataArea };
}

for (const portable of [false, true]) {
  test(`Command 1 archives all personal data of the active ${portable ? 'portable' : 'installed'} VS Code profile`, t => {
    const { home, env, entries, untouched } = fixture(t, { portable });
    const preserved = {
      'config/workstation-setup/.env': 'synthetic configuration',
      'config/workstation-setup/default-repo.json': '{"url":"https://github.com/example/project.git"}',
      'config/workstation-setup/github-account.json': '{"login":"fixture"}',
    };
    for (const [name, value] of Object.entries(preserved)) put(path.join(env.workstationDir, name), value);
    const result = fullReset(env, { now: new Date('2026-11-07T10:20:30Z'), repoRoot: path.join(home, 'Downloads', 'vscode-workstation') });
    assert.equal(result.backup, path.join(env.backupsDir, 'full-reset-20261107T102030'));
    for (const [file, target, text] of entries) {
      assert.equal(fs.existsSync(file), false, 'original moved: ' + file);
      assert.equal(fs.readFileSync(path.join(result.backup, target), 'utf8'), text, 'backup retains: ' + target);
    }
    for (const [file, text] of Object.entries(untouched)) assert.equal(fs.readFileSync(file, 'utf8'), text, 'outside the active profile: ' + file);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.backup, 'manifest.json'), 'utf8'));
    assert.equal(manifest.state, 'complete');
    assert.deepEqual(manifest.items, result.items);
    assert.deepEqual(manifest.preservedPrivateFiles, Object.keys(preserved));
    for (const [name, value] of Object.entries(preserved)) {
      assert.equal(fs.readFileSync(path.join(env.workstationDir, name), 'utf8'), value);
      assert.equal(fs.readFileSync(path.join(result.backup, 'workstation', name), 'utf8'), value);
    }
    assert.deepEqual(fs.readdirSync(env.workstationDir).sort(), ['backups', 'config']);
  });

  test(`Command 1 keeps user files and prunes rebuildable caches of the ${portable ? 'portable' : 'installed'} profile`, t => {
    const { env, dataArea, untouched } = fixture(t, { portable });
    const profile = env.userDataDir;
    const caches = ['Cache/data_0', 'CachedData/abc/chrome.js', 'Code Cache/js/index', 'GPUCache/data_1', 'DawnGraphiteCache/data',
      'DawnWebGPUCache/data', 'CachedExtensionVSIXs/esbenp.prettier-vscode-11.0.0', 'CachedProfilesData/__default__/extensions.json',
      'logs/20261107T101010/main.log', 'Crashpad/reports/x.dmp', 'Service Worker/CacheStorage/x', 'blob_storage/x/y'];
    for (const relative of caches) put(path.join(profile, relative), 'rebuildable');
    const data = {
      'User/History/-1a2b/entries.json': 'local file history', 'User/workspaceStorage/b/state.vscdb': 'workspace state',
      'Backups/1700000000000/file/x': 'unsaved file', 'Local Storage/leveldb/000003.log': 'web storage',
      'Network/Cookies': 'cookies', 'Local State': 'encryption key', 'User/globalStorage/storage.json': 'global state',
    };
    for (const [relative, text] of Object.entries(data)) put(path.join(profile, relative), text);
    const preview = fullReset(env, { dryRun: true });
    const expectedCaches = [...new Set(caches.map(relative => relative.split('/')[0]))].sort();
    assert.deepEqual(preview.caches.map(item => path.relative(profile, item.from)).sort(), expectedCaches);
    assert.ok(fs.existsSync(path.join(profile, 'Cache/data_0')), 'a preview changes nothing');
    const result = fullReset(env, { now: new Date('2026-11-07T10:30:00Z') });
    const backup = path.join(result.backup, dataArea);
    for (const relative of caches) {
      assert.equal(fs.existsSync(path.join(profile, relative)), false, 'original cache moved: ' + relative);
      assert.equal(fs.existsSync(path.join(backup, relative.split('/')[0])), false, 'backed-up cache pruned: ' + relative);
    }
    for (const [file, text] of Object.entries(untouched)) assert.equal(fs.readFileSync(file, 'utf8'), text);
    for (const [relative, text] of Object.entries(data)) assert.equal(fs.readFileSync(path.join(backup, relative), 'utf8'), text, 'kept: ' + relative);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.backup, 'manifest.json'), 'utf8'));
    assert.equal(manifest.state, 'complete');
    assert.deepEqual(manifest.deletedCaches.sort(), result.deletedCaches.sort());
    assert.equal(result.deletedCaches.length, expectedCaches.length);
    assert.deepEqual(result.keptCaches, []);
    assert.ok(!CACHE_FOLDERS.some(name => /^(User|Backups|Local Storage|IndexedDB|Network|Local State)$/.test(name)), 'user data is never a cache');
  });
}

test('A failed move puts the caches back with everything else', t => {
  const { env } = fixture(t);
  const cache = path.join(env.userDataDir, 'GPUCache', 'data_0');
  put(cache, 'rebuildable');
  let calls = 0;
  const move = (from, to) => {
    if (++calls === 3) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.throws(() => fullReset(env, { move, now: new Date('2026-11-07T12:30:00Z') }), /Nothing was removed/);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'rebuildable');
});

test('A full reset preview changes nothing and a repeat on a new profile moves only what exists', t => {
  const { env, entries } = fixture(t);
  const preview = fullReset(env, { dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.items.map(item => path.basename(item.from)), ['Code', '.vscode', 'config', 'scripts']);
  for (const [file, , text] of entries) assert.equal(fs.readFileSync(file, 'utf8'), text);
  fullReset(env, { now: new Date('2026-11-07T10:00:00Z') });
  put(path.join(env.userDataDir, 'User/globalStorage/state.vscdb'), 'new profile');
  const again = fullReset(env, { now: new Date('2026-11-07T11:00:00Z') });
  assert.deepEqual(again.items.map(item => path.basename(item.from)), ['Code']);
  assert.deepEqual(resetTargets(env), []);
});

test('A folder in use stops the reset and puts every moved folder back', t => {
  const { env, entries } = fixture(t);
  let calls = 0;
  const move = (from, to) => {
    if (++calls === 4) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.throws(() => fullReset(env, { move, now: new Date('2026-11-07T12:00:00Z') }),
    /A program still uses it[\s\S]*Nothing was removed: every moved folder is back in place/);
  for (const [file, , text] of entries) assert.equal(fs.readFileSync(file, 'utf8'), text, 'restored: ' + file);
  const manifest = JSON.parse(fs.readFileSync(path.join(env.backupsDir, 'full-reset-20261107T120000', 'manifest.json'), 'utf8'));
  assert.equal(manifest.state, 'rolled-back');
});

test('A full reset refuses to move the editor or this setup itself', t => {
  const { env, home, entries } = fixture(t);
  const insideExtensions = path.join(home, '.vscode', 'Microsoft VS Code');
  assert.throws(() => fullReset({ ...env, ideRoot: insideExtensions }), /VS Code is inside .*Nothing was changed/);
  const insideWorkstation = path.join(env.workstationDir, 'config', '..workstation', 'setup');
  put(path.join(insideWorkstation, 'package.json'), '{}');
  assert.throws(() => fullReset(env, { repoRoot: insideWorkstation }), /this setup is inside .*Nothing was changed/);
  for (const [file, , text] of entries) assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('A full reset refuses to prune caches through a linked data folder', t => {
  const { env, home } = fixture(t);
  const linkedData = path.join(home, 'linked-data');
  fs.symlinkSync(env.userDataDir, linkedData, process.platform === 'win32' ? 'junction' : 'dir');
  const cache = path.join(env.userDataDir, 'Cache/data');
  put(cache, 'linked profile cache');
  assert.throws(() => fullReset({ ...env, userDataDir: linkedData }), /linked VS Code user data folder.*Nothing was changed/);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'linked profile cache');
  assert.deepEqual(fs.readdirSync(env.backupsDir), ['setup-backup-old']);
});
