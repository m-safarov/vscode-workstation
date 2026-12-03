'use strict';
// Stands in for Windows System32\tar.exe when the tests run on Linux or macOS.
// The installer pipes a bundled VSIX (a zip archive) to `tar.exe -xf -` and
// expects its files in the current folder; this does the same with Node only.
const fs = require('node:fs');
const path = require('node:path');
const { inflateRawSync } = require('node:zlib');

function extract(bytes, target) {
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip archive');
  const root = path.resolve(target), count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('broken zip directory');
    const method = bytes.readUInt16LE(offset + 10), size = bytes.readUInt32LE(offset + 20), local = bytes.readUInt32LE(offset + 42);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep)) throw new Error('zip entry leaves the folder: ' + name);
    if (name.endsWith('/')) { fs.mkdirSync(file, { recursive: true }); continue; }
    if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('broken zip entry: ' + name);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error('unsupported zip method ' + method + ': ' + name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, method === 8 ? inflateRawSync(data) : data);
  }
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (!args.some(arg => /^-[A-Za-z]*x/.test(arg))) throw new Error('only extraction (-x) is supported');
    const fileFlag = args.findIndex(arg => /^-[A-Za-z]*f$/.test(arg)), dirFlag = args.indexOf('-C');
    const source = fileFlag >= 0 ? args[fileFlag + 1] : '-';
    extract(source === '-' ? fs.readFileSync(0) : fs.readFileSync(source), dirFlag >= 0 ? args[dirFlag + 1] : process.cwd());
  } catch (error) {
    process.stderr.write('tar (test stand-in): ' + error.message + '\n');
    process.exit(1);
  }
}

module.exports = { extract };
