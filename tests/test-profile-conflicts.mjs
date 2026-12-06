import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const { runInstaller } = require('../lib/installer.js');
const { getEnvironmentPaths } = require('../lib/paths.js');
const { collectPayload } = require('../lib/owned-files.js');
const { installBundledCalmTypeScript } = require('../lib/extensions.js');
const { buildCalmTypeScript } = require('../scripts/package-calm-typescript.cjs');

function fixture(t, gitBashPath) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-profile-conflicts-'));
  t.after(() => {
    const resolved = path.resolve(base);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(resolved).startsWith('workstation-profile-conflicts-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const customRoots = { userProfile: path.join(base, 'User Profile With Spaces'), ...(gitBashPath ? { gitBashPath } : {}) };
  return { customRoots, env: getEnvironmentPaths(customRoots) };
}

function installProfile(customRoots, options = {}) {
  const result = runInstaller({ customRoots, repoRoot, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: !options.autoApprove, ...options, log() {} });
  assert.equal(result.success, true, result.failures.join('; '));
}

test('Active workstation skills are installed and no GSD runtime, obsolete workflow/verifier, hook or permission remains', t => {
  const { customRoots, env } = fixture(t);
  installProfile(customRoots, { quietCompletion: true });
  assert.ok(fs.existsSync(path.join(env.workstationSkillsDir, 'workstation-frontend-mentor/SKILL.md')));
  assert.ok(fs.existsSync(path.join(env.workstationSkillsDir, 'workstation-practice/SKILL.md')));
  assert.equal(fs.existsSync(path.join(env.workstationSkillsDir, 'workstation-workflow/SKILL.md')), false);
  assert.equal(fs.existsSync(path.join(env.workstationConfigDir, 'agents/workstation-verifier.md')), false);
  assert.equal(fs.existsSync(path.join(env.userSettingsDir, 'globalStorage', 'state.vscdb')), false);
  const settings = JSON.parse(fs.readFileSync(env.settingsJson, 'utf8'));
  assert.equal(settings['chat.disableAIFeatures'], true);
  assert.equal(settings['chat.tools.terminal.autoApprove'], undefined);
});

function loadCalmTypeScript(t) {
  const { env } = fixture(t);
  const result = installBundledCalmTypeScript(null, env.extensionsDir, path.join(repoRoot, 'extensions/calm-typescript'), { isolated: true, log() {} });
  assert.equal(result.success, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'extensions/calm-typescript/manifest.json'), 'utf8'));
  return require(path.join(env.extensionsDir, `workstation.calm-typescript-${manifest.version}-universal/dist/extension.cjs`)).createExtension;
}

function mockEditor(settings, state = new Map()) {
  const disposable = () => ({ dispose() {} });
  const config = {
    inspect: key => ({ globalValue: settings[key] }),
    async update(key, value) {
      if (value === undefined) delete settings[key];
      else settings[key] = value;
    },
  };
  const vscode = {
    extensions: { getExtension: () => ({}) },
    ConfigurationTarget: { Global: 1 },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    StatusBarAlignment: { Right: 1 },
    window: {
      createTextEditorDecorationType: disposable,
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      onDidChangeActiveTextEditor: disposable,
    },
    workspace: {
      getConfiguration: section => section === 'calmTypeScript'
        ? { get: (key, fallback) => Object.hasOwn(settings, 'calmTypeScript.' + key) ? settings['calmTypeScript.' + key] : fallback }
        : config,
      onDidChangeTextDocument: disposable,
      onDidCloseTextDocument: disposable,
      onWillSaveTextDocument: disposable,
      onDidSaveTextDocument: disposable,
      onDidChangeConfiguration: disposable,
    },
    commands: { registerCommand: disposable },
  };
  return { vscode, context: { subscriptions: [], globalState: {
    get: key => state.get(key),
    async update(key, value) {
      if (value === undefined) state.delete(key);
      else state.set(key, value);
    },
  } } };
}

test('Bundled Calm TypeScript reproduces its reviewed source and pinned checksums', () => {
  const built = buildCalmTypeScript(repoRoot);
  assert.deepEqual(fs.readFileSync(built.file), built.bytes);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repoRoot, 'extensions/calm-typescript/manifest.json'), 'utf8')), built.pin);
});

