import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getEnvironmentPaths } = require('../lib/paths');
const { runInstaller } = require('../lib/installer');

test('A configured non-Stable VS Code installation fails before lock, backup or profile writes', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-preflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const installation = path.join(home, 'editor');
  const app = path.join(installation, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(installation, 'Code.exe'), '');
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify({
    applicationName: 'code-insiders', dataFolderName: '.vscode-insiders', quality: 'insider',
  }));
  const userProfile = path.join(home, 'User');
  assert.throws(() => runInstaller({
    customRoots: { userProfile, ideRoot: installation }, skipExtensions: true, log() {},
  }), /VS Code Stable.*not found/i);
  assert.equal(fs.existsSync(userProfile), false);
});

test('Fresh VS Code profiles need no pre-opened SQLite state file and a malformed existing file stays byte-identical', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-preflight-db-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const customRoots = { userProfile: home, gitBashPath: process.execPath };
  const env = getEnvironmentPaths(customRoots);
  const database = path.join(env.userSettingsDir, 'globalStorage', 'state.vscdb');
  const options = { customRoots, skipExtensions: true, skipAgentBrowser: true, skipFont: true, log() {} };
  assert.equal(runInstaller(options).success, true);
  assert.equal(fs.existsSync(database), false);
  fs.mkdirSync(path.dirname(database), { recursive: true });
  fs.writeFileSync(database, 'corrupted fixture');
  assert.equal(runInstaller(options).success, true);
  assert.equal(fs.readFileSync(database, 'utf8'), 'corrupted fixture');
});
