'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readable, syntaxInk, jsxInk, JSX_TAG_SCOPES, commentColor, toOklch } = require('./color.cjs');

const SECTIONS = [{ name: 'Стартовые темы VS Code' }, { name: 'Тёмные', kind: 'dark' }, { name: 'Светлые', kind: 'light' }];

// #rgb, #rgba, #rrggbb and #rrggbbaa become #rrggbb; anything else is refused.
function hex(value) {
  if (typeof value !== 'string') return null;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])[0-9a-f]?$/i.exec(value);
  if (short) return ('#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3]).toLowerCase();
  return /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value) ? value.slice(0, 7).toLowerCase() : null;
}

// Background, text and five code roles; only plain hex colours reach the page.
const KEYS = ['background', 'foreground', 'keyword', 'function', 'string', 'type', 'comment'];
function clean(swatch, kind) {
  const fallback = kind === 'light' ? { background: '#ffffff', foreground: '#1f1f1f' } : { background: '#1f1f1f', foreground: '#d4d4d4' };
  const background = hex(swatch.background) || fallback.background, foreground = hex(swatch.foreground) || fallback.foreground;
  return Object.fromEntries(KEYS.map(key => [key, key === 'background' ? background : key === 'foreground' ? foreground : hex(swatch[key]) || foreground]));
}

function asterSwatch(theme) {
  const roles = theme.roles || {};
  return { ...clean({ background: theme.colors?.['editor.background'], foreground: theme.colors?.['editor.foreground'],
    keyword: roles.keyword, function: roles.functionCall, string: roles.string, type: roles.type, comment: roles.comment }, theme.type), ...chrome(theme.colors) };
}

function chrome(colors = {}) {
  const roles = { sidebar: 'sideBar.background', sidebarText: 'sideBar.foreground', tabs: 'editorGroupHeader.tabsBackground', border: 'panel.border' };
  return Object.fromEntries(Object.entries(roles).map(([role, key]) => [role, hex(colors[key])]).filter(([, color]) => color));
}
// The code roles the studio's previews colour. An Aster palette gives its own
// role colours (the page retunes them live); an IDE theme its card colours.
const CODE_ROLES = ['keyword', 'functionDeclaration', 'functionCall', 'variable', 'parameter', 'property', 'type', 'string', 'constant',
  'operator', 'component', 'attribute', 'comment'];
const asterCode = theme => Object.fromEntries(CODE_ROLES.map(role => [role, theme.roles[role]]));
const CARD_ROLES = { keyword: 'keyword', functionDeclaration: 'function', functionCall: 'function', type: 'type', component: 'component', string: 'string', comment: 'comment' };
const builtinCode = swatch => Object.fromEntries(CODE_ROLES.map(role => [role, swatch[CARD_ROLES[role]] || swatch.foreground]));

// A gallery card: the option with its colours, its section and the OKLab
// lightness of its editor background.
function card(option, swatch, code = builtinCode(swatch)) {
  const section = (option.featured ? SECTIONS[0] : SECTIONS.find(item => item.kind === (option.kind === 'light' ? 'light' : 'dark'))).name;
  return { ...option, swatch, code, section, lightness: Number(toOklch(swatch.background)[0].toFixed(4)) };
}
const arrange = cards => SECTIONS.flatMap(({ name, kind }) => {
  const section = cards.filter(item => item.section === name);
  return kind ? section.sort((a, b) => a.lightness - b.lightness) : section;
});

// The IDE's own theme files are JSON with comments and trailing commas.
function parseJsonc(text) {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const strippedParts = [];
  let inString = false, escaped = false, segStart = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '/' && input[i + 1] === '/') {
      if (i > segStart) strippedParts.push(input.slice(segStart, i));
      while (i < input.length && input[i] !== '\n') i++;
      if (i < input.length) strippedParts.push('\n');
      segStart = i + 1;
    } else if (ch === '/' && input[i + 1] === '*') {
      if (i > segStart) strippedParts.push(input.slice(segStart, i));
      strippedParts.push(' ');
      const end = input.indexOf('*/', i + 2);
      i = end < 0 ? input.length : end + 1;
      segStart = i + 1;
    }
  }
  if (segStart < input.length) strippedParts.push(input.slice(segStart));
  const stripped = strippedParts.length === 1 ? strippedParts[0] : strippedParts.join('');
  const cleanedParts = [];
  inString = false; escaped = false; segStart = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (!inString && ch === ',') {
      let after = i + 1;
      while (after < stripped.length && (stripped[after] === ' ' || stripped[after] === '\t' || stripped[after] === '\r' || stripped[after] === '\n')) after++;
      if (stripped[after] === '}' || stripped[after] === ']') {
        if (i > segStart) cleanedParts.push(stripped.slice(segStart, i));
        segStart = i + 1;
        continue;
      }
    }
    if (inString && escaped) escaped = false;
    else if (inString && ch === '\\') escaped = true;
    else if (ch === '"') inString = !inString;
  }
  if (segStart < stripped.length) cleanedParts.push(stripped.slice(segStart));
  return JSON.parse(cleanedParts.length === 1 ? cleanedParts[0] : cleanedParts.join(''));
}

