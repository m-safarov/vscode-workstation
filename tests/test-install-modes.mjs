import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runInstaller } = require('../lib/installer');
const { getEnvironmentPaths } = require('../lib/paths');
const { expectedSettings } = require('../lib/profile-settings');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-install-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const customRoots = { userProfile: path.join(root, 'Profile with spaces'), gitBashPath: process.execPath };
  const env = getEnvironmentPaths(customRoots);
  return { root, customRoots, env };
}
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}
function install(f, extra = {}) {
  const result = runInstaller({ customRoots: f.customRoots, skipAgentBrowser: true,
    skipFont: true, skipPermissions: true, log() {}, ...extra });
  assert.equal(result.success, true, result.failures.join('; '));
  return result;
}

test('Ordinary update preserves manually selected theme, font and AI preferences', t => {
  const f = fixture(t);
  install(f, { skipExtensions: true });
  const settings = JSON.parse(fs.readFileSync(f.env.settingsJson));
  settings['editor.fontSize'] = 37;
  settings['workbench.colorTheme'] = 'A personal theme';
  settings['editor.inlineSuggest.enabled'] = true;
  settings['personal.unmanaged.setting'] = 'RETAIN';
  const edited = JSON.stringify(settings);
  write(f.env.settingsJson, edited);
  const changed = install(f, { skipExtensions: true });
  assert.ok(changed.backupInfo, 'Replacing changed settings must retain the previous bytes');
  assert.equal(fs.readFileSync(path.join(changed.backupInfo.backupDir, 'settings.json'), 'utf8'), edited);
  const after = JSON.parse(fs.readFileSync(f.env.settingsJson));
  const expected = expectedSettings(f.env);
  assert.equal(after['editor.fontSize'], 37, 'Ordinary updates preserve the selected font size');
  assert.equal(after['workbench.colorTheme'], 'A personal theme');
  const checked = require('../lib/doctor').runDoctor({ customRoots: f.customRoots, log() {} });
  assert.equal(checked.checks.find(item => item.name === 'Managed editor settings').status, 'pass');
  assert.equal(after['editor.inlineSuggest.enabled'], true);
  assert.equal(after['personal.unmanaged.setting'], 'RETAIN');
});

test('README command 2 sets every profile value an older setup left behind and keeps the personal theme, fonts and own settings', t => {
  const f = fixture(t);
  install(f, { skipExtensions: true });
  const settings = JSON.parse(fs.readFileSync(f.env.settingsJson));
  Object.assign(settings, {
    // Values older setups wrote: command 2 must not keep them.
    'typescript.preferences.jsxAttributeCompletionStyle': 'braces', 'javascript.preferences.jsxAttributeCompletionStyle': 'braces',
    'editor.tabSize': 7, 'files.autoSave': 'off', 'editor.formatOnType': true,
    // The user's own appearance and settings outside the profile: command 2 must keep them.
    'workbench.colorTheme': 'Personal Light', 'editor.fontFamily': "'Geist Mono', monospace", 'terminal.integrated.fontFamily': "'Geist Mono', monospace",
    'editor.fontSize': 21, 'personal.unmanaged.setting': 'RETAIN',
  });
  write(f.env.settingsJson, JSON.stringify(settings));
  write(f.env.keybindingsJson, JSON.stringify([{ key: 'ctrl+alt+p', command: 'personal.command' }]));
  install(f, { skipExtensions: true, quietCompletion: true, applyProfile: true });
  const after = JSON.parse(fs.readFileSync(f.env.settingsJson));
  const managed = require('../config/settings.json');
  for (const key of ['typescript.preferences.jsxAttributeCompletionStyle', 'javascript.preferences.jsxAttributeCompletionStyle', 'editor.tabSize', 'editor.formatOnType']) {
    assert.deepEqual(after[key], managed[key], key + ' is set from the profile again');
  }
  assert.equal(after['files.autoSave'], 'afterDelay');
  assert.equal(after['workbench.colorTheme'], 'Personal Light');
  assert.equal(after['editor.fontFamily'], "'Geist Mono', monospace");
  assert.equal(after['terminal.integrated.fontFamily'], "'Geist Mono', monospace");
  assert.equal(after['editor.fontSize'], 21);
  assert.equal(after['personal.unmanaged.setting'], 'RETAIN');
  const bindings = JSON.parse(fs.readFileSync(f.env.keybindingsJson));
  assert.ok(bindings.some(binding => binding.command === 'personal.command'), 'personal shortcuts stay');
  for (const binding of require('../config/keybindings.json')) assert.ok(bindings.some(item => JSON.stringify(item) === JSON.stringify(binding)), 'profile shortcut ' + binding.key);
  // The editor helper re-applies this request in the active IDE profile: it must carry the personal values, not the profile's.
  const request = JSON.parse(fs.readFileSync(path.join(f.env.workstationConfigDir, 'workstation-setup/editor-profile.json')));
  assert.equal(request.settings['terminal.integrated.fontFamily'], "'Geist Mono', monospace");
  assert.equal(request.settings['editor.fontSize'], 21);
  assert.equal(request.settings['typescript.preferences.jsxAttributeCompletionStyle'], managed['typescript.preferences.jsxAttributeCompletionStyle']);
});