test('Calm quiet mode keeps squiggles and unused hints visible without disabling validation', async t => {
  const createExtension = loadCalmTypeScript(t);
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  assert.equal(settings['calmTypeScript.quietMode'], true);
  assert.equal(settings['calmTypeScript.smoothTyping'], true);
  const before = structuredClone(settings);
  const { vscode, context } = mockEditor(settings);
  await createExtension(vscode, context).ready();
  assert.equal(settings['typescript.validate.enable'], true);
  assert.equal(settings['javascript.validate.enable'], true);
  assert.equal(settings['errorLens.enabled'], true);
  assert.equal(settings['editor.cursorWidth'], before['editor.cursorWidth']);
  assert.equal(settings['problems.visibility'], true, 'The supported diagnostic visibility setting stays enabled');
  for (const language of ['javascript', 'javascriptreact', 'typescript', 'typescriptreact']) {
    assert.equal(settings[`[${language}]`]['editor.showUnused'], undefined, 'Unused hints stay visible');
    assert.equal(settings[`[${language}]`]['editor.defaultFormatter'], before[`[${language}]`]['editor.defaultFormatter']);
  }
  assert.equal(settings['errorLens.excludeLanguages'], undefined, 'Error Lens languages stay enabled');
  assert.equal(settings['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
  assert.equal(settings['workbench.colorCustomizations']['editorWarning.foreground'], '#f59e0b8c');
  delete settings['workbench.colorCustomizations']['editorError.foreground'];
  delete settings['workbench.colorCustomizations']['editorWarning.foreground'];
  await createExtension(vscode, context).ready();
  assert.equal(settings['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
  assert.equal(settings['workbench.colorCustomizations']['editorWarning.foreground'], '#f59e0b8c');
});

test('Updating from 3.1.x restores validation and visibility while keeping unrelated exclusions', async t => {
  const createExtension = loadCalmTypeScript(t);
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  settings['errorLens.excludeLanguages'] = ['python'];
  settings['problems.visibility'] = false;
  settings['[typescriptreact]'] = { ...settings['[typescriptreact]'], 'editor.showUnused': false };
  const state = new Map([
    ['calmTypeScript.v31.managed.quietFlags', {
      'typescript.validate.enable': { hasValue: true, value: true },
      'javascript.validate.enable': { hasValue: true, value: true },
      'typescript.suggestionActions.enabled': { hasValue: false },
      'javascript.suggestionActions.enabled': { hasValue: false },
    }],
    ['calmTypeScript.v31.managed.quietPresentation', { 'problems.visibility': { hasValue: false, value: undefined } }],
    ['calmTypeScript.v31.managed.quietLanguages', {
      '[javascript]': { hasValue: false, value: {} },
      '[javascriptreact]': { hasValue: false, value: {} },
      '[typescript]': { hasValue: false, value: {} },
      '[typescriptreact]': { hasValue: true, value: { 'editor.defaultFormatter': 'esbenp.prettier-vscode' } },
    }],
    ['calmTypeScript.v31.managed.quietErrorLens', { hasValue: false, value: [] }],
  ]);
  for (const name of Object.keys(state.get('calmTypeScript.v31.managed.quietFlags'))) settings[name] = false;
  const { vscode, context } = mockEditor(settings, state);
  await createExtension(vscode, context).ready();
  assert.equal(settings['typescript.validate.enable'], true);
  assert.equal(settings['javascript.validate.enable'], true);
  assert.equal(settings['problems.visibility'], undefined, 'Squiggles become visible again');
  assert.equal(settings['[typescriptreact]']['editor.showUnused'], undefined, 'Unused hints become visible again');
  assert.equal(settings['[typescriptreact]']['editor.defaultFormatter'], 'esbenp.prettier-vscode');
  assert.deepEqual(settings['errorLens.excludeLanguages'], ['python'], 'Unrelated exclusions survive');
  assert.equal(settings['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
  assert.equal(state.has('calmTypeScript.v31.managed.quietFlags'), false);
  assert.equal(state.has('calmTypeScript.v31.managed.quietLanguages'), false);
});

test('Disabling calm quiet mode removes only its own color keys', async t => {
  const createExtension = loadCalmTypeScript(t);
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  delete settings['workbench.colorCustomizations']['editorError.foreground'];
  delete settings['workbench.colorCustomizations']['editorWarning.foreground'];
  settings['errorLens.excludeLanguages'] = ['python'];
  const expected = structuredClone(settings);
  expected['calmTypeScript.quietMode'] = false;
  const { vscode, context } = mockEditor(settings);
  await createExtension(vscode, context).ready();
  assert.equal(settings['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
  settings['calmTypeScript.quietMode'] = false;
  await createExtension(vscode, context).ready();
  assert.deepEqual(settings, expected);
});

test('acquireInstallLock reclaims a stale dead-PID lock, blocks a live PID, and releases cleanly', t => {
  const { acquireInstallLock } = require('../lib/installer.js');
  const { env } = fixture(t);
  const lockPath = path.join(env.workstationConfigDir, 'workstation-setup', 'install.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // Pick a guaranteed dead PID by verifying ESRCH before writing the stale lock.
  let deadPid = 2147483000;
  while (deadPid > 100000) {
    try { process.kill(deadPid, 0); deadPid -= 1; } catch (error) { if (error.code === 'ESRCH') break; deadPid -= 1; }
  }
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, started: '2026-01-01T00:00:00.000Z' }));

  const lease = acquireInstallLock(lockPath);
  t.after(() => lease.release());
  const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(current.pid, process.pid, 'stale dead-PID lock is reclaimed by current process');

  assert.throws(() => acquireInstallLock(lockPath), /Another setup is running/,
    'active live-PID lock rejects concurrent acquisition');

  lease.release();
  assert.equal(fs.existsSync(lockPath), false, 'releasing lock removes the lock file');
});

test('ensureAgentBrowser caches verified binary fingerprint and re-verifies when binary changes', t => {
  const { ensureAgentBrowser } = require('../lib/installer.js');
  const { env } = fixture(t);
  const chromePath = path.join(env.programFiles, 'Google/Chrome/Application/chrome.exe');
  fs.mkdirSync(path.dirname(chromePath), { recursive: true });
  fs.writeFileSync(chromePath, 'chrome-v1');

  const commands = [];
  const run = command => {
    commands.push(command);
    if (command === 'agent-browser --version') return 'agent-browser 0.38.1\n';
    if (command.includes(' wait --fn')) return JSON.stringify({ success: true, data: { result: true } });
    if (command.endsWith(' open about:blank')) return JSON.stringify({ success: true, data: { url: 'about:blank' } });
    if (command.endsWith(' close')) return JSON.stringify({ success: true });
    return '';
  };

  const first = ensureAgentBrowser({ envPaths: env, version: '0.38.1', run, log() {} });
  assert.equal(first.verified, true);
  assert.ok(commands.some(c => c.endsWith(' open about:blank')), 'first run verifies headless browser');
  const stampFile = path.join(env.workstationConfigDir, 'workstation-setup', 'browser-runtime-verified.json');
  assert.equal(fs.existsSync(stampFile), true, 'verified fingerprint stamp is persisted');

  commands.length = 0;
  const second = ensureAgentBrowser({ envPaths: env, version: '0.38.1', run, log() {} });
  assert.equal(second.verified, true);
  assert.equal(second.cached, true);
  assert.equal(commands.some(c => c.endsWith(' open about:blank')), false,
    'unchanged binary skips headless Chromium relaunch');

  // Modify binary size/mtime -> must invalidate stamp cache and re-verify
  fs.writeFileSync(chromePath, 'chrome-v2-upgraded-binary');
  commands.length = 0;
  const third = ensureAgentBrowser({ envPaths: env, version: '0.38.1', run, log() {} });
  assert.equal(third.verified, true);
  assert.equal(third.cached, undefined);
  assert.ok(commands.some(c => c.endsWith(' open about:blank')),
    'changed binary invalidates stamp cache and re-verifies');
});
