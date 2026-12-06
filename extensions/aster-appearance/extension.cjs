'use strict';
const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Buffer } = require('node:buffer');
const { exportAppearance, importAppearance } = require('./appearance.cjs');
const fonts = require('./fonts.json');
const service = require('./font-service.cjs');
const themes = require('./themes.cjs');
const uiStyle = require('./ui-style.cjs');
const swatches = require('./swatches.cjs');
const { createStudio } = require('./studio.cjs');
const {SHARED,FONT_FAMILY_KEYS,FONT_STYLES,LEGACY_STYLES,styleSettings,snapshot,updateGlobal,validate} = require('./appearance.cjs');
let queue = Promise.resolve();
function enqueue(action) { const result = queue.then(action); queue=result.catch(()=>{});return result; }
const read = key => vscode.workspace.getConfiguration(undefined,null).get(key);
// Colour customizations start from the user's own global value, so a
// workspace value is never copied into it; other settings are read as in effect.
const OBJECTS = new Set(Object.values(themes.KEYS));
const reader = settings => key => OBJECTS.has(key) ? settings.global(key) : settings.get(key);
// A change computed on top of another one that is not written yet.
const overlay = (settings, changes) => ({ get: key => key in changes ? changes[key] : settings.get(key),
  global: key => key in changes ? changes[key] : settings.global(key) });

