'use strict';
const fs = require('node:fs'), path = require('node:path');
const { stripJsonComments } = require('../lib/jsonc');
const root = path.resolve(__dirname, '..');
const PRIMITIVE_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;

function scan(text) {
  const parsed = JSON.parse(stripJsonComments(text));
  const len = text.length;
  let position = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const duplicates = [], empty = [];
  let lines = null;
  function lineAt(index) {
    if (!lines) {
      lines = [0];
      for (let i = 0; i < len; i++) if (text.charCodeAt(i) === 10) lines.push(i + 1);
    }
    let low = 0, high = lines.length;
    while (low < high) { const middle = (low + high) >>> 1; if (lines[middle] <= index) low = middle + 1; else high = middle; }
    return low;
  }
  function space() {
    while (position < len) {
      const code = text.charCodeAt(position);
      if (code === 32 || code === 9 || code === 10 || code === 13) { position++; continue; }
      if (code === 47 && position + 1 < len) {
        const next = text.charCodeAt(position + 1);
        if (next === 47) {
          const nl = text.indexOf('\n', position + 2);
          position = nl === -1 ? len : nl + 1;
          continue;
        }
        if (next === 42) {
          const end = text.indexOf('*/', position + 2);
          if (end < 0) throw new Error('Unterminated JSON comment');
          position = end + 2;
          continue;
        }
      }
      if (/\s/.test(text[position])) { position++; continue; }
      break;
    }
  }
  function string() {
    const start = position++;
    let hasEscape = false;
    while (position < len) {
      const code = text.charCodeAt(position);
      if (code === 92) { hasEscape = true; position += 2; continue; }
      if (code === 34) {
        position++;
        return hasEscape ? JSON.parse(text.slice(start, position)) : text.slice(start + 1, position - 1);
      }
      position++;
    }
    throw new Error('Unterminated JSON string');
  }
  function value(location) {
    space();
    const code = text.charCodeAt(position);
    if (code === 34) { string(); return; }
    if (code === 123) { // '{'
      position++; space(); const seen = new Map(); let count = 0;
      while (position < len && text.charCodeAt(position) !== 125) {
        const start = position, key = string(); space();
        if (text.charCodeAt(position++) !== 58) throw new Error('Expected property colon');
        const child = location + '[' + JSON.stringify(key) + ']';
        if (seen.has(key)) duplicates.push({ path: child, firstLine: seen.get(key), line: lineAt(start) });
        else seen.set(key, start);
        count++; value(child); space();
        if (text.charCodeAt(position) !== 44) break;
        position++; space();
      }
      if (text.charCodeAt(position++) !== 125) throw new Error('Expected closing object');
      if (!count) empty.push({ path: location, type: 'object' });
      return;
    }
    if (code === 91) { // '['
      position++; space(); let count = 0;
      while (position < len && text.charCodeAt(position) !== 93) {
        value(location + '[' + count++ + ']'); space();
        if (text.charCodeAt(position) !== 44) break;
        position++; space();
      }
      if (text.charCodeAt(position++) !== 93) throw new Error('Expected closing array');
      if (!count) empty.push({ path: location, type: 'array' });
      return;
    }
    PRIMITIVE_RE.lastIndex = position;
    const match = PRIMITIVE_RE.exec(text);
    if (!match) throw new Error('Expected JSON value');
    position += match[0].length;
  }
  value('$'); space();
  if (position !== len) throw new Error('Unexpected content after JSON value');
  for (const dup of duplicates) dup.firstLine = lineAt(dup.firstLine);
  const result = { duplicates, empty };
  Object.defineProperty(result, 'parsed', { value: parsed });
  return result;
}
function files(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = directory + '/' + entry.name;
    if (entry.isSymbolicLink()) throw new Error('Linked audit input: ' + relative);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(relative);
    return /\.jsonc?$/.test(entry.name) ? [relative] : [];
  }).sort();
}
function auditInternal() {
  const entries = [];
  for (const file of ['config', 'extensions'].flatMap(files)) {
    try {
      const scanned = scan(fs.readFileSync(path.join(root, file), 'utf8'));
      const entry = { file, duplicates: scanned.duplicates, empty: scanned.empty };
      Object.defineProperty(entry, 'parsed', { value: scanned.parsed });
      entries.push(entry);
    } catch (error) { entries.push({ file, error: error.message, duplicates: [], empty: [] }); }
  }
  return entries;
}
function audit() {
  const entries = auditInternal();
  return { scope: 'Source config and local extension JSON/JSONC only; not private user settings or proof of runtime support.',
    files: entries.length, invalid: entries.filter(entry => entry.error), duplicates: entries.flatMap(entry => entry.duplicates.map(item => ({ file: entry.file, ...item }))),
    empty: entries.flatMap(entry => entry.empty.map(item => ({ file: entry.file, ...item }))) };
}
function inventoryValues(file, rootValue) {
  const entries = [];
  function visit(value, pointer) {
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const children = value && typeof value === 'object' ? Object.entries(value) : [];
    entries.push({ file, pointer, type, ...(type === 'array' || type === 'object' ? { entries: children.length } : {}),
      runtimeValidation: 'NOT ASSESSED BY INVENTORY' });
    for (const [key, child] of children) visit(child, pointer + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1'));
  }
  visit(rootValue, '');
  return entries;
}
function inventory() {
  const scannedEntries = auditInternal();
  if (scannedEntries.some(entry => entry.error || entry.duplicates.length)) {
    throw new Error('Cannot inventory invalid or duplicate-key configuration');
  }
  const entries = [];
  for (const item of scannedEntries) entries.push(...inventoryValues(item.file, item.parsed));
  return { scope: 'Source JSON/JSONC values; paths and types are static inventory, not proof of host support or runtime behavior. Personal profiles and non-JSON configuration are excluded.',
    files: scannedEntries.length, values: entries.length, entries };
}
if (require.main === module) {
  if (process.argv.includes('--inventory')) {
    const { entries, ...summary } = inventory();
    console.log(JSON.stringify(summary, null, 2).slice(0, -2) + ',\n  "entries": [\n' + entries.map(entry => '    ' + JSON.stringify(entry)).join(',\n') + '\n  ]\n}');
  }
  else {
    const report = audit(); console.log(JSON.stringify(report, null, 2));
    if (report.invalid.length || report.duplicates.length) process.exitCode = 1;
  }
}
module.exports = { scan, audit, inventoryValues, inventory };
