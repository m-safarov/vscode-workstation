import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

// Setup 3.19 retired Jelly Cursor (its workbench.html patch caused the IDE's
// "installation is corrupt" warning), Oxc, Path/npm IntelliSense and Import Cost.
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const RETIRED = ['iranon.jelly-cursor', 'oxc.oxc-vscode', 'christian-kohler.path-intellisense', 'christian-kohler.npm-intellisense', 'wix.vscode-import-cost'];
const PREFIXES = ['jellyCursor.', 'oxc.', 'path-intellisense.', 'npm-intellisense.', 'importCost.', 'workstationStability.autoUpdate'];

test('Retired extensions leave the catalog, the profiles and the repository, and command 2 removes installed copies', () => {
  const catalog = readJson(path.join(root, 'config/extensions.json'));
  for (const id of RETIRED) assert.ok(!catalog.some(item => item.id === id), id + ' is not in the catalog');
  const profiles = JSON.stringify(readJson(path.join(root, 'config/extension-profiles.json')));
  for (const id of RETIRED) assert.ok(!profiles.includes(id), id + ' is not in an extension profile');
  const { RETIRED_EXTENSIONS } = require('../lib/extensions');
  for (const id of RETIRED) assert.equal(RETIRED_EXTENSIONS[id], true, id + ' is retired without a replacement');
  const tracked = execFileSync('git', ['ls-files', 'extensions/jelly-cursor', 'scripts/package-jelly-cursor.cjs',
    'extensions/workstation-stability/jelly-patch.cjs', 'extensions/workstation-stability/maintenance.cjs',
    'extensions/workstation-stability/gallery-updates.cjs'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(tracked, '', 'no retired source stays in the repository');
});

test('The managed profile holds no setting of a retired extension and no value that hid package auto-imports', () => {
  const settings = readJson(path.join(root, 'config/settings.json'));
  for (const key of Object.keys(settings)) assert.ok(!PREFIXES.some(prefix => key.startsWith(prefix)), key + ' belongs to a retired extension');
  assert.equal(settings['typescript.preferences.includePackageJsonAutoImports'], 'on');
  assert.equal(settings['typescript.suggest.paths'], true);
  assert.equal(settings['javascript.suggest.paths'], true);
  for (const key of ['typescript.preferences.autoImportFileExcludePatterns', 'javascript.preferences.autoImportFileExcludePatterns']) {
    // node_modules/<library>/dist/*.d.ts is where most libraries keep their types.
    for (const pattern of settings[key] ?? []) assert.ok(!/\*\*\/(dist|build|out)\/\*\*/.test(pattern), key + ' must not hide ' + pattern);
  }
  const nesting = JSON.stringify(settings['explorer.fileNesting.patterns'] ?? {});
  assert.ok(!nesting.includes('.oxlintrc'), 'Oxc config is no longer nested');
});

test('An update deletes values of retired extensions, moves retired managed values and keeps personal settings', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-upgrade-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const customRoots = { userProfile: path.join(home, 'User'), gitBashPath: process.execPath };
  const env = require('../lib/paths').getEnvironmentPaths(customRoots);
  const options = { customRoots, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
  assert.equal(require('../lib/installer').runInstaller(options).success, true);
  const current = readJson(env.settingsJson);
  Object.assign(current, { 'jellyCursor.glowEnabled': true, 'oxc.enable': true, 'path-intellisense.mappings': { '@': '${workspaceFolder}/src' },
    'npm-intellisense.importES6': true, 'importCost.bundleSizeDecoration': 'both', 'workstationStability.autoUpdateManagedExtensions': true,
    'typescript.preferences.includePackageJsonAutoImports': 'auto', 'typescript.suggest.paths': false, 'workbench.colorTheme': 'Visual Studio Dark',
    'personal.keep': 'exactly' });
  fs.writeFileSync(env.settingsJson, JSON.stringify(current, null, 3));
  assert.equal(require('../lib/installer').runInstaller(options).success, true);
  const after = readJson(env.settingsJson);
  for (const key of Object.keys(after)) assert.ok(!PREFIXES.some(prefix => key.startsWith(prefix)), key + ' is removed');
  assert.equal(after['typescript.preferences.includePackageJsonAutoImports'], 'on');
  assert.equal(after['typescript.suggest.paths'], true);
  assert.equal(after['workbench.colorTheme'], 'Aster One Dark Pro', 'the Aster 1.x base theme moves to the real Aster theme');
  assert.equal(after['personal.keep'], 'exactly');
});

test('A personal theme and a personal auto-import choice survive an update', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-personal-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const customRoots = { userProfile: path.join(home, 'User'), gitBashPath: process.execPath };
  const env = require('../lib/paths').getEnvironmentPaths(customRoots);
  const options = { customRoots, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
  assert.equal(require('../lib/installer').runInstaller(options).success, true);
  const current = readJson(env.settingsJson);
  Object.assign(current, { 'workbench.colorTheme': 'Aster Darcula', 'typescript.preferences.includePackageJsonAutoImports': 'off' });
  fs.writeFileSync(env.settingsJson, JSON.stringify(current, null, 3));
  assert.equal(require('../lib/installer').runInstaller(options).success, true);
  const after = readJson(env.settingsJson);
  assert.equal(after['workbench.colorTheme'], 'Aster Darcula');
  assert.equal(after['typescript.preferences.includePackageJsonAutoImports'], 'off');
});
