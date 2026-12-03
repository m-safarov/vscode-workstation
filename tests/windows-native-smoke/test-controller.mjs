import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { acceptsSettingsAudit, redactLog, until, installArtifactWithRetry, downloadGalleryWithRetry } = require('./controller.cjs');

test('Pinned old gallery fixture retries HTTP 503 without switching to latest', async () => {
  let attempts = 0;
  const result = await downloadGalleryWithRetry('usernamehw.errorlens', 'fixture.vsix', {}, {
    version: '3.29.0', wait: async () => {}, log: () => {},
    download: async (id, version) => {
      assert.equal(version, '3.29.0');
      if (++attempts === 1) throw new Error('Microsoft Marketplace returned HTTP 503');
      return { id, version };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(result.version, '3.29.0');
});

test('A real discovery failure retains its actual assertion and detected paths instead of a generic wrapper', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-path-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const report = path.join(directory, 'installation-paths.json');
  const expected = path.join(directory, 'intentionally-absent-editor');
  const env = { ...process.env };
  delete env.VSCODE_INSTALL_DIR;
  const child = spawnSync(process.execPath,
    [path.join(import.meta.dirname, 'verify-installation-paths.cjs'), expected, report], { env, encoding: 'utf8', timeout: 90000 });
  assert.equal(child.status, 1, child.stderr);
  const failure = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(failure.passed, false);
  assert.equal(failure.expectedIdeRoot, expected);
  assert.ok(failure.detected && Object.hasOwn(failure.detected, 'ideRoot'));
  assert.match(failure.error, /Production discovery returned no registered|Registered installation must be found/);
  assert.match(failure.stack, /verifyInstallationPaths/);
  assert.ok(child.stderr.includes(failure.error));
  assert.ok(Array.isArray(failure.probes));
});

test('The official editor audit rejects an empty report and missing, invalid or non-overridable settings', () => {
  const valid = { passed: true, checked: 3, unregistered: [], invalid: [], notOverridable: [] };
  assert.equal(acceptsSettingsAudit(valid), true);
  for (const key of ['unregistered', 'invalid', 'notOverridable']) {
    assert.equal(acceptsSettingsAudit({ ...valid, [key]: ['editor.test'] }), false);
    assert.equal(acceptsSettingsAudit({ ...valid, [key]: undefined }), false);
  }
  assert.equal(acceptsSettingsAudit({ ...valid, checked: 0 }), false);
  assert.equal(acceptsSettingsAudit({ ...valid, passed: false }), false);
});

test('Polling propagates a real failure and times out instead of silently passing', async () => {
  await assert.rejects(until(() => { throw new Error('actual failure'); }, 'test', 1), /actual failure/);
  await assert.rejects(until(() => false, 'missing real IDE', 1), /Timed out: missing real IDE/);
  await until(() => true, 'ready');
});
test('Public failure summaries redact token-shaped IDE log values', () => {
  const safe = redactLog('Bearer abc.def https://example.test/?code=PRIVATE&access_token=SECRET accessToken="HIDDEN" startup failed');
  for (const secret of ['abc.def', 'PRIVATE', 'SECRET', 'HIDDEN']) assert.equal(safe.includes(secret), false);
  assert.ok(safe.includes('startup failed'));
});

test('The actual IDE smoke retries a temporary Marketplace metadata outage before opening the IDE', async () => {
  let attempts = 0;
  const waits = [], target = { version: '1.107.0', platform: 'win32-arm64' };
  const artifact = { id: 'official.extension', version: '2.0.0' };
  assert.deepEqual(await downloadGalleryWithRetry(artifact.id, 'owned.vsix', target, {
    log() {}, wait: async ms => waits.push(ms),
    async download(id, version, file, fetchImpl, selectedTarget) {
      assert.deepEqual([id, version, file, selectedTarget], [artifact.id, 'latest', 'owned.vsix', target]);
      assert.equal(fetchImpl, fetch);
      if (++attempts === 1) throw new Error('Microsoft Marketplace metadata returned HTTP 503');
      return artifact;
    },
  }), artifact);
  assert.equal(attempts, 2); assert.deepEqual(waits, [1000]);
});

test('The actual IDE smoke stops after three temporary gallery failures and preserves the last error', async () => {
  let attempts = 0; const waits = [];
  const error = new Error('Microsoft Marketplace returned HTTP 503 for official.extension@latest');
  await assert.rejects(downloadGalleryWithRetry('official.extension', 'owned.vsix', {}, {
    log() {}, wait: async ms => waits.push(ms), async download() { attempts++; throw error; },
  }), failure => failure === error);
  assert.equal(attempts, 3); assert.deepEqual(waits, [1000, 2000]);
});

test('The actual IDE smoke never retries identity, archive, compatibility or permanent HTTP failures', async () => {
  for (const message of ['Marketplace metadata identity mismatch', 'VSIX manifest checksum mismatch',
    'No stable Marketplace release is compatible', 'Microsoft Marketplace returned HTTP 404']) {
    let attempts = 0;
    const error = new Error(message);
    await assert.rejects(downloadGalleryWithRetry('official.extension', 'owned.vsix', {}, {
      async wait() { assert.fail('Permanent errors must not wait or retry'); },
      async download() { attempts++; throw error; },
    }), failure => failure === error);
    assert.equal(attempts, 1);
  }
});

test('Native CLI retries a crashed install and succeeds only after the exact version is listed', () => {
  let installs = 0, inventories = 0;
  const pauses = [];
  installArtifactWithRetry('owned-editor.exe', ['owned-cli.js', '--extensions-dir', 'isolated'], 'verified.vsix',
    { id: 'EditorConfig.EditorConfig', version: '0.18.2' }, {
      wait: ms => pauses.push(ms), log() {},
      execute(file, args, options) {
        assert.equal(file, 'owned-editor.exe');
        assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1');
        if (args.includes('--install-extension')) {
          installs++;
          assert.ok(args.includes('verified.vsix'));
          if (installs === 1) throw new Error('FATAL ERROR: Empty MaybeLocal');
          return '';
        }
        inventories++;
        return 'editorconfig.editorconfig@0.18.2\r\n';
      },
    });
  assert.equal(installs, 2);
  assert.equal(inventories, 1);
  assert.deepEqual(pauses, [500]);
});

for (const failure of ['crash', 'unregistered']) {
  test('Native CLI stops after three ' + failure + ' attempts without reporting success', () => {
    let installs = 0, inventories = 0;
    const pauses = [];
    assert.throws(() => installArtifactWithRetry('owned-editor.exe', ['owned-cli.js'], 'verified.vsix',
      { id: 'official.extension', version: '2.0.0' }, {
        wait: ms => pauses.push(ms), log() {},
        execute(_file, args) {
          if (args.includes('--install-extension')) {
            installs++;
            if (failure === 'crash') throw new Error('fatal process error');
            return '';
          }
          inventories++;
          return 'official.extension@1.0.0\n';
        },
      }), /after 3 verified attempts/);
    assert.equal(installs, 3);
    assert.equal(inventories, failure === 'crash' ? 0 : 3);
    assert.deepEqual(pauses, [500, 1000]);
  });
}