const contributedThemes = (extensions = vscode.extensions?.all || []) => extensions.flatMap(extension => extension.packageJSON?.contributes?.themes || []);
const STARTER_THEMES = [
  ['Dark Modern', 'dark', 'Default Dark Modern'], ['Solarized Dark', 'dark'],
  ['Light Modern', 'light', 'Default Light Modern'], ['Solarized Light', 'light'],
];
const EXTRA_THEMES = [
  ['Dark+', 'dark', 'Default Dark+'], ['Light+', 'light', 'Default Light+'],
  ['Dark 2026', 'dark'], ['Light 2026', 'light'],
  ['Dark High Contrast', 'dark', 'Default High Contrast'], ['Light High Contrast', 'light', 'Default High Contrast Light'],
];
function builtinThemeOptions(extensions = vscode.extensions?.all || [], definitions, featured = false) {
  const ids = new Set(contributedThemes(extensions).map(theme => theme.id || theme.label));
  return definitions.flatMap(([label, kind, earlierId]) => {
    const value = [label, earlierId].find(id => id && ids.has(id));
    return value ? [{ label, value, kind, builtin: true, featured }] : [];
  });
}
const nativeThemeOptions = extensions => builtinThemeOptions(extensions, STARTER_THEMES, true);
const vscodeThemeOptions = extensions => builtinThemeOptions(extensions, EXTRA_THEMES);
function findBuiltinOption(value, extensions = vscode.extensions?.all || []) {
  if (typeof value !== 'string' || !value || value.startsWith(themes.PREFIX)) return undefined;
  const def = [...STARTER_THEMES, ...EXTRA_THEMES].find(([label, , earlierId]) => label === value || earlierId === value);
  if (!def) return undefined;
  const [label, kind, earlierId] = def;
  const ids = new Set(contributedThemes(extensions).map(theme => theme.id || theme.label));
  const resolved = [label, earlierId].find(id => id && ids.has(id));
  return resolved === value ? { label, value, kind, builtin: true } : undefined;
}
function themeOptions() {
  return [...nativeThemeOptions(), ...vscodeThemeOptions(),
    ...themes.PALETTE_META.map(theme => ({ label: theme.name, value: theme.name, kind: theme.type, builtin: false }))];
}
// The studio cards show each theme in its real colours; the IDE's theme files
// are read once per session.
const builtinSwatches = new Map();
function builtinSwatch(option) {
  if (!builtinSwatches.has(option.value)) builtinSwatches.set(option.value, swatches.builtinSwatch(option, vscode.extensions?.all || []));
  return builtinSwatches.get(option.value);
}
const card = option => {
  const aster = !option.builtin && themes.find(option.value);
  return aster ? swatches.card(option, swatches.asterSwatch(aster), swatches.asterCode(aster)) : swatches.card(option, builtinSwatch(option));
};
// Keep the starter choices first and sort the remaining themes by brightness.
let gallery;
const themeGallery = () => gallery ||= swatches.arrange(themeOptions().map(card));
// A theme chosen outside the studio gets a card of its own in its section.
function outsideCard(value) {
  const kind = [vscode.ColorThemeKind?.Light ?? 1, vscode.ColorThemeKind?.HighContrastLight ?? 4].includes(vscode.window?.activeColorTheme?.kind) ? 'light' : 'dark';
  return card({ label: value, value, kind, builtin: true, userTheme: true });
}
// The studio names an Aster theme by its palette; an Aster 1.x palette drawn
// over its Visual Studio base (before the startup migration) counts as well.
function currentTheme(get = read) {
  const selected = get('workbench.colorTheme'), own = themes.fromColorTheme(selected);
  if (own) return own.name;
  const aster = themes.find(get('asterAppearance.theme'));
  return aster && selected === themes.LEGACY_BASE[aster.type] ? aster.name : selected;
}
// The theme block lifts low-contrast colours and sets JSX accents. Personal rules follow it.
const readableCache = new Map();
function readableChanges(value, settings) {
  if (typeof value !== 'string' || !value || value.startsWith(themes.PREFIX) || /high contrast/i.test(value)) return {};
  const option = findBuiltinOption(value);
  if (!option || /high contrast/i.test(option.label)) return {};
  if (!readableCache.has(value)) {
    const native = swatches.builtinTheme(option, vscode.extensions?.all || []);
    readableCache.set(value, { textMate: swatches.readableRules(native, option.kind), semantic: swatches.readableSemanticRules(native, option.kind) });
  }
  const adapted = readableCache.get(value);
  const before = settings.global('editor.tokenColorCustomizations') || {}, all = { ...before }, scope = `[${value}]`;
  const block = { ...(all[scope] && typeof all[scope] === 'object' ? all[scope] : {}) };
  const personal = (Array.isArray(block.textMateRules) ? block.textMateRules : []).filter(rule => rule?.name !== swatches.READABLE_RULE);
  const rules = [...adapted.textMate, ...personal];
  if (rules.length) block.textMateRules = rules; else delete block.textMateRules;
  if (Object.keys(block).length) all[scope] = block; else delete all[scope];
  const changes = JSON.stringify(all) === JSON.stringify(before) ? {} : { 'editor.tokenColorCustomizations': all };
  const semantic = settings.global('editor.semanticTokenColorCustomizations') || {}, selected = semantic[scope] || {};
  const missing = Object.entries(adapted.semantic).filter(([key]) => !Object.hasOwn(selected.rules || {}, key) && !Object.hasOwn(semantic.rules || {}, key));
  if (missing.length) {
    changes['editor.semanticTokenColorCustomizations'] = { ...semantic,
      [scope]: { ...selected, rules: { ...selected.rules, ...Object.fromEntries(missing) } } };
  }
  return changes;
}
// One click writes only the keys that change; nothing is read twice.
function themeChanges(value, settings) {
  const option = themeGallery().find(item => item.value === value);
  if (!option) throw new Error('Темы «' + value + '» нет в галерее.');
  if (!option.builtin) return themes.themeChanges(reader(settings), themes.find(value));
  // The readable rules come first: the theme switch is the one visible repaint.
  return { ...readableChanges(value, settings), 'workbench.colorTheme': value, 'asterAppearance.theme': '' };
}
function applyTheme(value) {
  const settings = snapshot(vscode);
  return updateGlobal(vscode, themeChanges(value, settings), settings);
}
// Brightness and contrast retune the Aster palette that is on now.
function applyTune(tuned) {
  for (const key of ['brightness', 'contrast']) validate({ key, value: tuned?.[key] }, fonts);
  const settings = snapshot(vscode), aster = themes.find(currentTheme(settings.get));
  if (!aster) throw new Error('Яркость и контраст меняют только темы Aster.');
  return updateGlobal(vscode, themes.themeChanges(reader(settings), aster, { brightness: tuned.brightness, contrast: tuned.contrast }), settings);
}
function writeUiStyle() {
  if (!uiStyle.addonReady(vscode.env?.appRoot)) return { unavailable: true };
  try {
    const result = uiStyle.write(vscode.env.appRoot, { uiFont: read('asterAppearance.uiFont') === true, family: read('editor.fontFamily') });
    if (result.skipped) console.warn('Aster Atelier interface font: ' + result.skipped);
    return result;
  } catch (error) { console.warn('Aster Atelier interface font: ' + error.message); return { error: error.message }; }
}
// A bundled font is written to every font surface with its coding ligatures on.
function fontChanges(font, weight) {
  const family = `'${font.family}', monospace`;
  return {...Object.fromEntries(FONT_FAMILY_KEYS.map(key => [key, family])), 'editor.fontLigatures': font.fontFeatures || true,
    'editor.fontWeight': String(weight), 'terminal.integrated.fontWeight': weight};
}
// `name` is a FONT_STYLES value (true/false still mean italic/normal); the
// recorded style tells which bold flags Aster set.
function styleChanges(name, settings = snapshot(vscode)) {
  const known = value => FONT_STYLES.some(item => item.value === value);
  const previous = known(settings.get('asterAppearance.fontStyle')) ? settings.get('asterAppearance.fontStyle') : 'normal';
  const style = styleSettings({ text: settings.global('editor.tokenColorCustomizations'), semantic: settings.global('editor.semanticTokenColorCustomizations') },
    typeof name === 'boolean' ? name : known(name) ? name : 'normal', previous);
  return { 'editor.tokenColorCustomizations': style.text, 'editor.semanticTokenColorCustomizations': style.semantic };
}
// After an update, or a theme chosen in the IDE's own picker, the chosen style
// and the readable colours still apply. A weight preset saved by Aster 1.5-1.7
// becomes its weight and the plain or italic style.
async function syncLook() {
  const settings = snapshot(vscode), legacy = LEGACY_STYLES[settings.get('asterAppearance.fontStyle')];
  const migrated = legacy ? { 'asterAppearance.fontStyle': legacy[0], 'editor.fontWeight': String(legacy[1]), 'terminal.integrated.fontWeight': legacy[1] } : {};
  const style = styleChanges(legacy ? legacy[0] : settings.get('asterAppearance.fontStyle'), settings);
  const readable = readableChanges(settings.get('workbench.colorTheme'), overlay(settings, style));
  return updateGlobal(vscode, { ...migrated, ...style, ...readable }, settings);
}
// Startup: keeps the Aster theme in workbench.colorTheme consistent (recorded
// palette, tuning block), migrates an Aster 1.x palette drawn over a Visual
// Studio base theme to its own theme, and maps removed palettes to kept ones.
async function syncTheme() {
  const settings = snapshot(vscode);
  const names = new Set(contributedThemes().flatMap(theme => [theme.id, theme.label]).filter(name => typeof name === 'string' && !name.startsWith(themes.PREFIX)));
  const explicit = key => key === 'workbench.colorTheme' ? settings.global(key) : settings.get(key);
  const theme = themes.pending(explicit, name => names.has(name));
  if (!theme) return 0;
  // Values that already match are not written back: a newer choice made while
  // this sync runs must not be replaced by the one that started it.
  const changes = themes.themeChanges(reader(settings), theme);
  if (settings.get('asterAppearance.theme') === theme.name) delete changes['asterAppearance.theme'];
  if (explicit('workbench.colorTheme') === themes.themeId(theme)) delete changes['workbench.colorTheme'];
  return updateGlobal(vscode, changes, settings);
}
// A palette or tuning edited in settings.json (or another window): the recorded
// palette goes on screen with the current brightness and contrast.
async function syncPalette() {
  const settings = snapshot(vscode);
  const theme = themes.find(settings.get('asterAppearance.theme')) || themes.fromColorTheme(settings.get('workbench.colorTheme'));
  return theme ? updateGlobal(vscode, themes.themeChanges(reader(settings), theme), settings) : 0;
}
// A theme chosen in the IDE's own picker: an Aster theme records its palette
// and tuning; an IDE theme gets its readable comment colours, and the palette
// recorded before is cleared, as the studio does, so the next start keeps it.
async function followTheme() {
  const settings = snapshot(vscode), selected = settings.get('workbench.colorTheme'), own = themes.fromColorTheme(selected);
  if (own) return updateGlobal(vscode, themes.themeChanges(reader(settings), own), settings);
  const changes = readableChanges(selected, settings);
  if (settings.get('asterAppearance.theme')) changes['asterAppearance.theme'] = '';
  return updateGlobal(vscode, changes, settings);
}
// Navigation never applies anything; only a click or Enter writes the theme.
function pickTheme() {
  const picker = vscode.window.createQuickPick(), current = currentTheme();
  const group = (label, list) => list.length ? [{ label, kind: vscode.QuickPickItemKind?.Separator ?? -1 }, ...list] : [];
  const item = option => ({ label: option.label, description: option.value === current ? 'текущая' : option.builtin ? 'тема IDE' : '', option });
  const options = themeGallery();
  picker.items = swatches.SECTIONS.flatMap(({ name }) => group(name, options.filter(o => o.section === name).map(item)));
  picker.placeholder = 'Тема меняется только по клику или Enter';
  picker.onDidAccept(() => {
    const picked = picker.selectedItems[0]?.option;
    picker.hide();
    if (picked) void enqueue(() => applyTheme(picked.value)).catch(error => vscode.window.showErrorMessage('Aster Atelier: тема не применена: ' + error.message));
  });
  picker.onDidHide?.(() => picker.dispose?.());
  picker.show();
}

