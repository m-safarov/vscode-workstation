'use strict';

const fs = require('node:fs');

function stripJsonComments(str) {
  const len = str.length;
  let start = len > 0 && str.charCodeAt(0) === 0xfeff ? 1 : 0;
  let i = start;
  const parts = [];

  const skipComment = pos => {
    if (pos + 1 >= len || str.charCodeAt(pos) !== 47) return pos; // '/'
    const next = str.charCodeAt(pos + 1);
    if (next === 47) { // '//'
      const nl = str.indexOf('\n', pos + 2);
      return nl === -1 ? len : nl;
    }
    if (next === 42) { // '/*'
      const end = str.indexOf('*/', pos + 2);
      return end === -1 ? len : end + 2;
    }
    return pos;
  };

  while (i < len) {
    const code = str.charCodeAt(i);
    if (code === 34) { // '"'
      i++;
      while (i < len) {
        const c = str.charCodeAt(i);
        if (c === 92) { i += 2; continue; } // '\\'
        i++;
        if (c === 34) break;
      }
      continue;
    }
    if (code === 47) { // '/'
      const after = skipComment(i);
      if (after !== i) {
        if (i > start) parts.push(str.slice(start, i));
        parts.push(' ');
        i = after;
        start = i;
        continue;
      }
    } else if (code === 44) { // ','
      let look = i + 1;
      while (look < len) {
        const c = str.charCodeAt(look);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) { look++; continue; }
        if (c === 47) {
          const after = skipComment(look);
          if (after !== look) { look = after; continue; }
        }
        break;
      }
      if (look < len && (str.charCodeAt(look) === 125 || str.charCodeAt(look) === 93)) { // '}' or ']'
        if (i > start) parts.push(str.slice(start, i));
        i++;
        start = i;
        continue;
      }
    }
    i++;
  }
  if (start < len) parts.push(str.slice(start));
  return parts.length === 1 ? parts[0] : parts.join('');
}

function parseJsonc(content, fallback = {}) {
  if (!content || !content.trim()) return fallback;
  try {
    const cleaned = stripJsonComments(content);
    return JSON.parse(cleaned);
  } catch (err) {
    try {
      return JSON.parse(content);
    } catch {
      throw new Error(`JSONC parse error: ${err.message}`);
    }
  }
}

function readJsonFile(file, options = {}) {
  const content = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!content.trim() && Object.hasOwn(options, 'emptyValue')) return options.emptyValue;
  try {
    return options.jsonc ? parseJsonc(content) : JSON.parse(content);
  } catch {
    const label = options.jsonc ? 'JSONC parse error' : 'Invalid JSON';
    const reason = content.trim() ? 'incomplete or malformed content' : 'file is empty';
    throw new Error(`${label} in "${file}": ${reason}. Existing file preserved.`);
  }
}

module.exports = { stripJsonComments, parseJsonc, readJsonFile };
