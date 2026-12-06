'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const deflateRawAsync = promisify(zlib.deflateRaw);

let crcTable = null;
function tableCrc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function crc32(bytes) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes) >>> 0;
  return tableCrc32(bytes);
}

function buildZipBuffer(prepared) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const { filename, compressed, crc, length } of prepared) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(length, 22); header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(8, 10); directory.writeUInt16LE(33, 14);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(compressed.length, 20); directory.writeUInt32LE(length, 24); directory.writeUInt16LE(filename.length, 28); directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(prepared.length, 8); end.writeUInt16LE(prepared.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// Deterministic deflate ZIP (fixed DOS timestamp) for reproducible VSIX packages.
function zipEntries(entries) {
  const prepared = entries.map(([name, content]) => ({
    filename: Buffer.from(name),
    compressed: zlib.deflateRawSync(content, { level: 9 }),
    crc: crc32(content),
    length: content.length,
  }));
  return buildZipBuffer(prepared);
}

// Produces byte-for-byte identical output to zipEntries while compressing in parallel on libuv threads.
async function zipEntriesAsync(entries) {
  const prepared = await Promise.all(entries.map(async ([name, content]) => ({
    filename: Buffer.from(name),
    compressed: await deflateRawAsync(content, { level: 9 }),
    crc: crc32(content),
    length: content.length,
  })));
  return buildZipBuffer(prepared);
}

// Pure-Node ZIP extractor for local VSIX archives (cross-platform, Unicode-safe, path-traversal safe).
function extractZip(zipFile, destDir, options = {}) {
  const maxEntryBytes = options.maxEntryBytes || 128 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes || 256 * 1024 * 1024;
  const data = Buffer.isBuffer(zipFile) ? zipFile : fs.readFileSync(zipFile);
  if (data.length < 22) throw new Error('Invalid or truncated ZIP archive');
  const tailStart = Math.max(0, data.length - 65557);
  let endOffset = -1;
  for (let pos = data.length - 22; pos >= tailStart; pos--) {
    if (data.readUInt32LE(pos) === 0x06054b50 && pos + 22 + data.readUInt16LE(pos + 20) === data.length) {
      endOffset = pos;
      break;
    }
  }
  if (endOffset < 0) throw new Error('Invalid or truncated ZIP archive');
  const entryCount = data.readUInt16LE(endOffset + 10);
  const centralSize = data.readUInt32LE(endOffset + 12);
  const centralOffset = data.readUInt32LE(endOffset + 16);
  if (!entryCount || entryCount === 0xffff || data.readUInt16LE(endOffset + 4) || data.readUInt16LE(endOffset + 6)
    || centralOffset + centralSize !== endOffset) {
    throw new Error('Invalid ZIP central directory');
  }
  const destRoot = path.resolve(destDir);
  fs.mkdirSync(destRoot, { recursive: true });
  const createdDirs = new Set([destRoot]);
  const ensureDir = dir => {
    if (createdDirs.has(dir)) return;
    fs.mkdirSync(dir, { recursive: true });
    createdDirs.add(dir);
  };
  let offset = centralOffset;
  let totalWritten = 0;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > endOffset || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory entry');
    const flags = data.readUInt16LE(offset + 8);
    if (flags & 1) throw new Error('Encrypted ZIP entry is unsupported');
    const method = data.readUInt16LE(offset + 10);
    const expectedCrc = data.readUInt32LE(offset + 16);
    const compressedSize = data.readUInt32LE(offset + 20);
    const uncompressedSize = data.readUInt32LE(offset + 24);
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLen + extraLen + commentLen;
    if (next > endOffset) throw new Error('Truncated ZIP directory entry');
    const rawName = data.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset = next;
    if (!rawName || rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
      throw new Error('Unsafe ZIP entry path: ' + rawName);
    }
    const parts = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.some(part => part === '.' || part === '..')) throw new Error('Unsafe ZIP entry path: ' + rawName);
    const target = path.resolve(destRoot, ...parts);
    const rel = path.relative(destRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('ZIP entry escapes destination: ' + rawName);
    if (rawName.endsWith('/') || rawName.endsWith('\\')) {
      ensureDir(target);
      continue;
    }
    if (uncompressedSize > maxEntryBytes) throw new Error('ZIP entry exceeds size limit: ' + rawName);
    totalWritten += uncompressedSize;
    if (totalWritten > maxTotalBytes) throw new Error('ZIP archive exceeds total size limit');
    if (localOffset + 30 > centralOffset || data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('Invalid ZIP local header');
    const localNameLen = data.readUInt16LE(localOffset + 26);
    const localExtraLen = data.readUInt16LE(localOffset + 28);
    const payloadStart = localOffset + 30 + localNameLen + localExtraLen;
    if (payloadStart + compressedSize > centralOffset) throw new Error('Truncated ZIP entry payload');
    const compressed = data.subarray(payloadStart, payloadStart + compressedSize);
    let content;
    if (method === 0) content = compressed;
    else if (method === 8) content = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
    else throw new Error('Unsupported ZIP compression method: ' + method);
    if (content.length !== uncompressedSize || crc32(content) !== expectedCrc) {
      throw new Error('ZIP entry checksum mismatch: ' + rawName);
    }
    ensureDir(path.dirname(target));
    fs.writeFileSync(target, content);
  }
  if (offset !== endOffset) throw new Error('Invalid ZIP central directory length');
}

module.exports = { crc32, zipEntries, zipEntriesAsync, extractZip };
