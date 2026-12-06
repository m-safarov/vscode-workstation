'use strict';

const fs = require('node:fs');
const { inflateRawSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { crc32 } = require('./vsix-zip.cjs');

function compareSemverTriplet(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

function engineCompatible(engine, version, date) {
  if (engine === '*') return true;
  if (typeof engine !== 'string' || typeof version !== 'string') return false;
  const current = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const wanted = /^(\^|>=)?(\d+|x)\.(\d+|x)\.(\d+|x)(?:-(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?|-[0-9a-z.-]+)?$/i.exec(engine.trim());
  if (!current || !wanted) return false;
  const actual = current.slice(1).map(Number), required = wanted.slice(2, 5).map(n => n === 'x' ? 0 : Number(n));
  const exact = wanted.slice(2, 5).map(n => n !== 'x');
  if (!exact[0] || (required[0] === 0 && !exact[1])) return false;
  if (wanted[1] === '^') { exact[2] = false; if (required[0] !== 0) exact[1] = false; }
  if (actual[0] === 1 && required[0] === 0 && wanted[1] !== '>=' && exact.some(value => !value)) {
    required.splice(0, 3, 1, 0, 0); exact.splice(0, 3, true, false, false);
  }
  for (let index = 0; index < 3; index++) {
    if (actual[index] < required[index]) return false;
    if (actual[index] > required[index]) return wanted[1] === '>=' || !exact[index];
  }
  if (wanted[5]) {
    if (!date || !Number.isFinite(new Date(date).getTime())) return false;
    const notBefore = Date.UTC(Number(wanted[5]), Number(wanted[6]) - 1, Number(wanted[7]), Number(wanted[8] || 0), Number(wanted[9] || 0));
    if (new Date(date).getTime() < notBefore) return false;
  }
  return true;
}

function selectCompatibleVersion(extension, target) {
  if (!target || !/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i.test(target.version)
    || !/^win32-(?:x64|arm64)$/.test(target.platform)) throw new Error('Invalid IDE compatibility target');
  const versions = (extension.versions || []).filter(item => {
    const property = name => item.properties?.find(value => value.key === name)?.value;
    return /^\d+\.\d+\.\d+$/.test(item.version) && property('Microsoft.VisualStudio.Code.PreRelease') !== 'true'
      && (!item.targetPlatform || item.targetPlatform === 'universal' || item.targetPlatform === target.platform)
      && engineCompatible(property('Microsoft.VisualStudio.Code.Engine'), target.version, target.date);
  }).sort((a, b) => {
    const cmp = compareSemverTriplet(b.version, a.version);
    if (cmp !== 0) return cmp;
    return Number(b.targetPlatform === target.platform) - Number(a.targetPlatform === target.platform);
  });
  if (!versions.length) throw new Error('No stable Marketplace release is compatible with VS Code ' + target.version + ' on ' + target.platform);
  return versions[0];
}

async function latestCompatibleVersion(id, target, fetchImpl) {
  const response = await fetchImpl(new URL('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: id }], pageNumber: 1, pageSize: 1 }], flags: 147 }),
  });
  if (!response.ok) throw new Error('Microsoft Marketplace metadata returned HTTP ' + response.status);
  const body = await response.json();
  const extension = body.results?.[0]?.extensions?.find(item => `${item.publisher?.publisherName}.${item.extensionName}`.toLowerCase() === id.toLowerCase());
  if (!extension) throw new Error('Marketplace metadata identity mismatch for ' + id);
  if (/\b(?:blocked|unpublished)\b/i.test(extension.flags || '')) throw new Error('Marketplace extension is unavailable: ' + id);
  const selected = selectCompatibleVersion(extension, target);
  const stable = (extension.versions || []).filter(item => /^\d+\.\d+\.\d+$/.test(item.version)
    && item.properties?.find(property => property.key === 'Microsoft.VisualStudio.Code.PreRelease')?.value !== 'true');
  const absoluteLatestVersion = stable.map(item => item.version).sort(compareSemverTriplet).at(-1);
  return { ...selected, absoluteLatestVersion, selectionReason: absoluteLatestVersion === selected.version
    ? 'Latest stable matches the IDE target' : `Newer stable releases do not match VS Code ${target.version}, ${target.platform}, or its build date` };
}

async function latestCompatibleVersionsBatch(ids, target, fetchImpl = fetch) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean))];
  if (!cleanIds.length) return { results: {}, errors: {} };
  const criteria = cleanIds.map(value => ({ filterType: 7, value }));
  const response = await fetchImpl(new URL('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
    body: JSON.stringify({ filters: [{ criteria, pageNumber: 1, pageSize: Math.max(50, cleanIds.length + 5) }], flags: 147 }),
  });
  if (!response.ok) throw new Error('Microsoft Marketplace batch metadata returned HTTP ' + response.status);
  const body = await response.json();
  const byId = new Map();
  for (const item of body.results?.[0]?.extensions || []) {
    const key = `${item.publisher?.publisherName}.${item.extensionName}`.toLowerCase();
    byId.set(key, item);
  }
  const results = {};
  const errors = {};
  for (const id of cleanIds) {
    const key = id.toLowerCase();
    try {
      const extension = byId.get(key);
      if (!extension) throw new Error('Marketplace metadata identity mismatch for ' + id);
      if (/\b(?:blocked|unpublished)\b/i.test(extension.flags || '')) throw new Error('Marketplace extension is unavailable: ' + id);
      const selected = selectCompatibleVersion(extension, target);
      const stable = (extension.versions || []).filter(item => /^\d+\.\d+\.\d+$/.test(item.version)
        && item.properties?.find(property => property.key === 'Microsoft.VisualStudio.Code.PreRelease')?.value !== 'true');
      const absoluteLatestVersion = stable.map(item => item.version).sort(compareSemverTriplet).at(-1);
      results[key] = {
        ...selected,
        absoluteLatestVersion,
        selectionReason: absoluteLatestVersion === selected.version
          ? 'Latest stable matches the IDE target'
          : `Newer stable releases do not match VS Code ${target.version}, ${target.platform}, or its build date`,
      };
    } catch (error) {
      errors[key] = error.message;
    }
  }
  return { results, errors };
}

