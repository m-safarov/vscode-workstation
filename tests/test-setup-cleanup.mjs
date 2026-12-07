import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

// Backup rotation and download cleanup must preserve profiles, local source and user files.
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const { pruneBackups, PRUNED_KINDS } = require('../lib/backup');
const bootstrap = fs.readFileSync(path.join(root, 'scripts/bootstrap.ps1'), 'utf8');
const functionBody = name => {
  const start = bootstrap.indexOf('function ' + name);
  assert.ok(start >= 0, name + ' exists');
  return bootstrap.slice(start, bootstrap.indexOf('\n}\n', start));
};

test('pruneBackups keeps the newest automatic copies, protects the current backup and never touches user copies or other folders', t => {
  const backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-prune-'));
  t.after(() => fs.rmSync(backupsDir, { recursive: true, force: true }));
  const make = (name, minutesAgo) => {
    const dir = path.join(backupsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'file.txt'), name);
    const time = new Date(Date.now() - minutesAgo * 60000);
    fs.utimesSync(dir, time, time);
  };
  for (let i = 1; i <= 6; i++) make('full-reset-2026-0' + i, 60 - i);
  for (let i = 1; i <= 5; i++) make('setup-backup-pre-install-' + i, 50 - i);
  for (let i = 1; i <= 5; i++) make('setup-backup-manual-' + i, 40 - i);
  for (let i = 1; i <= 4; i++) make('retired-extensions-' + i, 30 - i);
  make('extension-stale-1', 5);
  make('personal-extension-maintenance-copy', 1);
  make('personal-permission-snapshot', 100);
  make('my-own-folder', 200);
  const protectedDir = path.join(backupsDir, 'setup-backup-pre-install-1');
  const result = pruneBackups({ backupsDir }, { protect: [protectedDir] });
  assert.equal(result.keep, 3);
  const left = fs.readdirSync(backupsDir).sort();
  assert.equal(left.filter(name => name.startsWith('full-reset-')).length, 6, 'the profiles command 1 moved away (chats, sign-in) are never pruned');
  assert.equal(left.filter(name => name.startsWith('setup-backup-manual-')).length, 5, 'backups the user made are never pruned');
  assert.deepEqual(left.filter(name => name.startsWith('setup-backup-pre-install-')),
    ['setup-backup-pre-install-1', 'setup-backup-pre-install-3', 'setup-backup-pre-install-4', 'setup-backup-pre-install-5'], 'the backup of this run is never removed');
  assert.deepEqual(left.filter(name => name.startsWith('retired-extensions-')), ['retired-extensions-2', 'retired-extensions-3', 'retired-extensions-4']);
  assert.ok(left.includes('extension-stale-1'));
  assert.ok(left.includes('personal-permission-snapshot'), 'unmanaged snapshots stay');
  assert.ok(left.includes('my-own-folder'), 'a folder the setup did not make stays');
  assert.ok(left.includes('personal-extension-maintenance-copy'), 'unknown names must never be matched as setup backups');
  assert.equal(pruneBackups({ backupsDir }, { keep: 1 }).keep, 1);
  assert.deepEqual(fs.readdirSync(backupsDir).filter(name => name.startsWith('setup-backup-pre-install-')), ['setup-backup-pre-install-5']);
  assert.equal(fs.readdirSync(backupsDir).filter(name => name.startsWith('full-reset-') || name.startsWith('setup-backup-manual-')).length, 11);
  assert.ok(!PRUNED_KINDS.some(kind => 'full-reset-x'.startsWith(kind) || 'setup-backup-manual-x'.startsWith(kind)), 'user copies are not a pruned kind');
  for (const invalid of [0, -1, 1.5, 'many']) assert.equal(pruneBackups({ backupsDir }, { keep: invalid }).keep, 3, 'invalid keep falls back to 3');
  assert.deepEqual(pruneBackups({ backupsDir: path.join(backupsDir, 'missing') }).removed, []);
  assert.ok(PRUNED_KINDS.every(kind => kind.endsWith('-')), 'kinds are prefixes');
});

test('A real install prunes old setup backups after it succeeds and a dry run prunes nothing', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-prune-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const customRoots = { userProfile: path.join(home, 'User'), gitBashPath: process.execPath };
  const env = require('../lib/paths').getEnvironmentPaths(customRoots);
  for (const kind of ['setup-backup-pre-install-old-', 'setup-backup-manual-old-']) {
    for (let i = 1; i <= 5; i++) {
      const dir = path.join(env.backupsDir, kind + i);
      fs.mkdirSync(dir, { recursive: true });
      const time = new Date(Date.now() - (60 - i) * 60000); fs.utimesSync(dir, time, time);
    }
  }
  const options = { customRoots, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
  const { runInstaller } = require('../lib/installer');
  assert.equal(runInstaller({ ...options, dryRun: true }).success, true);
  assert.equal(fs.readdirSync(env.backupsDir).filter(name => name.startsWith('setup-backup-pre-install-old-')).length, 5, 'a dry run removes nothing');
  const result = runInstaller(options);
  assert.equal(result.success, true, result.failures?.join('; '));
  const left = fs.readdirSync(env.backupsDir).filter(name => name.startsWith('setup-backup-pre-install-'));
  assert.equal(left.length, 3, 'three automatic setup backups stay: ' + left.join(', '));
  assert.ok(left.some(name => !name.startsWith('setup-backup-pre-install-old-')), 'the backup this run made is one of them');
  assert.equal(fs.readdirSync(env.backupsDir).filter(name => name.startsWith('setup-backup-manual-old-')).length, 5, 'manual backups stay');
});

