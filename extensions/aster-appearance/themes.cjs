'use strict';
const fs = require('node:fs');
const path = require('node:path');
const palettes = require('./palettes.cjs');
const { codeInk } = require('./color.cjs');

// Every Aster palette is a contributed IDE theme with the id "Aster <name>", so
// workbench.colorTheme names it directly. Brightness and contrast, when moved
// away from 0, are the only colours written to settings: a token block scoped
// to that theme. Aster 1.x drew palettes over the plain Visual Studio themes;
// those blocks are removed when found.
const PREFIX = 'Aster ';
const LEGACY_BASE = { dark: 'Visual Studio Dark', light: 'Visual Studio Light' };
const KEYS = { colors: 'workbench.colorCustomizations', tokens: 'editor.tokenColorCustomizations', semantic: 'editor.semanticTokenColorCustomizations' };
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const PALETTE_META = palettes.map(([name, type]) => ({ name, type }));
const PALETTE_NAMES = palettes.map(([name]) => name);
const PALETTE_INDEX = new Map(PALETTE_NAMES.map((name, index) => [name.toLowerCase(), index]));
const loadedThemes = Array.from({ length: PALETTE_NAMES.length });
function loadThemeAt(index) {
  if (loadedThemes[index] === undefined) {
    loadedThemes[index] = JSON.parse(fs.readFileSync(path.join(__dirname, 'themes', slug(PALETTE_NAMES[index]) + '.json'), 'utf8'));
  }
  return loadedThemes[index];
}
let allThemesLoaded = false;
function getThemes() {
  if (!allThemesLoaded) {
    for (let i = 0; i < PALETTE_NAMES.length; i++) loadThemeAt(i);
    allThemesLoaded = true;
  }
  return loadedThemes;
}
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const themeId = theme => PREFIX + theme.name;

function find(name) {
  if (typeof name !== 'string') return undefined;
  let key = name.trim().toLowerCase();
  if (key.startsWith(PREFIX.toLowerCase())) key = key.slice(PREFIX.length);
  let index = PALETTE_INDEX.get(key);
  if (index === undefined) {
    const mapped = palettes.legacy[key];
    if (typeof mapped === 'string') index = PALETTE_INDEX.get(mapped.toLowerCase());
  }
  return index === undefined ? undefined : loadThemeAt(index);
}
// The palette behind a workbench.colorTheme value, only for Aster's own ids.
const fromColorTheme = value => typeof value === 'string' && value.startsWith(PREFIX) ? find(value) : undefined;

// Studio brightness and contrast, in percent. They retune only the code
// colours of an Aster palette; workbench colours stay exactly as designed.
const RANGE = { brightness: [-30, 30], contrast: [-20, 30] };
function tuning(value = {}) {
  return Object.fromEntries(Object.entries(RANGE).map(([key, [low, high]]) => {
    const number = Math.round(Number(value[key]) || 0);
    return [key, Math.min(high, Math.max(low, number))];
  }));
}

// Every token rule Aster writes into a theme block carries this name, so the
// rules a user adds to the same block are never taken for Aster's.
const TUNING_RULE = 'Aster Atelier · tuning';
const isTuningRule = rule => rule?.name === TUNING_RULE;

function blocks(theme, colorCustomizations, tuned = {}) {
  const general = new Set(Object.keys(object(colorCustomizations)).filter(key => !key.startsWith('[')));
  const { brightness, contrast } = tuning(tuned), background = theme.colors['editor.background'];
  const comments = new Set([theme.roles.comment, theme.roles.docComment]);
  const tokenInk = color => codeInk(color, background, brightness, contrast, comments.has(color));
  return {
    colors: Object.fromEntries(Object.entries(theme.colors).filter(([key]) => !general.has(key))),
    tokens: { textMateRules: theme.tokenColors.map(rule => ({ name: TUNING_RULE, scope: rule.scope, settings: { ...rule.settings, foreground: tokenInk(rule.settings.foreground) } })) },
    semantic: { enabled: theme.semanticHighlighting === true, rules: Object.fromEntries(Object.entries(theme.semanticTokenColors).map(([key, color]) => [key, tokenInk(color)])) },
  };
}