test('Default install and repeat preserve personal settings, security choices, shortcuts and exact backup', t => {
  const f = fixture(t);
  const original = {
    'editor.inlineSuggest.enabled': true, 'editor.tabSize': 7, 'files.autoSave': 'off',
    'editor.fontFamily': 'Personal Font', 'editor.fontSize': 23,
    'workbench.colorTheme': 'Personal Light', 'workbench.settings.applyToAllProfiles': ['personal.scope'],
    'workbench.colorCustomizations': { 'editor.background': '#112233' },
    'editor.tokenColorCustomizations': { textMateRules: [{ scope: 'keyword', settings: { foreground: '#445566' } }] },
    'security.workspace.trust.untrustedFiles': 'prompt',
    'chat.tools.terminal.autoApprove': { 'npm install': false, custom: true },
    'errorLens.excludeByMessage': ['personal exclusion'],
    '[typescript]': { 'editor.inlineSuggest.enabled': true, 'editor.tabSize': 7 },
    'unknown.plugin': { nested: ['keep'] }, 'tsMancho.personal': 'not-owned',
    'turboConsoleLog.quote': "'",
  };
  const bindings = [{ key: 'ctrl+space', command: 'personal.completion', when: 'editorTextFocus && !editorReadonly' }];
  const bytes = JSON.stringify(original);
  write(f.env.settingsJson, bytes); write(f.env.keybindingsJson, JSON.stringify(bindings));
  write(f.env.argvJson, JSON.stringify({ locale: 'en', personal: 'keep' }));
  const mcpFile = f.env.mcpJson;
  const personalConfig = { userSettings: { useAiCredits: false, personal: 'retain' } };
  write(mcpFile, JSON.stringify(personalConfig));
  const first = install(f, { skipExtensions: true });
  assert.equal(fs.readFileSync(path.join(first.backupInfo.backupDir, 'settings.json'), 'utf8'), bytes);
  for (let round = 0; round < 2; round++) {
    const settings = JSON.parse(fs.readFileSync(f.env.settingsJson));
    assert.equal(Object.hasOwn(settings, 'turboConsoleLog.quote'), false, 'removed Turbo Console Log settings are deleted');
    for (const [key, value] of Object.entries(original)) {
      if (['workbench.settings.applyToAllProfiles', 'workbench.colorCustomizations', '[typescript]', 'turboConsoleLog.quote'].includes(key)) continue;
      assert.deepEqual(settings[key], value, key);
    }
    const shared = settings['workbench.settings.applyToAllProfiles'];
    assert.ok(shared.includes('personal.scope'), 'personal sharing entry preserved');
    assert.ok(shared.includes('window.zoomLevel') && shared.includes('terminal.integrated.fontFamily'), 'managed sharing additions reach the upgrade');
    const customizations = settings['workbench.colorCustomizations'];
    assert.equal(customizations['editor.background'], '#112233', 'personal palette overlay preserved');
    assert.equal(customizations['errorLens.errorBackgroundLight'], '#00000000', 'managed transparent additions reach the upgrade');
    const typescriptBlock = settings['[typescript]'];
    assert.equal(typescriptBlock['editor.inlineSuggest.enabled'], true, 'personal language entry preserved');
    assert.equal(typescriptBlock['editor.tabSize'], 7, 'personal language tabSize preserved');
    assert.equal(typescriptBlock['editor.defaultFormatter'], 'esbenp.prettier-vscode', 'managed language additions reach the upgrade');
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpFile)).userSettings, personalConfig.userSettings);
    const plan = JSON.parse(fs.readFileSync(path.join(f.env.workstationConfigDir, 'workstation-setup/editor-profile.json')));
    assert.equal(Object.hasOwn(plan.settings, 'chat.tools.terminal.autoApprove'), false);
    assert.equal(Object.hasOwn(plan.settings, 'editor.inlineSuggest.enabled'), false);
    assert.equal(plan.locale, 'en');
    const argv = JSON.parse(fs.readFileSync(f.env.argvJson));
    assert.equal(argv.locale, 'en');
    assert.equal(argv.personal, 'keep');
    assert.ok(JSON.parse(fs.readFileSync(f.env.keybindingsJson)).some(item => JSON.stringify(item) === JSON.stringify(bindings[0])));
    install(f, { skipExtensions: true });
  }
});