async function downloadExtensionsBatch(jobs, target, fetchImpl = fetch, concurrency = 6) {
  const queue = Array.isArray(jobs) ? jobs.slice() : [];
  const results = {};
  const errors = {};
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 6, queue.length || 1));
  async function worker() {
    while (queue.length) {
      const job = queue.shift();
      if (!job) break;
      const key = String(job.id || '').toLowerCase();
      try {
        results[key] = await downloadExtension(job.id, job.version || 'latest', job.file, fetchImpl, target, job.targetPlatform);
      } catch (error) {
        errors[key] = error.message;
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { results, errors };
}

function parseVsixManifest(size, read, expectedId, expectedVersion) {
  if (size < 22) throw new Error('Invalid or truncated VSIX archive');
  const tailOffset = Math.max(0, size - 65557), tail = read(tailOffset, size - tailOffset);
  let end = -1;
  for (let offset = tail.length - 22; offset >= 0; offset--) {
    if (tail.readUInt32LE(offset) === 0x06054b50 && offset + 22 + tail.readUInt16LE(offset + 20) === tail.length) { end = offset; break; }
  }
  if (end < 0) throw new Error('Invalid or truncated VSIX archive');
  const entries = tail.readUInt16LE(end + 10), centralSize = tail.readUInt32LE(end + 12), central = tail.readUInt32LE(end + 16), endOffset = tailOffset + end;
  if (!entries || entries === 65535 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)
    || central + centralSize !== endOffset) throw new Error('Invalid VSIX directory');
  // Read the entire Central Directory in one I/O call instead of 2 reads per entry.
  const directory = read(central, centralSize);
  let offset = 0, manifest;
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > centralSize) throw new Error('Invalid VSIX directory');
    if (directory.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid VSIX directory');
    const compressedSize = directory.readUInt32LE(offset + 20), length = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28), extraLength = directory.readUInt16LE(offset + 30), commentLength = directory.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > centralSize) throw new Error('Invalid VSIX entry');
    if (nameLength === 22 && directory.subarray(offset + 46, offset + 46 + nameLength).toString('utf8') === 'extension/package.json') {
      if (manifest || length > 1024 * 1024 || compressedSize > 2 * 1024 * 1024 || (directory.readUInt16LE(offset + 8) & 1)) throw new Error('Invalid VSIX manifest entry');
      const local = directory.readUInt32LE(offset + 42);
      if (local + 30 > central) throw new Error('Invalid VSIX local header');
      const localHeader = read(local, 30);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid VSIX local header');
      const start = local + 30 + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28);
      if (start + compressedSize > central) throw new Error('Truncated VSIX manifest');
      const compressed = read(start, compressedSize), method = directory.readUInt16LE(offset + 10);
      const content = method === 0 ? compressed : method === 8 ? inflateRawSync(compressed, { maxOutputLength: 1024 * 1024 }) : null;
      if (!content || content.length !== length) throw new Error('Invalid VSIX manifest size or compression');
      if (crc32(content) !== directory.readUInt32LE(offset + 16)) throw new Error('VSIX manifest checksum mismatch');
      manifest = JSON.parse(content.toString('utf8'));
    }
    offset = next;
  }
  if (offset !== centralSize) throw new Error('Invalid VSIX directory');
  if (!manifest || `${manifest.publisher}.${manifest.name}`.toLowerCase() !== expectedId.toLowerCase()
    || !/^\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(manifest.version)
    || (expectedVersion && manifest.version !== expectedVersion)) throw new Error('Downloaded VSIX identity or version mismatch');
  return manifest;
}