// A theme file can include another; its own entries come after the included ones and win.
function readTheme(file, depth = 0) {
  const json = parseJsonc(fs.readFileSync(file, 'utf8'));
  const base = typeof json.include === 'string' && depth < 5
    ? readTheme(path.resolve(path.dirname(file), json.include), depth + 1) : { colors: {}, tokenColors: [], semanticTokenColors: {} };
  return { colors: { ...base.colors, ...json.colors },
    tokenColors: [...base.tokenColors, ...(Array.isArray(json.tokenColors) ? json.tokenColors : [])],
    semanticTokenColors: { ...base.semanticTokenColors, ...json.semanticTokenColors } };
}

const SCOPES = {
  keyword: ['keyword', 'keyword.control', 'storage.type', 'storage'],
  function: ['entity.name.function', 'support.function'],
  string: ['string', 'string.quoted'],
  type: ['entity.name.type', 'support.type', 'entity.name.class', 'support.class'],
  comment: ['comment', 'punctuation.definition.comment'],
};
function scopeColor(tokenColors, scopes) {
  for (const wanted of scopes) {
    let found;
    for (const entry of tokenColors) {
      const list = Array.isArray(entry?.scope) ? entry.scope : typeof entry?.scope === 'string' ? entry.scope.split(',') : [];
      if (list.some(scope => String(scope).trim() === wanted) && hex(entry.settings?.foreground)) found = entry.settings.foreground;
    }
    if (found) return found;
  }
  return undefined;
}
function semanticColor(tokens, role) {
  const value = tokens[role];
  return typeof value === 'string' ? value : value?.foreground;
}

// The IDE ships its theme files with the extension that contributes them.
function builtinTheme(option, extensions = []) {
  for (const extension of extensions) {
    const contributed = (extension.packageJSON?.contributes?.themes || []).find(item => (item.id || item.label) === option.value);
    if (!contributed || typeof contributed.path !== 'string' || typeof extension.extensionPath !== 'string') continue;
    try { return readTheme(path.join(extension.extensionPath, contributed.path)); } catch { return null; }
  }
  return null;
}

// Native themes keep their readable, non-diagnostic syntax colours. Comments use 5:1 contrast.
const READABLE_RULE = 'Aster Atelier · readable';
const COMMENT_SCOPES = ['comment', 'punctuation.definition.comment', 'comment.block.documentation',
  'comment.block.documentation punctuation.definition.comment', 'storage.type.class.jsdoc',
  'punctuation.definition.block.tag.jsdoc', 'variable.other.jsdoc', 'entity.name.type.instance.jsdoc'];
const isComment = scope => /(?:^|[.\s])comment(?:[.\s]|$)|jsdoc/.test(scope);
const isDiagnostic = scope => /(?:^|\s)(?:invalid|markup\.deleted)(?:[.\s]|$)/.test(scope);
const builtinAccent = theme => hex(theme.colors?.focusBorder) || hex(theme.colors?.['textLink.foreground'])
  || hex(scopeColor(theme.tokenColors || [], SCOPES.keyword)) || undefined;
const builtinForeground = (theme, kind, background) => syntaxInk(hex(theme.colors?.['editor.foreground'])
  || hex(theme.tokenColors?.find(entry => entry.scope === undefined)?.settings?.foreground)
  || (kind === 'light' ? '#1f1f1f' : '#d4d4d4'), background, builtinAccent(theme), 7);
