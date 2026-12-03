'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const repo = path.resolve(__dirname, '../..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function downloadGalleryWithRetry(id, file, target, options = {}) {
  const download = options.download || require(path.join(repo, 'scripts/install-gallery-extension.cjs')).downloadExtension;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await download(id, options.version || 'latest', file, fetch, target); }
    catch (error) {
      const temporary = /(?:Marketplace.*HTTP (?:408|429|5\d\d)\b|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN)/i.test(error.message)
        || ['TimeoutError', 'AbortError'].includes(error.name);
      if (!temporary || attempt === 3) throw error;
      (options.log || console.warn)('Gallery attempt ' + attempt + '/3 failed for ' + id + ': ' + error.message);
      await (options.wait || delay)(attempt * 1000);
    }
  }
}
function installArtifactWithRetry(executable, cliArgs, artifact, expected, options = {}) {
  const execute = options.execute || execFileSync;
  const wait = options.wait || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const settings = { windowsHide: true, timeout: 120000, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
  const wanted = (expected.id + '@' + expected.version).toLowerCase();
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      execute(executable, [...cliArgs, '--install-extension', artifact, '--force'], settings);
      const inventory = execute(executable, [...cliArgs, '--list-extensions', '--show-versions'], settings);
      assert.ok(String(inventory).split(/\r?\n/).some(line => line.trim().toLowerCase() === wanted),
        'Expected extension version is absent from the actual IDE CLI inventory: ' + wanted);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        (options.log || console.warn)('IDE CLI attempt ' + attempt + '/3 failed for ' + wanted + ': ' + error.message);
        wait(attempt * 500);
      }
    }
  }
  throw new Error('IDE CLI did not install ' + wanted + ' after 3 verified attempts: ' + lastError.message, { cause: lastError });
}
async function until(check, message, timeout = 90000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    if (Date.now() >= deadline) break;
    await delay(Math.min(200, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + message);
}

function acceptsSettingsAudit(audit) {
  return audit?.passed === true && Number.isInteger(audit.checked) && audit.checked > 0 &&
    ['unregistered', 'invalid', 'notOverridable'].every(key => Array.isArray(audit[key]) && audit[key].length === 0);
}

function redactLog(text) {
  return text.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:code|access_token|id_token|refresh_token|token|key|state|nonce|session|signature)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]');
}

module.exports = { acceptsSettingsAudit, redactLog, until, installArtifactWithRetry, downloadGalleryWithRetry };