async function showStarterStudio(context, studio) {
  const seen = 'starterStudioShown';
  if (context.globalState.get?.(seen)) return;
  const file = path.join(os.homedir(), '.vscode-workstation', 'config', 'workstation-setup', 'editor-profile.json');
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  if (plan?.onboardTheme !== true) return;
  if (nativeThemeOptions().length !== STARTER_THEMES.length) return;
  const storage = context.globalStorageUri.fsPath;
  const marker = path.join(storage, 'starter-studio-shown');
  await fs.promises.mkdir(storage, { recursive: true });
  try { await fs.promises.writeFile(marker, '', { flag: 'wx' }); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try { studio.open(); }
  catch (error) { await fs.promises.unlink(marker); throw error; }
  await context.globalState.update(seen, true);
}

// Settings events are collected for 150 ms and handled once. Every handler is
// idempotent, so the events of the extension's own writes change nothing more.
const WATCHED = {
  theme: ['workbench.colorTheme'],
  palette: ['asterAppearance.theme', 'asterAppearance.brightness', 'asterAppearance.contrast'],
  look: ['asterAppearance.fontStyle'],
  uiStyle: ['asterAppearance.uiFont', 'editor.fontFamily'],
  studio: SHARED,
};
const IMPORT_GRACE_MS = 250;
function isImporting(importing, key) {
  const until = importing.get(key);
  if (until === undefined) return false;
  if (Date.now() <= until) return true;
  importing.delete(key);
  return false;
}
function watchSettings(studio, importing) {
  const due = new Set();
  let timer;
  async function handle(jobs) {
    if (jobs.includes('theme')) await followTheme();
    else if (jobs.includes('palette')) await syncPalette();
    if (jobs.includes('look')) await syncLook();
    if (jobs.includes('uiStyle')) writeUiStyle();
    if (jobs.includes('studio')) await studio.update();
  }
  const listener = vscode.workspace.onDidChangeConfiguration(event => {
    for (const [job, keys] of Object.entries(WATCHED)) {
      if (keys.some(key => event.affectsConfiguration(key) && !isImporting(importing, key))) due.add(job);
    }
    if (!due.size) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const jobs = [...due]; due.clear();
      enqueue(() => handle(jobs)).catch(error => console.warn('Aster Atelier settings: ' + error.message));
    }, 150);
  });
  const extensions = vscode.extensions?.onDidChange?.(() => {
    gallery = undefined; builtinSwatches.clear(); readableCache.clear();
    void enqueue(() => studio.update()).catch(() => {});
  });
  return { dispose() { clearTimeout(timer); listener.dispose(); extensions?.dispose(); } };
}