// A block is Aster's when it has the shape of one of its palettes (code colours
// may be retuned); anything else in a theme scope belongs to the user.
const scopes = rules => JSON.stringify((Array.isArray(rules) ? rules : []).map(rule => rule?.scope));
const tokenScopesCache = new WeakMap();
function themeTokenScopes(theme) {
  let cached = tokenScopesCache.get(theme);
  if (cached === undefined) {
    cached = scopes(theme.tokenColors);
    tokenScopesCache.set(theme, cached);
  }
  return cached;
}
const semanticKeysCache = new WeakMap();
function themeSemanticKeys(theme) {
  let cached = semanticKeysCache.get(theme);
  if (cached === undefined) {
    cached = JSON.stringify(Object.keys(theme.semanticTokenColors));
    semanticKeysCache.set(theme, cached);
  }
  return cached;
}
function owned(kind, block) {
  const value = object(block);
  const keys = Object.keys(value);
  if (kind === 'tokens') {
    if (keys.length !== 1 || !Array.isArray(value.textMateRules)) return false;
    const actualScopes = scopes(value.textMateRules);
    for (let i = 0; i < PALETTE_NAMES.length; i++) {
      if (actualScopes === themeTokenScopes(loadThemeAt(i))) return true;
    }
    return false;
  }
  if (kind === 'semantic') {
    if (value.enabled !== true || keys.length !== 2) return false;
    const actualRuleKeys = JSON.stringify(Object.keys(object(value.rules)));
    for (let i = 0; i < PALETTE_NAMES.length; i++) {
      if (actualRuleKeys === themeSemanticKeys(loadThemeAt(i))) return true;
    }
    return false;
  }
  if (!keys.length) return false;
  const entries = Object.entries(value);
  for (let i = 0; i < PALETTE_NAMES.length; i++) {
    const colors = loadThemeAt(i).colors;
    if (entries.every(([k, v]) => colors[k] === v)) return true;
  }
  return false;
}
// Aster 1.x wrote whole palettes (hundreds of colours, ~130 token rules) into
// the Visual Studio base-theme scopes; older palette versions had other values,
// so there the shape decides: only Aster keys, and far more than anyone types.
let allColorKeysCache = null;
let allSemanticKeysCache = null;
const getAllColorKeys = () => allColorKeysCache ||= new Set(getThemes().flatMap(theme => Object.keys(theme.colors)));
const getAllSemanticKeys = () => allSemanticKeysCache ||= new Set(getThemes().flatMap(theme => Object.keys(theme.semanticTokenColors)));
function legacyOwned(kind, block) {
  const value = object(block);
  if (kind === 'colors') {
    const keys = Object.keys(value);
    if (keys.length < 50) return false;
    const known = getAllColorKeys();
    return keys.every(key => known.has(key));
  }
  if (kind === 'tokens') return Object.keys(value).length === 1 && Array.isArray(value.textMateRules) && value.textMateRules.length >= 50
    && value.textMateRules.every(rule => rule?.scope && typeof rule.settings?.foreground === 'string');
  if (value.enabled !== true) return false;
  const ruleKeys = Object.keys(object(value.rules));
  if (ruleKeys.length < 10) return false;
  const known = getAllSemanticKeys();
  return ruleKeys.every(key => known.has(key));
}
const isLegacyScope = key => key === `[${LEGACY_BASE.dark}]` || key === `[${LEGACY_BASE.light}]`;
// Scopes Aster may own: the Aster 1.x base themes and every Aster theme id.
const asterScope = key => isLegacyScope(key) || /^\[Aster [^\]]+\]$/.test(key);
const ownedIn = (name, kind, block) => owned(kind, block) || (isLegacyScope(name) && legacyOwned(kind, block));

// What a user wrote into the block of an Aster theme, without Aster's own part.
// Aster's part: the named tuning rules (a block from Aster 2.0.0 has them unnamed,
// as the leading run of palette rules) and, in a semantic block Aster wrote (it
// holds every palette key), `enabled` and the palette keys. The block itself comes
// back when nothing in it is Aster's.
const without = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
function userPart(kind, theme, block) {
  const value = object(block);
  if (kind === 'tokens') {
    const rules = Array.isArray(value.textMateRules) ? value.textMateRules : [], palette = theme.tokenColors.length;
    const unnamed = !rules.some(isTuningRule) && scopes(rules.slice(0, palette)) === scopes(theme.tokenColors);
    const kept = rules.slice(unnamed ? palette : 0).filter(rule => !isTuningRule(rule));
    if (kept.length === rules.length) return value;
    const rest = without(value, ['textMateRules']);
    return kept.length ? { ...rest, textMateRules: kept } : rest;
  }
  const rules = object(value.rules), palette = Object.keys(theme.semanticTokenColors);
  if (!palette.every(key => Object.hasOwn(rules, key))) return value;
  const own = without(rules, palette), rest = without(value, ['enabled', 'rules']);
  return Object.keys(own).length ? { ...rest, rules: own } : rest;
}

