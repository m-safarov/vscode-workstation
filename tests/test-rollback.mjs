import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getEnvironmentPaths } = require('../lib/paths');
const { createBackup, restoreBackup } = require('../lib/backup');
const { applyQuietCompletion, verifyQuietCompletion } = require('../lib/quiet-completion');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-workstation-rollback-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = getEnvironmentPaths({ userProfile: home });
  fs.mkdirSync(env.userSettingsDir, { recursive: true });
  fs.writeFileSync(env.settingsJson, '{"personal": true}');
  return env;
}

test('VS Code rollback refuses a missing manifest or changed backup content without changing the current profile', t => {
  const env = fixture(t);
  const saved = createBackup(env).backupDir;
  const manifest = path.join(saved, 'backup-manifest.json');
  const backupFile = path.join(saved, 'settings.json');
  const initial = fs.readFileSync(manifest);
  fs.writeFileSync(env.settingsJson, '{"current": true}');
  fs.unlinkSync(manifest);
  assert.throws(() => restoreBackup(saved, env), /manifest/i);
  fs.writeFileSync(manifest, initial);
  fs.writeFileSync(backupFile, '{"tampered": true}');
  assert.throws(() => restoreBackup(saved, env), /checksum/i);
  fs.unlinkSync(backupFile);
  assert.throws(() => restoreBackup(saved, env), /missing/i);
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), '{"current": true}');
});

test('Quiet completion is previewable and its ordinary backup restores the previous preferences and absent profile exactly', t => {
  const env = fixture(t);
  const profile = path.join(env.workstationConfigDir, 'workstation-setup', 'editor-profile.json');
  const original = fs.readFileSync(env.settingsJson, 'utf8');
  const proposed = applyQuietCompletion(env, { dryRun: true });
  assert.equal(proposed.editor.changed, true);
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), original);
  const applied = applyQuietCompletion(env);
  assert.equal(applied.success, true);
  assert.equal(verifyQuietCompletion(env).ok, true);
  assert.equal(applyQuietCompletion(env).editor.changed, false);
  restoreBackup(applied.editor.backup, env, { dryRun: true });
  assert.equal(verifyQuietCompletion(env).ok, true);
  restoreBackup(applied.editor.backup, env);
  assert.equal(fs.readFileSync(env.settingsJson, 'utf8'), original);
  assert.equal(fs.existsSync(profile), false);
});
