'use strict';

const fs = require('node:fs');
const path = require('node:path');

const NODE_MODULES = [
  'crypto', 'fs/promises', 'fs', 'path', 'http', 'https', 'os', 'url', 'util',
  'events', 'stream', 'stream/promises', 'zlib', 'child_process', 'worker_threads',
  'readline/promises', 'readline', 'timers/promises', 'net', 'dns/promises', 'dns',
  'tls', 'http2', 'assert', 'perf_hooks', 'buffer', 'module', 'querystring', 'vm', 'dgram',
];
const NODE_MODULE_SET = new Set(NODE_MODULES);

const EXCLUDED_BARE_NAMES = new Set([
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'clearImmediate',
  'queueMicrotask', 'console', 'process', 'Buffer', 'URL', 'URLSearchParams', 'TextEncoder',
  'TextDecoder', 'AbortController', 'AbortSignal', 'Event', 'EventTarget', 'MessageChannel',
  'MessagePort', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'fetch',
  'crypto', 'performance', 'PerformanceObserver', 'structuredClone', 'atob', 'btoa',
  'WebSocket', 'BroadcastChannel', 'ReadableStream', 'WritableStream', 'TransformStream',
  'CompressionStream', 'DecompressionStream', 'DOMException', 'Error', 'SubtleCrypto',
  'Crypto', 'CryptoKey', 'navigator', 'global', 'globalThis',
  'constants', 'promises', 'posix', 'win32', 'webcrypto', 'log', 'get', 'set', 'dir',
  'err', 'end', 'raw', 'has', 'add', 'all', 'any', 'sep', 'EOL', 'run', 'test', 'fail',
  'match', 'equal', 'strict', 'default', 'types', 'open', 'close', 'read', 'write',
  'link', 'stat', 'watch', 'parse', 'format', 'code', 'mode', 'type', 'host', 'port',
  'path', 'file', 'name', 'arch', 'version', 'release', 'ok', 'delimiter',
  'Interface', 'Socket', 'Server', 'Agent', 'Script', 'Module', 'Readable', 'Writable', 'Transform',
  'finished', 'pipeline', 'lookup', 'connect', 'request', 'createContext', 'builtinModules',
]);
// Explicitly keep core Node.js stream/module/worker constructors & helpers above that are uniquely Node idioms when searched.
for (const kept of ['Readable', 'Writable', 'Transform', 'pipeline', 'EventEmitter']) {
  EXCLUDED_BARE_NAMES.delete(kept);
}

const NODE_TYPES_TTL_MS = 15000;
const NODE_TYPES_CACHE_LIMIT = 128;
const nodeTypesCache = new Map();
const pkgTypeCache = new Map();
let cachedCatalog = null;

function clearNodeCaches() {
  nodeTypesCache.clear();
  pkgTypeCache.clear();
}

function classifyExport(owner, key) {
  let value;
  try { value = owner[key]; } catch { return 'variable'; }
  if (typeof value === 'function') return /^[A-Z]/.test(key) ? 'class' : 'function';
  if (value === null || (typeof value !== 'object' && typeof value !== 'undefined')) return 'constant';
  return 'variable';
}

function toCompletionKind(vscode, category, isMember = false) {
  const kind = vscode.CompletionItemKind || {};
  if (category === 'module') return kind.Module ?? 9;
  if (category === 'class') return kind.Class ?? 7;
  if (category === 'function') return isMember ? (kind.Method ?? 2) : (kind.Function ?? 3);
  if (category === 'constant') return kind.Constant ?? 21;
  return isMember ? (kind.Property ?? 10) : (kind.Variable ?? 6);
}

function getNodeCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const membersByModule = new Map();
  const bareExports = [];
  const bareByName = new Map();

  for (const modName of NODE_MODULES) {
    let loaded;
    try { loaded = require('node:' + modName); } catch { continue; }
    if (!loaded || (typeof loaded !== 'object' && typeof loaded !== 'function')) continue;
    const members = [];
    const seenMember = new Set();
    for (const key of Object.keys(loaded)) {
      if (!key || key.startsWith('_') || key === 'default' || seenMember.has(key)) continue;
      seenMember.add(key);
      const category = classifyExport(loaded, key);
      members.push({ name: key, category });
      if (key.length >= 3 && !EXCLUDED_BARE_NAMES.has(key) && !bareByName.has(key)) {
        const entry = { name: key, moduleSpec: 'node:' + modName, modName, category };
        bareExports.push(entry);
        bareByName.set(key, entry);
      }
    }
    membersByModule.set(modName, members);
  }

  const globalMembers = new Map();
  const processMembers = [];
  for (const key of Object.keys(process)) {
    if (!key || key.startsWith('_')) continue;
    processMembers.push({ name: key, category: classifyExport(process, key) });
  }
  globalMembers.set('process', processMembers);

  const bufferMembers = [];
  for (const key of Object.getOwnPropertyNames(Buffer)) {
    if (!key || key.startsWith('_') || key === 'length' || key === 'name' || key === 'prototype') continue;
    bufferMembers.push({ name: key, category: classifyExport(Buffer, key) });
  }
  globalMembers.set('Buffer', bufferMembers);

  cachedCatalog = { modules: NODE_MODULES, membersByModule, globalMembers, bareExports, bareByName };
  return cachedCatalog;
}

function hasNodeTypes(fsPath) {
  if (!fsPath || typeof fsPath !== 'string') return false;
  const startDir = path.dirname(fsPath);
  const now = Date.now();
  const cached = nodeTypesCache.get(startDir);
  if (cached && now - cached.checkedAt < NODE_TYPES_TTL_MS) return cached.value;

  let dir = startDir;
  let found = false;
  while (dir) {
    try {
      if (fs.existsSync(path.join(dir, 'node_modules', '@types', 'node', 'package.json'))) {
        found = true;
        break;
      }
    } catch { break; }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }

  if (nodeTypesCache.size >= NODE_TYPES_CACHE_LIMIT) {
    const oldestKey = nodeTypesCache.keys().next().value;
    if (oldestKey !== undefined) nodeTypesCache.delete(oldestKey);
  }
  nodeTypesCache.set(startDir, { value: found, checkedAt: now });
  return found;
}

function nearestPackageIsModule(fsPath) {
  if (!fsPath || typeof fsPath !== 'string') return null;
  const startDir = path.dirname(fsPath);
  const now = Date.now();
  const cached = pkgTypeCache.get(startDir);
  if (cached && now - cached.checkedAt < NODE_TYPES_TTL_MS) return cached.value;

  let dir = startDir;
  let value = null;
  while (dir) {
    const pkgPath = path.join(dir, 'package.json');
    try {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        value = parsed?.type === 'module';
        break;
      }
    } catch { break; }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }

  if (pkgTypeCache.size >= NODE_TYPES_CACHE_LIMIT) {
    const oldestKey = pkgTypeCache.keys().next().value;
    if (oldestKey !== undefined) pkgTypeCache.delete(oldestKey);
  }
  pkgTypeCache.set(startDir, { value, checkedAt: now });
  return value;
}

