import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getEnvironmentPaths } = require('../lib/paths');
const { runInstaller } = require('../lib/installer');
const { runDoctor } = require('../lib/doctor');
const { restoreBackup } = require('../lib/backup');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-profile-test-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const customRoots = { userProfile: home, gitBashPath: process.execPath };
  const paths = getEnvironmentPaths(customRoots);
  const options = { customRoots, skipExtensions: true, skipFont: true, skipAgentBrowser: true,
    applyProfile: true, quietCompletion: true, log() {} };
  const write = (file, bytes) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  return { home, paths, options, write };
}

test('VS Code update preserves editor state and MCP credentials, and restores exact profile bytes', t => {
  const { paths, options, write } = fixture(t);
  const settings = '{\n  "workbench.colorTheme": "Solarized Light",\n  "files.autoSave": "off"\n}';
  const mcp = '{ // user file\n"inputs":[{"id":"input","type":"promptString"}], "servers":{"personal":{"type":"http","url":"https://example.test"}}\n}';
  const state = path.join(paths.userSettingsDir, 'globalStorage', 'state.vscdb');
  write(paths.settingsJson, settings);
  write(paths.mcpJson, mcp);
  write(state, 'opaque fixture state');
  const preview = runInstaller({ ...options, dryRun: true });
  assert.ok(preview.preview.settings.includes('files.autoSave'));
  assert.equal(fs.readFileSync(paths.mcpJson, 'utf8'), mcp);
  assert.equal(fs.existsSync(paths.backupsDir), false);

  const result = runInstaller(options);
  assert.equal(result.success, true, result.failures.join('\n'));
  const current = JSON.parse(fs.readFileSync(paths.settingsJson, 'utf8'));
  const currentMcp = JSON.parse(fs.readFileSync(paths.mcpJson, 'utf8'));
  assert.equal(current['workbench.colorTheme'], 'Solarized Light');
  assert.equal(current['files.autoSave'], 'afterDelay');
  assert.equal(currentMcp.servers.personal.url, 'https://example.test');
  assert.equal(currentMcp.servers['chrome-devtools-mcp'].type, 'stdio');
  assert.equal(currentMcp.inputs[0].id, 'input');
  assert.equal(fs.readFileSync(state, 'utf8'), 'opaque fixture state');
  const doctor = runDoctor(options);
  assert.deepEqual(doctor.failures.map(check => check.name), process.platform === 'win32' ? [] : ['Windows OS']);

  restoreBackup(result.backupInfo.backupDir, paths);
  assert.equal(fs.readFileSync(paths.settingsJson, 'utf8'), settings);
  assert.equal(fs.readFileSync(paths.mcpJson, 'utf8'), mcp);
  assert.equal(fs.readFileSync(state, 'utf8'), 'opaque fixture state');
});

test('Malformed workspace profile input and a live lock stop installation before profile mutation', t => {
  const { paths, options, write } = fixture(t);
  write(paths.mcpJson, '{"servers": []}');
  assert.throws(() => runInstaller(options), /Invalid MCP config shape/);
  assert.equal(fs.readFileSync(paths.mcpJson, 'utf8'), '{"servers": []}');
  assert.equal(fs.existsSync(paths.settingsJson), false);
  assert.equal(fs.existsSync(paths.backupsDir), false);

  const lock = path.join(paths.workstationConfigDir, 'workstation-setup', 'install.lock');
  write(lock, JSON.stringify({ pid: process.pid }));
  assert.throws(() => runInstaller(options), /Another setup is running/);
  assert.equal(fs.existsSync(paths.settingsJson), false);
});

test('Repeated healthy profile reconciliation leaves managed file bytes and backups stable', t => {
  const { paths, options } = fixture(t);
  const first = runInstaller(options);
  assert.equal(first.success, true, first.failures.join('\n'));
  const before = fs.readFileSync(paths.settingsJson, 'utf8');
  const profile = path.join(paths.workstationConfigDir, 'workstation-setup', 'editor-profile.json');
  const initialRequest = fs.readFileSync(profile, 'utf8');
  assert.equal(JSON.parse(initialRequest).onboardTheme, true);
  const backups = fs.readdirSync(paths.backupsDir);
  for (let run = 0; run < 30; run++) {
    const result = runInstaller(options);
    assert.equal(result.success, true, result.failures.join('\n'));
    assert.equal(result.backupInfo, null);
    assert.deepEqual(result.payload.changed, []);
  }
  assert.deepEqual(fs.readdirSync(paths.backupsDir), backups);
  assert.equal(fs.readFileSync(paths.settingsJson, 'utf8'), before);
  assert.equal(fs.readFileSync(profile, 'utf8'), initialRequest);
});