// The short token keys (`comments`, `strings` …) are applied before textMateRules,
// so while tuning is on Aster repeats a user's short key after its own rules and
// the user's colour still wins. Scopes as the IDE maps them.
const TOKEN_GROUPS = {
  comments: ['comment', 'punctuation.definition.comment'],
  strings: ['string', 'meta.embedded.assembly'],
  keywords: ['keyword - keyword.operator', 'keyword.control', 'storage', 'storage.type'],
  numbers: ['constant.numeric'],
  types: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class'],
  functions: ['entity.name.function', 'support.function'],
  variables: ['variable', 'entity.name.variable'],
};
function withUser(kind, theme, aster, user) {
  if (kind === 'tokens') {
    const groups = Object.entries(TOKEN_GROUPS).flatMap(([group, scope]) => {
      const settings = typeof user[group] === 'string' ? { foreground: user[group] } : object(user[group]);
      return Object.keys(settings).length ? [{ name: TUNING_RULE, scope, settings: { ...settings } }] : [];
    });
    return { ...user, textMateRules: [...aster.textMateRules, ...groups, ...(Array.isArray(user.textMateRules) ? user.textMateRules : [])] };
  }
  // Palette keys follow the tuning; the user's other semantic keys stay and win.
  const palette = Object.keys(theme.semanticTokenColors);
  return { ...without(user, ['enabled', 'rules']), enabled: aster.enabled, rules: { ...aster.rules, ...without(object(user.rules), palette) } };
}
// Keeps only the user's part of a block; an emptied block leaves settings.json.
function keepUser(next, name, kind, theme) {
  const block = next[name];
  if (!block || typeof block !== 'object' || Array.isArray(block)) return;
  const user = userPart(kind, theme, block);
  if (user === block) return;
  if (Object.keys(user).length) next[name] = user;
  else delete next[name];
}

// The colour blocks after `theme` is on screen with `levels`. In the theme's own
// block the tuning (written only when tuned) comes first and the user's rules
// after it; other Aster theme blocks lose Aster's part and keep the user's.
function blockChanges(read, theme, levels) {
  const tuned = levels.brightness !== 0 || levels.contrast !== 0, scope = `[${themeId(theme)}]`;
  const desired = tuned ? blocks(theme, {}, levels) : null;
  const changes = {};
  for (const [kind, key] of Object.entries(KEYS)) {
    const current = object(read(key)), next = { ...current };
    for (const [name, block] of Object.entries(current)) {
      if (!asterScope(name) || name === scope) continue;
      const other = kind !== 'colors' && !isLegacyScope(name) ? fromColorTheme(name.slice(1, -1)) : undefined;
      if (other) keepUser(next, name, kind, other);
      else if (ownedIn(name, kind, block)) delete next[name];
    }
    if (kind !== 'colors') {
      if (desired) next[scope] = withUser(kind, theme, desired[kind], userPart(kind, theme, next[scope]));
      else keepUser(next, scope, kind, theme);
    }
    if (!same(next, current)) changes[key] = next;
  }
  return changes;
}

// The settings that put `theme` on screen, in the order they are written: the
// colour blocks first, the theme last, so a switch shows one finished repaint.
function themeChanges(read, theme, tuned) {
  const levels = tuning(tuned || { brightness: read('asterAppearance.brightness'), contrast: read('asterAppearance.contrast') });
  const changes = { ...blockChanges(read, theme, levels), 'workbench.colorTheme': themeId(theme), 'asterAppearance.theme': theme.name };
  if (tuned) {
    changes['asterAppearance.brightness'] = levels.brightness;
    changes['asterAppearance.contrast'] = levels.contrast;
  }
  return changes;
}

// The palette to restore at startup: an Aster theme in workbench.colorTheme, an
// Aster 1.x palette drawn over a Visual Studio base theme, or an earlier
// contributed label (unless another extension really provides that theme).
function pending(read, contributed = () => false) {
  const selected = read('workbench.colorTheme');
  const own = fromColorTheme(selected);
  if (own) return own;
  const recorded = find(read('asterAppearance.theme'));
  if (recorded && selected === LEGACY_BASE[recorded.type]) return recorded;
  return contributed(selected) ? undefined : find(selected);
}

// Settings written by Aster 1.x, moved to the 2.0 model (used by setup before the
// IDE starts): the palette drawn over a Visual Studio theme becomes its own
// theme, and the old colour blocks are removed. A Visual Studio base without its
// palette becomes the default Aster theme of the same kind, so light stays light.
// Returns the changed keys.
const LEGACY_DEFAULT = { dark: 'One Dark Pro', light: 'One Light' };
function migrateLegacy(settings) {
  const changes = {}, recorded = find(settings['asterAppearance.theme']);
  const base = Object.keys(LEGACY_BASE).find(type => LEGACY_BASE[type] === settings['workbench.colorTheme']);
  if (base) changes['workbench.colorTheme'] = themeId(recorded?.type === base ? recorded : find(LEGACY_DEFAULT[base]));
  for (const [kind, key] of Object.entries(KEYS)) {
    const current = object(settings[key]), next = { ...current };
    for (const [name, block] of Object.entries(current)) if (isLegacyScope(name) && ownedIn(name, kind, block)) delete next[name];
    if (!same(next, current)) changes[key] = next;
  }
  return changes;
}

const exported = { PREFIX, LEGACY_BASE, KEYS, PALETTE_META, RANGE, find, fromColorTheme, themeId, tuning, blocks, owned, legacyOwned, blockChanges, themeChanges, pending, migrateLegacy };
Object.defineProperty(exported, 'THEMES', { enumerable: true, get: getThemes });
module.exports = exported;
