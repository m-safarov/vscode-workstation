import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const { runInstaller } = require('../lib/installer.js');
const { runDoctor } = require('../lib/doctor.js');
const { getEnvironmentPaths } = require('../lib/paths.js');
const { expectedSettings, homeTemplate } = require('../lib/profile-settings.js');
const { restoreBackup } = require('../lib/backup.js');
const { collectPayload, statePath } = require('../lib/owned-files.js');
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('MCP updates own launcher fields without discarding personal nested settings or foreign metadata', () => {
  const { updateMcpConfig } = require('../lib/installer.js');
  const current = { personal: true, servers: {
    managed: { command: 'old', args: ['old'], disabled: true, $typeName: 'legacy', timeout: 123,
      env: { PERSONAL: 'keep', API_TOKEN: 'private', OWNED: 'old' }, options: { personal: true, nested: { keep: 1 } } },
    foreign: { command: 'personal', $typeName: 'foreign-metadata', args: ['untouched'] },
  } };
  const original = structuredClone(current);
  const template = { servers: { managed: { command: 'new', args: ['new'], disabled: false,
    env: { API_TOKEN: 'placeholder', OWNED: 'new' }, options: { nested: { managed: 2 } } } } };
  const updated = updateMcpConfig(current, template);
  assert.deepEqual(current, original);
  assert.deepEqual(updated.servers.managed, { command: 'new', args: ['new'], disabled: true, timeout: 123,
    env: { PERSONAL: 'keep', API_TOKEN: 'private', OWNED: 'new' }, options: { personal: true, nested: { keep: 1, managed: 2 } } });
  assert.deepEqual(updated.servers.foreign, original.servers.foreign);
  assert.deepEqual(updateMcpConfig(updated, template), updated);
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-current-'));
  t.after(() => {
    const resolved = path.resolve(base);
    const tempRoot = path.resolve(os.tmpdir()) + path.sep;
    if (!resolved.startsWith(tempRoot) || !path.basename(resolved).startsWith('workstation-current-')) throw new Error('Unsafe fixture cleanup path');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const userProfile = path.join(base, 'User Profile With Spaces');
  const gitBashPath = path.join(base, 'Git/bin/bash.exe');
  put(gitBashPath, 'fixture only');
  const customRoots = { userProfile, appData: path.join(userProfile, 'AppData/Roaming'), localAppData: path.join(userProfile, 'AppData/Local'), gitBashPath };
  return { base, customRoots, env: getEnvironmentPaths(customRoots) };
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function put(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }

test('Update preview matches the applied settings and preserves the personal theme and caret', t => {
  const { customRoots, env } = fixture(t);
  const before = { 'workbench.colorTheme': 'Aster Tokyo Night Light', 'editor.cursorBlinking': 'phase',
    'editor.cursorSmoothCaretAnimation': 'on', 'editor.cursorStyle': 'line', 'editor.cursorWidth': 4,
    'terminal.integrated.cursorStyle': 'underline', 'files.autoSave': 'off', 'personal.note': 'fixture-private-value' };
  const bytes = JSON.stringify(before, null, 2) + '\n';
  put(env.settingsJson, bytes);
  const options = { customRoots, repoRoot, applyProfile: true, quietCompletion: true,
    skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
  const preview = runInstaller({ ...options, dryRun: true });
  assert.equal(preview.success, true, preview.failures.join(', '));
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(env.userSettingsDir), [path.basename(env.settingsJson)]);
  assert.equal(fs.existsSync(env.backupsDir), false);
  assert.ok(!JSON.stringify(preview.preview).includes(before['personal.note']));
  const applied = runInstaller(options);
  assert.equal(applied.success, true, applied.failures.join(', '));
  const after = readJson(env.settingsJson);
  const changed = Object.keys({ ...before, ...after }).filter(key => !isDeepStrictEqual(before[key], after[key])).sort();
  assert.deepEqual(preview.preview.settings, changed);
  assert.ok(changed.includes('files.autoSave'));
  for (const key of Object.keys(before).filter(key => key !== 'files.autoSave')) assert.deepEqual(after[key], before[key], key);
  put(env.settingsJson, JSON.stringify({ ...after, 'editor.cursorBlinking': 'blink', 'editor.cursorWidth': 3 }));
  const check = runDoctor({ customRoots, log() {} }).checks.find(item => item.name === 'Managed editor settings');
  assert.equal(check.status, 'pass', check.detail);
});

test('Lite preview reads registered versions, lists retirements and preserves the extension index', t => {
  const { customRoots, env } = fixture(t);
  const panel = require('../extensions/git-branch-panel/package.json');
  const index = path.join(env.extensionsDir, 'extensions.json');
  const registrations = [
    { identifier: { id: 'Workstation.Git-Branch-Panel' }, version: '1.14.0' },
    { identifier: { id: 'esbenp.prettier-vscode' }, version: '12.0.0' },
    { identifier: { id: 'wix.vscode-import-cost' }, version: '3.0.0' },
  ];
  const bytes = JSON.stringify(registrations);
  put(index, bytes);
  const result = runInstaller({ customRoots, repoRoot, extensionProfile: 'lite', dryRun: true,
    skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} });
  assert.equal(result.success, true, result.failures.join(', '));
  const packages = result.preview.extensions;
  assert.deepEqual(packages.map(item => item.id).sort(), [...require('../config/extension-profiles.json').lite.include].sort());
  assert.deepEqual(packages.find(item => item.id === 'workstation.git-branch-panel'),
    { id: 'workstation.git-branch-panel', action: 'change version', from: '1.14.0', to: panel.version });
  assert.equal(packages.find(item => item.id === 'esbenp.prettier-vscode').action, 'check Marketplace');
  assert.deepEqual(result.preview.retire, ['wix.vscode-import-cost']);
  assert.equal(fs.readFileSync(index, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(env.extensionsDir), ['extensions.json']);
});

test('Doctor requires a real registration for each latest extension', t => {
  const { base, customRoots } = fixture(t);
  const cli = path.join(base, process.platform === 'win32' ? 'inventory.cmd' : 'inventory');
  const catalog = readJson(path.join(repoRoot, 'config/extensions.json'));
  for (const missing of [[], ['oxc.oxc-vscode']]) {
    const inventory = catalog.filter(ext => !missing.includes(ext.id)).map(ext => ext.id + '@' + (ext.version || '9.0.0'));
    put(cli, process.platform === 'win32' ? '@echo off\r\n' + inventory.map(line => 'echo ' + line).join('\r\n') + '\r\n'
      : '#!' + process.execPath + '\nconsole.log(' + JSON.stringify(inventory.join('\n')) + ');\n');
    if (process.platform !== 'win32') fs.chmodSync(cli, 0o755);
    const result = runDoctor({ customRoots: { ...customRoots, cliPath: cli }, log() {} });
    for (const ext of catalog.filter(ext => ext.trackLatest)) {
      assert.equal(result.checks.find(check => check.name === ext.id + ' (latest)').status, missing.includes(ext.id) ? 'fail' : 'pass', ext.id);
    }
  }
});

test('Invalid destination JSON stops before any current-profile file is written', t => {
  const { customRoots, env } = fixture(t);
  put(env.settingsJson, '{"keep":true}');
  put(env.keybindingsJson, '{broken');
  assert.throws(() => runInstaller({ customRoots, skipExtensions: true, repoRoot, log() {} }), /JSONC parse error/);
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), '{"keep":true}');
  assert.equal(fs.existsSync(path.join(env.workstationDir, 'WORKSTATION.md')), false);
});

function profileJsonFiles(env) {
  return [
    [env.settingsJson, 'settings.json'],
    [env.keybindingsJson, 'keybindings.json'],
    [env.argvJson, 'argv.json'],
    [env.mcpJson, 'mcp.json'],
  ];
}

test('Full install accepts empty optional profile JSON and backs up the exact original bytes', t => {
  const { customRoots, env } = fixture(t);
  const files = profileJsonFiles(env).map(([target, backup], index) => [target, backup, ['', ' \r\n', '\uFEFF \r\n'][index % 3]]);
  for (const [target, , bytes] of files) put(target, bytes);
  const result = runInstaller({ customRoots, repoRoot,
    skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} });
  assert.equal(result.success, true, result.failures.join('; '));
  for (const [target, backup, bytes] of files) {
    assert.equal(fs.readFileSync(path.join(result.backupInfo.backupDir, backup), 'utf8'), bytes);
    assert.ok(readJson(target), 'Installer must replace the empty config with valid JSON: ' + target);
  }
  assert.deepEqual(readJson(env.settingsJson), expectedSettings(env, repoRoot));
  assert.ok(readJson(env.mcpJson).servers['chrome-devtools-mcp']);
  assert.ok(readJson(path.join(env.extensionsDir, 'extensions.json')).some(item => item.identifier?.id === 'workstation.calm-typescript'));
  assert.ok(fs.existsSync(path.join(env.extensionsDir, 'workstation.stability-helper-' + require('../extensions/workstation-stability/package.json').version, 'profile.cjs')));
  assert.ok(fs.existsSync(path.join(env.extensionsDir, 'workstation.git-branch-panel-' + require('../extensions/git-branch-panel/package.json').version, 'extension.js')));
  assert.equal(runDoctor({ customRoots, log() {} }).checks.find(item => item.name === 'Managed editor settings').status, 'pass');
  restoreBackup(result.backupInfo.backupDir, env);
  assert.equal(fs.existsSync(path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json')), false);
  for (const [target, , bytes] of files) assert.equal(fs.readFileSync(target, 'utf8'), bytes);
});

for (let index = 0; index < 4; index++) {
  test('Truncated profile JSON reports its exact path and leaves the profile untouched: destination ' + (index + 1), t => {
    const { customRoots, env } = fixture(t);
    const [target] = profileJsonFiles(env)[index];
    const bytes = '{"localToken":"PRIVATE_FIXTURE_VALUE"';
    put(target, bytes);
    const untouched = path.join(env.workstationDir, 'WORKSTATION.md');
    put(untouched, 'Existing instructions');
    assert.throws(() => runInstaller({ customRoots, repoRoot, skipExtensions: true, log() {} }), error => {
      assert.ok(error.message.includes(target), 'Must identify the broken file, not just JSON input');
      assert.ok(!error.message.includes('PRIVATE_FIXTURE_VALUE'), 'Do not include config contents in errors');
      return true;
    });
    assert.equal(fs.readFileSync(target, 'utf8'), bytes);
    assert.equal(fs.readFileSync(untouched, 'utf8'), 'Existing instructions');
    assert.equal(fs.existsSync(env.backupsDir), false);
    assert.equal(fs.existsSync(path.join(env.workstationScriptsDir, 'runtime-health.mjs')), false);
  });
}

test('Empty ownership registry is not treated as a fresh install and reports the registry path', t => {
  const { customRoots, env } = fixture(t);
  const registry = statePath(env);
  put(registry, '');
  put(env.settingsJson, '{"personal":true}');
  assert.throws(() => runInstaller({ customRoots, repoRoot, log() {} }), error => {
    assert.ok(error.message.includes(registry));
    return true;
  });
  assert.equal(fs.readFileSync(registry, 'utf8'), '');
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), '{"personal":true}');
});

test('Invalid configuration error includes its path without exposing private JSON values', t => {
  const { customRoots, env } = fixture(t);
  const target = env.mcpJson;
  put(target, 'PRIVATE_FIXTURE_TOKEN');
  assert.throws(() => runInstaller({ customRoots, repoRoot, log() {} }), error => {
    assert.ok(error.message.includes(target));
    assert.ok(!error.message.includes('PRIVATE_FIXTURE_TOKEN'));
    return true;
  });
  assert.equal(fs.readFileSync(target, 'utf8'), 'PRIVATE_FIXTURE_TOKEN');
});

test('Repository declares the exact current settings, rules, guides and four local extensions', () => {
  const settings = readJson(path.join(repoRoot, 'config/settings.json'));
  for (const [key, value] of [['workbench.startupEditor', 'none'], ['extensions.ignoreRecommendations', true], ['telemetry.telemetryLevel', 'off'],
    ['search.followSymlinks', false], ['workbench.enableExperiments', false]]) assert.equal(settings[key], value, key);
  for (const key of ['accessibility.voice.autoSynthesize', 'accessibility.voice.keywordActivation', 'accessibility.voice.speechTimeout']) {
    assert.equal(Object.hasOwn(settings, key), false, key + ' is not a setting of this IDE');
    assert.equal(require('../lib/profile-settings').isRetiredSetting(key), true, key + ' leaves existing profiles');
  }
  assert.equal(settings['window.zoomLevel'], 0);
  assert.equal(settings['editor.wordBasedSuggestions'], 'off');
  assert.equal(settings['editor.suggest.showKeywords'], true);
  assert.equal(settings['editor.suggest.showVariables'], true);
  assert.equal(settings['typescript.suggest.autoImports'], true);
  assert.equal(settings['javascript.suggest.autoImports'], true);
  assert.equal(settings['chat.disableAIFeatures'], true);
  assert.equal(settings['window.commandCenter'], false);
  assert.equal(settings['chat.tools.terminal.autoApprove'], undefined);
  assert.deepEqual(fs.readdirSync(path.join(repoRoot, 'rules')).sort(), [
    'WORKSTATION.template.md', 'workstation-unified-design.template.md', 'workstation-unified-full-stack.template.md',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(repoRoot, 'resources/guides')).sort(), ['design.md', 'full-stack.md']);
  const extensions = readJson(path.join(repoRoot, 'config/extensions.json'));
  assert.equal(extensions.length, 22);
  assert.equal(new Set(extensions.map(item => item.id.toLowerCase())).size, extensions.length);
  assert.equal(extensions.filter(item => item.source === 'gallery').length, 18);
  assert.ok(!extensions.some(item => /turbo-console-log|auto-rename-tag|mikestead\.dotenv|html-end-tag-labels/i.test(item.id)), 'Turbo Console Log, Auto Rename Tag, DotENV and HTML End Tag Labels are removed');
  assert.equal(require('../lib/extensions').RETIRED_EXTENSIONS['mikestead.dotenv'], true, 'mikestead.dotenv is retired in favor of built-in dotenv');
  assert.equal(require('../lib/extensions').RETIRED_EXTENSIONS['anteprimorac.html-end-tag-labels'], true, 'anteprimorac.html-end-tag-labels is retired');
  for (const id of ['yoavbls.pretty-ts-errors', 'dbaeumer.vscode-eslint', 'ms-vscode.live-server', 'vitest.explorer', 'Prisma.prisma', 'redhat.vscode-yaml']) {
    assert.ok(extensions.some(item => item.id === id && item.source === 'gallery' && item.trackLatest === true && item.category && item.description), id);
  }
  assert.deepEqual(extensions.filter(item => item.optional), [], 'every catalog extension is installed');
  assert.deepEqual(extensions.filter(item => item.source === 'local-vsix').map(item => item.id).sort(), [
    'workstation.aster-appearance', 'workstation.calm-typescript', 'workstation.git-branch-panel', 'workstation.stability-helper',
  ]);
  const tsRoot = path.join(repoRoot, 'extensions/calm-typescript');
  const tsPkg = readJson(path.join(tsRoot, 'package.json'));
  const manifest = readJson(path.join(tsRoot, 'manifest.json'));
  assert.equal(manifest.id, 'workstation.calm-typescript');
  assert.equal(manifest.version, tsPkg.version);
  assert.ok(fs.readdirSync(tsRoot).includes('calm-typescript-' + manifest.version + '.vsix'));
  assert.equal(sha256(path.join(tsRoot, 'calm-typescript-' + manifest.version + '.vsix')), manifest.vsixSha256);
  assert.equal(extensions.find(item => item.id === manifest.id).version, manifest.version);
  for (const [directory, id] of [
    ['workstation-stability', 'workstation.stability-helper'],
    ['git-branch-panel', 'workstation.git-branch-panel'],
  ]) {
    const manifest = readJson(path.join(repoRoot, 'extensions', directory, 'package.json'));
    assert.equal(manifest.publisher + '.' + manifest.name, id);
    assert.equal(extensions.find(item => item.id === id).version, manifest.version);
  }
});

test('Payload discovers a new skill, rule and script without changing installer code', t => {
  const { base } = fixture(t);
  const source = path.join(base, 'source');
  put(path.join(source, 'rules/future-demo.template.md'), '---\ntrigger: always_on\n---\nCurrent rule.\n');
  put(path.join(source, 'skills/future-demo/SKILL.md'), '---\nname: future-demo\n---\nCurrent skill.\n');
  put(path.join(source, 'scripts/future-demo.mjs'), 'export const current = true;\n');
  for (const name of ['agents', 'resources/guides', 'config/unknown-folder']) fs.mkdirSync(path.join(source, name), { recursive: true });
  const payload = collectPayload(source, 'Шеф');
  assert.deepEqual(payload.map(item => item.key).sort(), [
    'rules/future-demo.md', 'scripts/future-demo.mjs', 'skills/future-demo/SKILL.md',
  ]);
});

test('One isolated full install applies managed settings, keeps personal keys and exercises all four bundled packages', t => {
  const { customRoots, env } = fixture(t);
  put(env.settingsJson, JSON.stringify({ 'user.customSetting': 'KEEP', 'editor.fontSize': 12 }));
  for (const file of [env.mcpJson]) {
    put(file, JSON.stringify({ servers: { 'docker-mcp': { command: 'docker' },
      'github-mcp-server': { command: 'docker', env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'PRIVATE_FIXTURE_VALUE' } },
      personal: { command: 'custom', env: { API_TOKEN: 'KEEP_PRIVATE_FIXTURE_VALUE' } } } }));
  }
  const staleTs = path.join(env.extensionsDir, 'workstation.calm-typescript-1.1.0');
  put(path.join(staleTs, 'old.txt'), 'old package');
  put(path.join(staleTs, 'package.json'), JSON.stringify({ publisher: 'workstation', name: 'calm-typescript', version: '1.1.0' }));
  const options = { customRoots, repoRoot, skipAgentBrowser: true, skipPermissions: true, log() {} };
  const preview = runInstaller({ ...options, dryRun: true });
  assert.equal(preview.success, true);
  assert.equal(fs.existsSync(path.join(env.workstationDir, 'WORKSTATION.md')), false);
  const result = runInstaller(options);
  assert.equal(result.success, true, result.failures.join('; '));

  const expected = expectedSettings(env, repoRoot);
  const installed = readJson(env.settingsJson);
  assert.deepEqual(installed, { ...expected, 'user.customSetting': 'KEEP', 'editor.fontSize': 12 });
  const plan = readJson(path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json'));
  assert.deepEqual(plan.settings, { ...expected, 'editor.fontSize': 12 });
  assert.equal(plan.locale, 'ru');
  assert.equal(readJson(env.argvJson).locale, 'ru');
  for (const file of [env.mcpJson]) {
    const servers = readJson(file).servers;
    assert.deepEqual(servers['docker-mcp'], { command: 'docker' });
    assert.deepEqual(servers['github-mcp-server'], { command: 'docker', env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'PRIVATE_FIXTURE_VALUE' } });
    assert.equal(servers.personal.env.API_TOKEN, 'KEEP_PRIVATE_FIXTURE_VALUE');
  }
  assert.equal(readJson(path.join(result.backupInfo.backupDir, 'mcp.json')).servers['github-mcp-server'].env.GITHUB_PERSONAL_ACCESS_TOKEN, 'PRIVATE_FIXTURE_VALUE');
  assert.equal(installed['user.customSetting'], 'KEEP');
  assert.equal(installed['terminal.integrated.profiles.windows']['Git Bash'].path, env.gitBashPath);
  assert.doesNotMatch(JSON.stringify(installed), /\$\{(?:GIT_BASH_PATH|ANTIGRAVITY_WORKBENCH_HTML)\}/);
  assert.equal(fs.readFileSync(path.join(env.workstationDir, 'WORKSTATION.md'), 'utf8'), fs.readFileSync(path.join(repoRoot, 'rules/WORKSTATION.template.md'), 'utf8'));
  for (const name of ['workstation-unified-design', 'workstation-unified-full-stack']) {
    assert.equal(fs.readFileSync(path.join(env.workstationRulesDir, name + '.md'), 'utf8'), fs.readFileSync(path.join(repoRoot, 'rules', name + '.template.md'), 'utf8'));
  }
  assert.deepEqual(fs.readdirSync(env.workstationRulesDir).sort(), ['workstation-unified-design.md', 'workstation-unified-full-stack.md']);
  for (const name of ['design.md', 'full-stack.md']) {
    assert.equal(fs.readFileSync(path.join(env.workstationConfigDir, 'workstation-unified/guides', name), 'utf8'), fs.readFileSync(path.join(repoRoot, 'resources/guides', name), 'utf8'));
  }
  assert.equal(readJson(env.mcpJson).servers['chrome-devtools-mcp'].type, 'stdio');
  const bundledSkills = readJson(path.join(repoRoot, 'config/skill-inventory.json')).skills;
  assert.deepEqual(readJson(path.join(env.workstationConfigDir, 'skill-inventory.json')).skills, bundledSkills);
  for (const skill of bundledSkills) assert.ok(fs.existsSync(path.join(env.workstationSkillsDir, skill, 'SKILL.md')), skill);
  assert.equal(collectPayload(repoRoot, 'Шеф').some(item => /^(global-skills|antigravity-runtime|gsd-core|hooks|agents)\//.test(item.key)), false, 'GSD runtime and legacy verifier agent are retired');
  for (const name of ['package.json', 'package-lock.json']) {
    assert.ok(fs.readFileSync(path.join(env.workstationConfigDir, 'mcp-runtime', name)).equals(fs.readFileSync(path.join(repoRoot, 'resources/mcp-runtime', name))), name);
  }
  const mcpConfig = readJson(env.mcpJson);
  assert.equal(Object.hasOwn(mcpConfig.servers, 'gsd'), false);
  assert.equal(Object.hasOwn(mcpConfig.servers, 'sequential-thinking'), false);
  for (const name of ['chrome-devtools-mcp']) {
    assert.equal(mcpConfig.servers[name].command, process.execPath.replace(/\\/g, '/'));
    assert.ok(mcpConfig.servers[name].args[0].startsWith(env.userProfile.replace(/\\/g, '/') + '/.vscode-workstation/config/mcp-runtime/'));
    assert.doesNotMatch(JSON.stringify(mcpConfig.servers[name]), /\$\{(?:USER_HOME|NODE_EXE)\}/);
  }

  const index = readJson(path.join(env.extensionsDir, 'extensions.json'));
  const calmVersion = readJson(path.join(repoRoot, 'extensions/calm-typescript/package.json')).version;
  const tsEntry = index.find(item => item.identifier?.id === 'workstation.calm-typescript' && item.version === calmVersion);
  assert.ok(tsEntry, 'Calm TypeScript must be registered in isolated extension index');
  const tsBundle = path.join(env.extensionsDir, tsEntry.relativeLocation, 'dist/extension.cjs');
  assert.ok(fs.existsSync(tsBundle));
  const tsManifest = readJson(path.join(repoRoot, 'extensions/calm-typescript/manifest.json'));
  assert.equal(sha256(tsBundle), tsManifest.extensionBundleSha256);
  assert.equal(fs.existsSync(staleTs), false, 'Unregistered Calm TypeScript 1.1.0 directory must be archived');
  const staleBackups = fs.readdirSync(env.backupsDir).filter(name => name.startsWith('calm-typescript-stale-'));
  assert.ok(staleBackups.some(name => fs.existsSync(path.join(env.backupsDir, name, 'workstation.calm-typescript-1.1.0', 'old.txt'))));
  for (const [directory, id, version, required] of [
    ['workstation-stability', 'workstation.stability-helper', require('../extensions/workstation-stability/package.json').version, 'profile.cjs'],
    ['git-branch-panel', 'workstation.git-branch-panel', require('../extensions/git-branch-panel/package.json').version, 'extension.js'],
  ]) {
    const target = path.join(env.extensionsDir, id + '-' + version, required);
    assert.ok(fs.existsSync(target), `Bundled ${id}@${version} missing ${required}`);
    assert.equal(sha256(target), sha256(path.join(repoRoot, 'extensions', directory, required)));
  }
  const doctor = runDoctor({ customRoots, log() {} });
  assert.equal(doctor.checks.find(item => item.name === 'Managed editor settings').status, 'pass');
  for (const name of ['Antigravity runtime scripts', 'Additional Android skill locations', 'GSD profile and installation manifests']) {
    assert.equal(doctor.checks.some(item => item.name === name), false, name + ' is no longer checked');
  }

  const watched = [env.settingsJson, path.join(env.workstationDir, 'WORKSTATION.md'), path.join(env.workstationRulesDir, 'workstation-unified-design.md')];
  const mtimes = watched.map(file => fs.statSync(file).mtimeMs);
  const repeat = runInstaller(options);
  assert.equal(repeat.success, true, repeat.failures.join('; '));
  assert.deepEqual(watched.map(file => fs.statSync(file).mtimeMs), mtimes);
});