function detectModuleStyle(document, text) {
  const fileName = String(document.fileName || document.uri?.fsPath || '').toLowerCase();
  if (/\.(?:mjs|mts|ts|tsx|jsx)$/.test(fileName)) return 'esm';
  if (/\.(?:cjs|cts)$/.test(fileName)) return 'cjs';
  if (/^\s*(?:import|export)\b/m.test(text)) return 'esm';
  const pkgModule = document.uri?.scheme === 'file' ? nearestPackageIsModule(document.uri.fsPath) : null;
  if (pkgModule === true) return 'esm';
  if (/\b(?:require\s*\(|module\.exports\b|exports\.)/.test(text)) return 'cjs';
  return pkgModule === false ? 'cjs' : 'esm';
}

function isInCommentOrString(prefix) {
  const start = prefix.length > 65536 ? prefix.length - 65536 : 0;
  let mode = 'code';
  let escaped = false;
  const templateBraceDepths = [];
  let braceDepth = 0;

  for (let i = start; i < prefix.length; i++) {
    const ch = prefix[i];
    if (mode === 'line-comment') {
      if (ch === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block-comment') {
      if (ch === '*' && prefix[i + 1] === '/') { mode = 'code'; i++; }
      continue;
    }
    if (mode === 'single' || mode === 'double') {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '\n') { mode = 'code'; continue; }
      if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"')) mode = 'code';
      continue;
    }
    if (mode === 'template') {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '`') { mode = 'code'; continue; }
      if (ch === '$' && prefix[i + 1] === '{') {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        mode = 'code';
        i++;
      }
      continue;
    }
    if (ch === '/' && prefix[i + 1] === '/') { mode = 'line-comment'; i++; continue; }
    if (ch === '/' && prefix[i + 1] === '*') { mode = 'block-comment'; i++; continue; }
    if (ch === "'") { mode = 'single'; continue; }
    if (ch === '"') { mode = 'double'; continue; }
    if (ch === '`') { mode = 'template'; continue; }
    if (ch === '{') { braceDepth++; continue; }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceDepths.length && braceDepth === templateBraceDepths[templateBraceDepths.length - 1]) {
        templateBraceDepths.pop();
        mode = 'template';
      }
    }
  }
  return mode !== 'code';
}

function addBindingNames(target, clause) {
  for (const part of clause.split(',')) {
    const cleaned = part.replace(/^\s*type\s+/, '').trim();
    if (!cleaned) continue;
    const aliasMatch = /\bas\s+([$\p{ID_Start}][$\p{ID_Continue}]*)$/u.exec(cleaned)
      || /:\s*([$\p{ID_Start}][$\p{ID_Continue}]*)$/u.exec(cleaned)
      || /^([$\p{ID_Start}][$\p{ID_Continue}]*)$/u.exec(cleaned);
    if (aliasMatch) target.add(aliasMatch[1]);
  }
}