test('The downloaded setup files are removed only after a successful run, only from the expected folder and never through a link', () => {
  const remove = functionBody('Remove-DownloadedSetup([string]$Base)');
  const recursiveDelete = remove.indexOf('Remove-Item -LiteralPath $fullBase -Recurse -Force');
  for (const guard of ["if ($LocalSource) { return '' }", '(Split-Path $fullBase -Leaf) -ne (Get-CacheName)', '[IO.FileAttributes]::ReparsePoint']) {
    const guardIndex = remove.indexOf(guard);
    assert.ok(guardIndex >= 0 && guardIndex < recursiveDelete, guard + ' must protect cleanup');
  }
  const run = functionBody('Invoke-Bootstrap');
  const doctor = run.indexOf("$doctor = Invoke-Logged 'doctor'");
  const failedDoctor = run.indexOf("if ($doctor.Code -ne 0) { Complete-Failure 'doctor' $doctor }");
  const cleanup = run.indexOf('$freed = Remove-DownloadedSetup $base');
  assert.ok(doctor >= 0 && failedDoctor > doctor && cleanup > failedDoctor, 'Doctor failure keeps the download and its diagnostics');
  assert.equal(run.split('Remove-DownloadedSetup $').length, 2, 'called once, on the success path');
});

test('Setup uses a normal VS Code close request, guarded interactive GitHub selector, and browser authorization', () => {
  assert.doesNotMatch(bootstrap, /ReadKey\(|\[Y\/N\]|\(Y\/N\)|\[1\] Keep|\[2\] Switch/i);
  const selector = functionBody('Select-GitHubAccountAction([psobject]$Identity)');
  const interactiveGuard = selector.indexOf('if (-not (Test-InteractiveHost)) { return \'keep\' }');
  const readHostCall = selector.indexOf('Read-Host');
  assert.ok(interactiveGuard >= 0 && readHostCall > interactiveGuard, 'Select-GitHubAccountAction must guard Read-Host with Test-InteractiveHost');
  assert.doesNotMatch(bootstrap.replace(selector, ''), /Read-Host/, 'Read-Host may appear only inside Select-GitHubAccountAction');
  const github = functionBody('Connect-GitHubOnce');
  assert.match(github, /\$env:GH_PROMPT_DISABLED = '1'/);
  assert.match(github, /auth login --hostname github\.com --git-protocol https --web/);
  const close = functionBody('Stop-Ide');
  assert.match(close, /\.CloseMainWindow\(\)/);
  assert.doesNotMatch(close, /Stop-Process|\.Kill\(/);
  assert.match(bootstrap, /'1 - Clean install \(profile backed up\)'/);
  assert.match(bootstrap, /'2 - Update'/);
  assert.equal(/[^\x00-\x7f]/.test(bootstrap), false, 'Windows PowerShell 5.1 needs an ASCII-only bootstrap');
});

test('The setup archive leaves out tests, docs and font sources but keeps everything an install reads', () => {
  // git archive leaves out a path when the path itself or one of its folders is export-ignore.
  const prefixes = file => file.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'));
  const attribute = file => execFileSync('git', ['check-attr', 'export-ignore', '--', ...prefixes(file)], { cwd: root, encoding: 'utf8' })
    .split('\n').some(line => line.endsWith(': set'));
  for (const file of ['tests/test-installer.mjs', 'docs/SETTINGS-GUIDE.md', '.github/workflows/native-windows-smoke.yml', 'services/x',
    'extensions/aster-appearance/media/open-ru.png', 'extensions/aster-appearance/fonts/firacode/OFL.txt', 'scripts/build-aster-guide.cjs',
    // The Aster build scripts need the color registry and the full media/fonts, which the archive leaves out.
    'scripts/build-aster.cjs', 'scripts/build-aster-icon.cjs', 'scripts/package-aster.cjs', 'scripts/aster-color-registry.json',
    // The panel packager borrows the zip writer of package-aster.cjs.
    'scripts/package-git-panel.cjs']) {
    assert.equal(attribute(file), true, file + ' is not downloaded by setup');
  }
  const catalog = require('../config/extensions.json');
  const bundles = ['aster-appearance', 'calm-typescript', 'git-branch-panel', 'workstation-stability'].flatMap(folder => {
    const dir = 'extensions/' + folder;
    const pkg = require(path.join(root, dir, 'package.json'));
    const id = pkg.publisher + '.' + pkg.name;
    assert.equal(catalog.find(item => item.id === id && item.source === 'local-vsix')?.version, pkg.version);
    const files = [dir + '/package.json', dir + '/' + folder + '-' + pkg.version + '.vsix'];
    if (folder === 'workstation-stability') return files; // The setup packager verifies it directly from the source package.
    const pin = require(path.join(root, dir, 'manifest.json'));
    assert.equal(pin.id, id);
    assert.equal(pkg.version, pin.version);
    return [...files, dir + '/manifest.json'];
  });
  for (const file of ['bin/workstation-setup.js', 'lib/installer.js', 'config/settings.json', 'config/extensions.json', 'scripts/bootstrap.ps1',
    'scripts/practice-engine.mjs', 'scripts/package-stability.cjs', 'scripts/vsix-zip.cjs',
    'scripts/install-gallery-extension.cjs', 'rules/WORKSTATION.template.md', 'resources/guides/design.md',
    'extensions/aster-appearance/fonts/jetbrainsmono/OFL.txt', 'package.json', ...bundles]) {
    assert.ok(fs.existsSync(path.join(root, file)), file + ' exists in the setup sources');
    assert.equal(attribute(file), false, file + ' must stay in the setup archive');
  }
  // Dev scripts never become part of the profile payload copied to the user.
  const { collectPayload } = require('../lib/owned-files');
  const scripts = collectPayload(root, 'Test').map(item => item.key).filter(key => key.startsWith('scripts/'));
  assert.deepEqual(scripts, ['scripts/practice-engine.mjs']);
});