// Bundled fonts are installed once per font version for this OS user; the
// notice appears only for fonts installed now.
async function installBundledFonts(context) {
  const result = await service.ensureBundled(context.extensionPath, fonts, context.globalStorageUri.fsPath);
  for (const failure of result.failed) console.warn('Aster Atelier fonts: ' + failure);
  if (result.added.length) void vscode.window.showInformationMessage(`Aster Atelier установил шрифты (${result.added.length}). Они появятся в редакторе после полного перезапуска IDE.`);
}

const appearanceFilters = { 'Aster Atelier (JSON)': ['json'] };
async function transferAppearance(action, importing, studio) {
  if (action === 'export') {
    const file = await vscode.window.showSaveDialog({ filters: appearanceFilters, saveLabel: 'Экспортировать оформление' });
    if (!file) return;
    const document = exportAppearance(snapshot(vscode));
    await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(document, null, 2) + '\n', 'utf8'));
    return 'Оформление экспортировано.';
  }
  const files = await vscode.window.showOpenDialog({ filters: appearanceFilters, canSelectMany: false, openLabel: 'Импортировать оформление' });
  if (!files?.length) return;
  const bytes = await vscode.workspace.fs.readFile(files[0]);
  const document = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
  const importedKeys = Object.keys(document?.settings || {});
  let count;
  try {
    for (const key of importedKeys) importing.set(key, Infinity);
    count = await importAppearance(vscode, document);
  } finally {
    const until = Date.now() + IMPORT_GRACE_MS;
    for (const key of importedKeys) importing.set(key, until);
  }
  if ('asterAppearance.uiFont' in document.settings || 'editor.fontFamily' in document.settings) writeUiStyle();
  await studio.update();
  return 'Оформление импортировано. Изменено настроек: ' + count + '.';
}