function readVsixManifest(bytes, expectedId, expectedVersion) {
  return parseVsixManifest(bytes.length, (offset, length) => bytes.subarray(offset, offset + length), expectedId, expectedVersion);
}

function readVsixManifestFile(file, expectedId, expectedVersion) {
  const fd = fs.openSync(file, 'r');
  try {
    return parseVsixManifest(fs.fstatSync(fd).size, (offset, length) => {
      const bytes = Buffer.allocUnsafe(length);
      let received = 0;
      while (received < length) {
        const count = fs.readSync(fd, bytes, received, length - received, offset + received);
        if (!count) throw new Error('Truncated VSIX file');
        received += count;
      }
      return bytes;
    }, expectedId, expectedVersion);
  } finally { fs.closeSync(fd); }
}

async function downloadExtension(id, version, file, fetchImpl = fetch, target, explicitTargetPlatform) {
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(id) || !/^(?:latest|\d+\.\d+\.\d+)$/.test(version)) throw new Error('Invalid extension request');
  const [publisher, name] = id.split('.');
  const selected = version === 'latest' && target ? await latestCompatibleVersion(id, target, fetchImpl) : null;
  const requestedVersion = selected?.version || version;
  const platformParam = explicitTargetPlatform || selected?.targetPlatform || null;
  let url = new URL(`https://marketplace.visualstudio.com/_apis/public/gallery/publishers/${publisher}/vsextensions/${name}/${requestedVersion}/vspackage`);
  if (platformParam && platformParam !== 'universal') url.searchParams.set('targetPlatform', platformParam);
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || !(url.hostname === 'marketplace.visualstudio.com' || url.hostname.endsWith('.vsassets.io'))) throw new Error('Unsupported Marketplace redirect');
    response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(600000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === 5) throw new Error('Invalid Marketplace redirect');
      url = new URL(location, url);
    } else break;
  }
  if (!response.ok) throw new Error(`Microsoft Marketplace returned HTTP ${response.status} for ${id}@${version}`);
  let handle, created = false, size = 0;
  const hash = createHash('sha256');
  try {
    handle = await fs.promises.open(file, 'wx', 0o600);
    created = true;
    for await (const rawChunk of response.body) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      size += chunk.length;
      if (size > 128 * 1024 * 1024) throw new Error('VSIX download exceeds size limit');
      let written = 0;
      while (written < chunk.length) {
        const res = await handle.write(chunk, written, chunk.length - written);
        if (!res.bytesWritten) throw new Error('VSIX download could not be written');
        written += res.bytesWritten;
      }
      hash.update(chunk);
    }
    await handle.close(); handle = undefined;
    const manifest = readVsixManifestFile(file, id, requestedVersion === 'latest' ? undefined : requestedVersion);
    if (target && !engineCompatible(manifest.engines?.vscode, target.version, target.date)) throw new Error('Downloaded VSIX engine does not match its compatible Marketplace metadata');
    return { id, version: manifest.version, targetPlatform: platformParam || null, sha256: hash.digest('hex') };
  } catch (error) {
    if (handle !== undefined) { await handle.close().catch(() => {}); handle = undefined; }
    if (created) fs.rmSync(file, { force: true });
    throw error;
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {});
  }
}

module.exports = { readVsixManifest, readVsixManifestFile, downloadExtension, downloadExtensionsBatch, engineCompatible, selectCompatibleVersion, latestCompatibleVersion, latestCompatibleVersionsBatch };
if (require.main === module) {
  const [id, version, file, target] = process.argv.slice(2);
  let work;
  if (id === '--metadata') {
    work = latestCompatibleVersion(version, JSON.parse(file), fetch);
  } else if (id === '--metadata-batch') {
    work = latestCompatibleVersionsBatch(JSON.parse(version), JSON.parse(file), fetch);
  } else if (id === '--download-batch') {
    work = downloadExtensionsBatch(JSON.parse(version), file ? JSON.parse(file) : undefined, fetch, Number(target) || 6);
  } else {
    work = downloadExtension(id, version, file, fetch, target ? JSON.parse(target) : undefined);
  }
  work.then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