function collectDeclaredIdentifiers(text) {
  const declared = new Set();
  const sample = text.length > 262144 ? text.slice(0, 262144) : text;
  for (const match of sample.matchAll(/^\s*import\s+(?:type\s+)?([^;\n]+?)\s+from\s+['"][^'"]+['"]/gm)) {
    const clause = match[1].trim();
    const braceStart = clause.indexOf('{');
    const braceEnd = clause.lastIndexOf('}');
    if (braceStart !== -1 && braceEnd > braceStart) {
      addBindingNames(declared, clause.slice(braceStart + 1, braceEnd));
      const before = clause.slice(0, braceStart).replace(/,\s*$/, '').trim();
      if (before && /^[$\p{ID_Start}][$\p{ID_Continue}]*$/u.test(before)) declared.add(before);
    } else if (/^\*\s+as\s+([$\p{ID_Start}][$\p{ID_Continue}]*)$/u.test(clause)) {
      declared.add(clause.replace(/^\*\s+as\s+/, '').trim());
    } else if (/^[$\p{ID_Start}][$\p{ID_Continue}]*$/u.test(clause)) {
      declared.add(clause);
    }
  }
  for (const match of sample.matchAll(/\b(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(/g)) {
    addBindingNames(declared, match[1]);
  }
  for (const match of sample.matchAll(/\b(?:function\*?|class|const|let|var)\s+([$\p{ID_Start}][$\p{ID_Continue}]*)/gu)) {
    declared.add(match[1]);
  }
  return declared;
}

function collectNodeModuleAliases(text) {
  const aliases = new Map();
  for (const match of text.matchAll(/^\s*import\s+(?:\*\s+as\s+)?([$\p{ID_Start}][$\p{ID_Continue}]*)\s+from\s+['"](?:node:)?([a-z0-9/_-]+)['"]/gmu)) {
    if (NODE_MODULE_SET.has(match[2])) aliases.set(match[1], match[2]);
  }
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([$\p{ID_Start}][$\p{ID_Continue}]*)\s*=\s*require\s*\(\s*['"](?:node:)?([a-z0-9/_-]+)['"]\s*\)/gmu)) {
    if (NODE_MODULE_SET.has(match[2])) aliases.set(match[1], match[2]);
  }
  return aliases;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getStylePrefs(vscode, document) {
  const section = document.languageId?.startsWith('typescript') ? 'typescript' : 'javascript';
  const langPrefs = vscode.workspace.getConfiguration?.(section + '.preferences', document);
  const prettier = vscode.workspace.getConfiguration?.('prettier', document);
  const quoteStyle = langPrefs?.get?.('quoteStyle', 'double') || 'double';
  const q = quoteStyle === 'single' ? "'" : '"';
  const semi = prettier?.get?.('semi', false) === true ? ';' : '';
  return { q, semi, section };
}

function buildNodeImportEdit(vscode, document, symbolName, moduleSpec) {
  const text = document.getText();
  const modName = moduleSpec.replace(/^node:/, '');
  const modPattern = '(?:node:)?' + escapeRegExp(modName);
  const style = detectModuleStyle(document, text);
  const { q, semi } = getStylePrefs(vscode, document);

  if (style === 'esm') {
    const existingEsm = new RegExp(`^([ \\t]*import\\s+(?:[\\w$]+\\s*,\\s*)?\\{)([^}\\n]*)(\\}\\s*from\\s*['"]${modPattern}['"][ \\t]*;?.*)$`, 'm');
    const match = existingEsm.exec(text);
    if (match) {
      const inner = match[2];
      const existingNames = inner.split(',').map(item => item.trim().replace(/\s+as\s+.*/, ''));
      if (existingNames.includes(symbolName)) return null;
      const trimmedEnd = inner.replace(/\s+$/, '');
      const insertOffset = match.index + match[1].length + trimmedEnd.length;
      const needsComma = trimmedEnd.length > 0 && !trimmedEnd.endsWith(',');
      const insertion = needsComma ? ', ' + symbolName : (inner.length > 0 && trimmedEnd.length === 0 ? ' ' + symbolName : symbolName);
      return vscode.TextEdit.insert(document.positionAt(insertOffset), insertion);
    }
  } else {
    const existingCjs = new RegExp(`^([ \\t]*(?:const|let|var)\\s+\\{)([^}\\n]*)(\\}\\s*=\\s*require\\s*\\(\\s*['"]${modPattern}['"]\\s*\\)[ \\t]*;?.*)$`, 'm');
    const match = existingCjs.exec(text);
    if (match) {
      const inner = match[2];
      const existingNames = inner.split(',').map(item => item.trim().replace(/:.*/, ''));
      if (existingNames.includes(symbolName)) return null;
      const trimmedEnd = inner.replace(/\s+$/, '');
      const insertOffset = match.index + match[1].length + trimmedEnd.length;
      const needsComma = trimmedEnd.length > 0 && !trimmedEnd.endsWith(',');
      const insertion = needsComma ? ', ' + symbolName : (inner.length > 0 && trimmedEnd.length === 0 ? ' ' + symbolName : symbolName);
      return vscode.TextEdit.insert(document.positionAt(insertOffset), insertion);
    }
  }

  const lines = text.split(/\r?\n/);
  let insertLine = 0;
  if (lines[0]?.startsWith('#!')) insertLine = 1;
  while (insertLine < lines.length && (/^\s*['"]use strict['"]\s*;?\s*$/.test(lines[insertLine]) || !lines[insertLine].trim())) {
    if (!lines[insertLine].trim() && insertLine === 0) break;
    if (/^\s*['"]use strict['"]/.test(lines[insertLine])) insertLine++;
    else break;
  }
  let afterHeader = insertLine;
  for (let i = insertLine; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*import\b/.test(line) || (style === 'cjs' && /^\s*(?:const|let|var)\s+.*=\s*require\s*\(/.test(line))) {
      afterHeader = i + 1;
      continue;
    }
    if (!line.trim() || /^\s*\/\//.test(line)) continue;
    break;
  }
  if (afterHeader > insertLine) insertLine = afterHeader;

  const statement = style === 'esm'
    ? `import { ${symbolName} } from ${q}${moduleSpec}${q}${semi}`
    : `const { ${symbolName} } = require(${q}${moduleSpec}${q})${semi}`;
  if (insertLine < document.lineCount) {
    return vscode.TextEdit.insert(new vscode.Position(insertLine, 0), statement + '\n');
  }
  const lastLine = Math.max(0, document.lineCount - 1);
  return vscode.TextEdit.insert(document.lineAt(lastLine).range.end, '\n' + statement);
}

function matchesPrefixOrCamel(candidate, typed) {
  const lowerCand = candidate.toLowerCase();
  const lowerTyped = typed.toLowerCase();
  if (lowerCand.startsWith(lowerTyped)) return true;
  if (typed.length < 2) return false;
  let ti = 0;
  for (let ci = 0; ci < candidate.length && ti < typed.length; ci++) {
    const ch = candidate[ci];
    const isWordStart = ci === 0 || (ch >= 'A' && ch <= 'Z') || candidate[ci - 1] === '_';
    if (isWordStart && ch.toLowerCase() === lowerTyped[ti]) ti++;
  }
  return ti === typed.length;
}

function createNodeSuggestionsProvider(vscode, options = {}) {
  const checkNodeTypes = options.hasNodeTypes || (document =>
    document.uri?.scheme === 'file' && hasNodeTypes(document.uri.fsPath));

  function provideCompletionItems(document, position) {
    if (checkNodeTypes(document)) return;
    const line = document.lineAt(position.line).text;
    const beforeCursor = line.slice(0, position.character);
    const afterCursor = line.slice(position.character);
    const catalog = getNodeCatalog();

    // Context 1: Module specifier inside import ... from "..." or require("...")
    const specMatch = /(?:from|import|require\s*\()\s*(['"])(node:)?([a-z0-9/_-]*)$/i.exec(beforeCursor);
    if (specMatch) {
      const typedSpec = (specMatch[2] || '') + specMatch[3];
      const range = new vscode.Range(position.translate(0, -typedSpec.length), position);
      const kind = toCompletionKind(vscode, 'module');
      return catalog.modules.map(modName => {
        const spec = 'node:' + modName;
        const item = new vscode.CompletionItem(spec, kind);
        item.detail = 'Node.js built-in module';
        item.range = range;
        item.insertText = spec;
        item.filterText = spec + ' ' + modName;
        return item;
      });
    }

    // Context 2: Named import specifier inside import { ... } from "node:mod"
    if (/\bimport\s*(?:type\s+)?\{[^}]*$/i.test(beforeCursor)) {
      const fromAfter = /^[^}]*\}\s*from\s*['"](?:node:)?([a-z0-9/_-]+)['"]/i.exec(afterCursor);
      const fromMod = fromAfter?.[1];
      if (fromMod && catalog.membersByModule.has(fromMod)) {
        const typedNamed = beforeCursor.match(/[$\p{ID_Continue}]*$/u)?.[0] || '';
        const range = new vscode.Range(position.translate(0, -typedNamed.length), position);
        return catalog.membersByModule.get(fromMod).map(member => {
          const item = new vscode.CompletionItem(member.name, toCompletionKind(vscode, member.category, false));
          item.detail = 'node:' + fromMod;
          item.range = range;
          return item;
        });
      }
      return;
    }

    // Context 3: Member access on process., Buffer., or imported/required Node module alias
    const memberMatch = /(?:^|[^\p{ID_Continue}.$])([$\p{ID_Start}][$\p{ID_Continue}]*)\s*\.\s*([$\p{ID_Continue}]*)$/u.exec(beforeCursor);
    if (memberMatch) {
      const receiver = memberMatch[1];
      const memberTyped = memberMatch[2];
      const text = document.getText();
      const textUpToCursor = text.slice(0, document.offsetAt(position));
      if (isInCommentOrString(textUpToCursor)) return;
      let entries = catalog.globalMembers.get(receiver);
      let sourceLabel = 'Node.js global';
      if (!entries) {
        const aliases = collectNodeModuleAliases(text);
        const modName = aliases.get(receiver);
        if (!modName) return;
        entries = catalog.membersByModule.get(modName);
        sourceLabel = 'node:' + modName;
      }
      if (!entries?.length) return;
      const range = new vscode.Range(position.translate(0, -memberTyped.length), position);
      return entries.map(member => {
        const item = new vscode.CompletionItem(member.name, toCompletionKind(vscode, member.category, true));
        item.detail = sourceLabel;
        item.range = range;
        return item;
      });
    }

    // Context 4: Bare Node.js export auto-import
    const wordRange = document.getWordRangeAtPosition?.(position, /[$\p{ID_Continue}]+/u);
    const typed = wordRange
      ? document.getText(new vscode.Range(wordRange.start, position))
      : (beforeCursor.match(/[$\p{ID_Continue}]+$/u)?.[0] || '');
    if (typed.length < 2) return;
    const prefixStart = wordRange ? wordRange.start : position.translate(0, -typed.length);
    const beforeTokenOnLine = line.slice(0, prefixStart.character);
    if (/(?:\.|<\s*|\b(?:function\*?|class|const|let|var|import|export|type|interface)\s+)$/u.test(beforeTokenOnLine)) return;

    const section = document.languageId?.startsWith('typescript') ? 'typescript' : 'javascript';
    if (vscode.workspace.getConfiguration?.(section, document)?.get?.('suggest.autoImports', true) === false) return;

    const text = document.getText();
    if (text.length > 524288) return;
    const textUpToCursor = text.slice(0, document.offsetAt(prefixStart));
    if (isInCommentOrString(textUpToCursor)) return;

    const declared = collectDeclaredIdentifiers(text);
    const range = wordRange || new vscode.Range(prefixStart, position);
    const items = [];
    for (const entry of catalog.bareExports) {
      if (declared.has(entry.name) || !matchesPrefixOrCamel(entry.name, typed)) continue;
      const edit = buildNodeImportEdit(vscode, document, entry.name, entry.moduleSpec);
      if (!edit) continue;
      const item = new vscode.CompletionItem({ label: entry.name, description: entry.moduleSpec },
        toCompletionKind(vscode, entry.category, false));
      item.detail = "Auto import from '" + entry.moduleSpec + "'";
      item.range = range;
      item.insertText = entry.name;
      item.filterText = entry.name;
      item.sortText = 'z~node_' + entry.name;
      item.additionalTextEdits = [edit];
      items.push(item);
    }
    return items.length ? items : undefined;
  }

  function provideCodeActions(document, range) {
    if (checkNodeTypes(document)) return;
    const text = document.getText();
    if (text.length > 524288) return;
    const wordRange = document.getWordRangeAtPosition?.(range.start, /[$\p{ID_Continue}]+/u);
    if (!wordRange) return;
    const line = document.lineAt(wordRange.start.line).text;
    const beforeTokenOnLine = line.slice(0, wordRange.start.character);
    if (/\.\s*$/.test(beforeTokenOnLine)) return;
    const textUpToWord = text.slice(0, document.offsetAt(wordRange.start));
    if (isInCommentOrString(textUpToWord)) return;

    const symbolName = document.getText(wordRange);
    const entry = getNodeCatalog().bareByName.get(symbolName);
    if (!entry) return;
    const declared = collectDeclaredIdentifiers(text);
    if (declared.has(entry.name)) return;
    const edit = buildNodeImportEdit(vscode, document, entry.name, entry.moduleSpec);
    if (!edit) return;

    const action = new vscode.CodeAction(`Add import from "${entry.moduleSpec}"`, vscode.CodeActionKind.QuickFix);
    action.edit = new vscode.WorkspaceEdit();
    action.edit.set(document.uri, [edit]);
    action.isPreferred = true;
    return [action];
  }

  return { provideCompletionItems, provideCodeActions };
}

// The native TS provider completes an identifier at its own cursor position. After
// "unknown.member" its import is a Quick Fix on the receiver, not a member completion.
function registerImportSuggestions(vscode, context, options = {}) {
  const languages = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact'];
  const memberChain = /^(?:\s*\??\.\s*[$\p{ID_Continue}\u200c\u200d]*)+$/u;
  context.subscriptions.push(vscode.languages.registerCompletionItemProvider(languages, {
    async provideCompletionItems(document, position, token) {
      const line = document.lineAt(position.line).text;
      const diagnostic = vscode.languages.getDiagnostics(document.uri).find(entry => {
        const code = entry.code?.value ?? entry.code;
        const end = entry.range.end;
        return (code === 2304 || code === 2552) && entry.source === 'ts' &&
          end.line === position.line && end.character < position.character &&
          memberChain.test(line.slice(end.character, position.character));
      });
      if (!diagnostic) return;
      const section = document.languageId.startsWith('typescript') ? 'typescript' : 'javascript';
      if (!vscode.workspace.getConfiguration(section, document).get('suggest.autoImports', true)) return;
      const version = document.version;
      const fixes = await vscode.commands.executeCommand('vscode.executeCodeActionProvider',
        document.uri, diagnostic.range, vscode.CodeActionKind.QuickFix.value, 20);
      if (token.isCancellationRequested || document.version !== version) return;

      const typed = line.slice(0, position.character).match(/[$\p{ID_Continue}\u200c\u200d]+$/u)?.[0] || '';
      const range = new vscode.Range(position.translate(0, -typed.length), position);
      const items = [];
      for (const fix of fixes || []) {
        const entries = fix.edit?.entries();
        if (fix.disabled || entries?.length !== 1) continue;
        const [[uri, edits]] = entries;
        if (uri.toString() !== document.uri.toString() || !edits.length) continue;
        // Keep only native import declarations or additions to an existing named import.
        if (!edits.every(edit => {
          if (!edit.range.end.isBeforeOrEqual(diagnostic.range.start)) return false;
          if (/^\s*(?:import\b|(?:const|let|var)\s+[^;]+?=\s*require\s*\()/.test(edit.newText)) return true;
          const start = edit.range.start;
          const prefix = document.getText(new vscode.Range(new vscode.Position(Math.max(0, start.line - 30), 0), start));
          return /(?:^|\n)\s*import\s+(?:type\s+)?(?:[$\w]+\s*,\s*)?\{[^}]*$/u.test(prefix);
        })) continue;
        const item = new vscode.CompletionItem({ label: typed || document.getText(diagnostic.range), description: fix.title },
          vscode.CompletionItemKind.Reference);
        item.detail = fix.title;
        item.range = range;
        item.insertText = typed;
        item.additionalTextEdits = edits;
        items.push(item);
      }
      return items;
    },
  }));

  const nodeProvider = createNodeSuggestionsProvider(vscode, options);
  context.subscriptions.push(vscode.languages.registerCompletionItemProvider(
    languages,
    { provideCompletionItems: nodeProvider.provideCompletionItems },
    '.', '"', "'", ':'
  ));
  if (typeof vscode.languages?.registerCodeActionsProvider === 'function') {
    context.subscriptions.push(vscode.languages.registerCodeActionsProvider(
      languages,
      { provideCodeActions: nodeProvider.provideCodeActions },
      { providedCodeActionKinds: vscode.CodeActionKind?.QuickFix ? [vscode.CodeActionKind.QuickFix] : undefined }
    ));
  }
}

module.exports = {
  registerImportSuggestions,
  _nodeInternals: {
    NODE_MODULES,
    EXCLUDED_BARE_NAMES,
    getNodeCatalog,
    hasNodeTypes,
    clearNodeCaches,
    detectModuleStyle,
    isInCommentOrString,
    collectDeclaredIdentifiers,
    collectNodeModuleAliases,
    buildNodeImportEdit,
    matchesPrefixOrCamel,
    createNodeSuggestionsProvider,
  },
};