function activate(context) {
  const started = performance.now();
  let activationTiming = null;
  const importing = new Map();
  const transfer = action => enqueue(() => transferAppearance(action, importing, studio)).then(message => {
    if (message) void vscode.window.showInformationMessage(message);
  }).catch(error => vscode.window.showErrorMessage('Aster Atelier: ' + error.message));
  const studio = createStudio({ vscode, context, enqueue, read, fonts, service, themes, gallery: themeGallery, outsideCard,
    currentTheme, applyTheme, applyTune, fontChanges, styleChanges, writeUiStyle, transfer });
  context.subscriptions.push(studio, watchSettings(studio, importing),
    vscode.commands.registerCommand('asterAppearance.open', () => studio.open()),
    vscode.commands.registerCommand('asterAppearance.selectTheme', () => pickTheme()),
    vscode.commands.registerCommand('asterAppearance.export', () => transfer('export')),
    vscode.commands.registerCommand('asterAppearance.import', () => transfer('import')),
    vscode.commands.registerCommand('asterAppearance.lastActivationTiming', () => activationTiming));
  const status = vscode.window.createStatusBarItem?.('asterAppearance.open', vscode.StatusBarAlignment?.Right, 21);
  if (status) {
    status.name = 'Aster Atelier';
    status.text = '$(paintcan) Aster';
    status.tooltip = 'Aster Atelier';
    status.command = 'asterAppearance.open';
    status.show();
    context.subscriptions.push(status);
  }
  const scopeTask = require('./profiles.cjs').ensureAllProfiles(vscode, context).then(async scope => {
    await context.globalState.update('applicationScopeVerification', scope);
    if (scope.status !== 'application-scoped') console.warn('Aster Atelier: ' + scope.reason);
    await studio.update();
    return scope;
  });
  scopeTask.catch(() => {});
  return enqueue(async () => {
    await syncTheme();
    await syncLook();
    writeUiStyle();
    await showStarterStudio(context, studio);
  }).then(() => Promise.all([
    scopeTask,
    installBundledFonts(context).catch(error => console.warn('Aster Atelier fonts: ' + error.message)),
  ]))
    .then(() => { activationTiming = { durationMs: Math.round(performance.now() - started), measuredAt: new Date().toISOString() }; })
    .catch(error => vscode.window.showErrorMessage('Aster Atelier: ' + error.message));
}
module.exports={activate,nativeThemeOptions,vscodeThemeOptions,themeOptions,themeGallery,FONT_FAMILY_KEYS};