function builtinComment(theme, kind, background) {
  const source = hex(semanticColor(theme.semanticTokenColors || {}, 'comment'))
    || hex(scopeColor(theme.tokenColors || [], SCOPES.comment)) || (kind === 'light' ? '#008000' : '#6a9955');
  return commentColor(source, background);
}
function builtinJsx(theme, background) {
  const tokens = theme.tokenColors || [];
  const tag = scopeColor(tokens, [...JSX_TAG_SCOPES, 'entity.name.tag']);
  return jsxInk(background, tag, theme.colors?.focusBorder, theme.colors?.['textLink.foreground'],
    scopeColor(tokens, SCOPES.type));
}
function readableRules(theme, kind) {
  if (!theme) return [];
  const background = hex(theme.colors?.['editor.background']) || (kind === 'light' ? '#ffffff' : '#1e1e1e');
  const accent = builtinAccent(theme);
  const rules = (theme.tokenColors || []).flatMap(rule => {
    const colour = hex(rule?.settings?.foreground);
    if (!colour || rule.scope === undefined) return [];
    const scopes = [].concat(rule.scope).flatMap(scope => String(scope).split(',')).map(scope => scope.trim()).filter(Boolean);
    const groups = new Map();
    for (const scope of scopes) {
      const comment = isComment(scope);
      const foreground = comment ? commentColor(colour, background) : isDiagnostic(scope) ? readable(colour, background)
        : syntaxInk(colour, background, accent, 4.6, /(?:^|\s)string(?:[.\s]|$)/.test(scope));
      if (foreground === colour && !comment) continue;
      if (!groups.has(foreground)) groups.set(foreground, []);
      groups.get(foreground).push(scope);
    }
    return [...groups].map(([foreground, selected]) => ({ name: READABLE_RULE,
      scope: selected.length === scopes.length ? rule.scope : selected, settings: { foreground } }));
  });
  rules.push({ name: READABLE_RULE, scope: ['source', 'text.html', 'text.xml'], settings: { foreground: builtinForeground(theme, kind, background) } },
    { name: READABLE_RULE, scope: JSX_TAG_SCOPES, settings: { foreground: builtinJsx(theme, background) } },
    { name: READABLE_RULE, scope: COMMENT_SCOPES, settings: { foreground: builtinComment(theme, kind, background) } });
  return rules;
}

function readableSemanticRules(theme, kind) {
  if (!theme) return {};
  const background = hex(theme.colors?.['editor.background']) || (kind === 'light' ? '#ffffff' : '#1e1e1e');
  const accent = builtinAccent(theme);
  const rules = { comment: builtinComment(theme, kind, background) };
  for (const [selector, style] of Object.entries(theme.semanticTokenColors || {})) {
    const colour = hex(typeof style === 'string' ? style : style?.foreground);
    if (!colour || selector === 'comment' || isDiagnostic(selector)) continue;
    const foreground = syntaxInk(colour, background, accent, 4.6, selector.startsWith('string'));
    if (foreground === colour) continue;
    rules[selector] = typeof style === 'string' ? foreground : { ...style, foreground };
  }
  return rules;
}

function builtinSwatch(option, extensions = []) {
  const theme = builtinTheme(option, extensions) || { colors: {}, tokenColors: [], semanticTokenColors: {} };
  const global = theme.tokenColors.find(entry => entry && entry.scope === undefined && entry.settings)?.settings || {};
  const color = role => scopeColor(theme.tokenColors, SCOPES[role]) || semanticColor(theme.semanticTokenColors, role);
  const swatch = clean({ background: theme.colors['editor.background'] || global.background, foreground: theme.colors['editor.foreground'] || global.foreground,
    keyword: color('keyword'), function: color('function'), string: color('string'), type: color('type'), comment: color('comment') }, option.kind);
  if (option.userTheme || /high contrast/i.test(option.label || option.value)) {
    swatch.component = scopeColor(theme.tokenColors, [...JSX_TAG_SCOPES, 'entity.name.tag']) || swatch.foreground;
  } else {
    const accent = builtinAccent(theme);
    for (const key of ['keyword', 'function', 'string', 'type']) {
      swatch[key] = syntaxInk(swatch[key], swatch.background, accent, 4.6, key === 'string');
    }
    swatch.foreground = builtinForeground(theme, option.kind, swatch.background);
    swatch.comment = builtinComment(theme, option.kind, swatch.background);
    swatch.component = builtinJsx(theme, swatch.background);
  }
  return { ...swatch, ...chrome(theme.colors) };
}

module.exports = { SECTIONS, KEYS, CODE_ROLES, READABLE_RULE, hex, card, arrange, asterSwatch, asterCode, builtinTheme, builtinSwatch, readableRules, readableSemanticRules, parseJsonc, readTheme };