test('Repeating installation verifies the same payload without another full backup or changed configuration writes', t => {
  const f = fixture(t);
  install(f, { skipExtensions: true });
  const watched = [f.env.settingsJson, f.env.keybindingsJson, f.env.argvJson,
    path.join(f.env.workstationDir, 'WORKSTATION.md'), f.env.mcpJson,
    path.join(f.env.workstationConfigDir, 'mcp-runtime/package-lock.json'),
    path.join(f.env.workstationSkillsDir, 'agent-browser/SKILL.md')];
  const oldTime = new Date('2020-01-01T00:00:00Z');
  for (const file of watched) fs.utimesSync(file, oldTime, oldTime);
  const before = watched.map(file => ({ bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }));
  const backups = fs.readdirSync(f.env.backupsDir).sort();
  const profileFile = path.join(f.env.workstationConfigDir, 'workstation-setup/editor-profile.json');
  const previousProfile = JSON.parse(fs.readFileSync(profileFile));
  for (let iteration = 0; iteration < 3; iteration++) {
    const repeat = install(f, { skipExtensions: true });
    assert.equal(repeat.backupInfo, null);
    assert.equal(repeat.payload.backup, null);
    assert.deepEqual(repeat.payload.changed, []);
    assert.deepEqual(fs.readdirSync(f.env.backupsDir).sort(), backups, 'An unchanged run must not grow the backup tree');
    assert.deepEqual(watched.map(file => ({ bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs })), before);
  }
  const latestProfile = JSON.parse(fs.readFileSync(profileFile));
  assert.equal(latestProfile.requestId, previousProfile.requestId, 'An identical setup keeps the previous verification request');
  assert.deepEqual({ ...latestProfile, requestId: previousProfile.requestId }, previousProfile);
});

test('A changed source instruction is backed up once, replaced in place and then repeats without another snapshot', t => {
  const f = fixture(t), repoRoot = path.resolve(import.meta.dirname, '..'), source = path.join(f.root, 'source');
  for (const name of ['config', 'rules', 'resources', 'skills', 'scripts', 'package.json']) {
    fs.cpSync(path.join(repoRoot, name), path.join(source, name), { recursive: true,
      filter: file => !file.split(path.sep).includes('node_modules') });
  }
  install(f, { skipExtensions: true, repoRoot: source });
  const instructions = path.join(f.env.workstationDir, 'WORKSTATION.md'), original = fs.readFileSync(instructions, 'utf8');
  const updated = original + '\nUpdated source revision for the repeat-install regression.\n';
  write(path.join(source, 'rules/WORKSTATION.template.md'), updated);
  const changed = install(f, { skipExtensions: true, repoRoot: source });
  assert.ok(changed.backupInfo);
  assert.equal(fs.readFileSync(path.join(changed.backupInfo.backupDir, 'WORKSTATION.md'), 'utf8'), original);
  assert.equal(fs.readFileSync(instructions, 'utf8'), updated);
  assert.equal(changed.payload.backup, null, 'The unchanged payload must not get another private copy');
  const backups = fs.readdirSync(f.env.backupsDir).sort();
  const repeated = install(f, { skipExtensions: true, repoRoot: source });
  assert.equal(repeated.backupInfo, null);
  assert.deepEqual(fs.readdirSync(f.env.backupsDir).sort(), backups);
  assert.equal(fs.readFileSync(instructions, 'utf8'), updated);
});

test('A profile edit made after planning is preserved instead of being overwritten by a repeat installation', t => {
  const f = fixture(t);
  install(f, { skipExtensions: true });
  const settings = JSON.parse(fs.readFileSync(f.env.settingsJson));
  settings['personal.edit.during.setup'] = 'PRESERVE';
  const edited = JSON.stringify(settings);
  let changed = false;
  assert.throws(() => install(f, { skipExtensions: true, log(line) {
    if (!changed && line.includes('[3/10] Configuring Editor Settings')) {
      write(f.env.settingsJson, edited);
      changed = true;
    }
  } }), /Profile file changed during installation.*existing changes preserved/);
  assert.equal(changed, true);
  assert.equal(fs.readFileSync(f.env.settingsJson, 'utf8'), edited);
});

test('Lite installation persists its requirements and retains an existing optional extension and project files', t => {
  const f = fixture(t);
  const existing = path.join(f.env.extensionsDir, 'foreign.optional-extension-1.46.0');
  const bytes = 'EXISTING OPTIONAL EXTENSION';
  write(path.join(existing, 'retained.txt'), bytes);
  write(path.join(f.env.extensionsDir, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'foreign.optional-extension' }, version: '1.46.0', relativeLocation: path.basename(existing) },
  ]));
  const projectFile = path.join(f.root, 'Existing project/src/App.tsx');
  write(projectFile, 'export const App = () => null;');
  install(f, { extensionProfile: 'lite' });
  assert.equal(fs.readFileSync(path.join(existing, 'retained.txt'), 'utf8'), bytes);
  const registered = JSON.parse(fs.readFileSync(path.join(f.env.extensionsDir, 'extensions.json')));
  assert.ok(registered.some(extension => extension.identifier.id === 'foreign.optional-extension'));
  assert.equal(fs.readFileSync(projectFile, 'utf8'), 'export const App = () => null;');
  const selected = JSON.parse(fs.readFileSync(path.join(f.env.workstationConfigDir, 'workstation-setup/install-options.json')));
  assert.equal(selected.extensionProfile, 'lite');
  const settings = JSON.parse(fs.readFileSync(f.env.settingsJson));
  assert.equal(settings['editor.inlineSuggest.enabled'], undefined);
  assert.equal(settings['typescript.suggest.autoImports'], true);
});
