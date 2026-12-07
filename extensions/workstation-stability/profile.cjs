'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  let aCount = 0, bCount = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key) || a[key] === undefined) continue;
    aCount++;
    if (!Object.hasOwn(b, key) || !same(a[key], b[key])) return false;
  }
  for (const key in b) {
    if (Object.hasOwn(b, key) && b[key] !== undefined) bCount++;
  }
  return aCount === bCount;
}
function contains(actual, expected, key) {
  if (key === 'textMateRules' && Array.isArray(expected)) return Array.isArray(actual) && expected.every(rule => actual.some(item => same(item, rule)));
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return same(actual, expected);
  return !!actual && Object.entries(expected).every(([subKey, value]) => contains(actual[subKey], value, subKey));
}

const MERGED_SETTINGS = new Set(['workbench.colorCustomizations', 'files.associations',
  'editor.tokenColorCustomizations', 'explorer.fileNesting.patterns',
  'emmet.includeLanguages', 'tailwindCSS.includeLanguages', 'terminal.integrated.profiles.windows',
  'highlight-matching-tag.styles', 'workbench.editorAssociations', 'files.watcherExclude', 'search.exclude']);
const PERSONAL_EXCLUSIONS = ['errorLens.excludeBySource', 'errorLens.excludeByMessage'];
const CORE_APPEARANCE_KEYS = ['editor.fontFamily', 'editor.fontSize', 'editor.fontWeight', 'asterAppearance.theme'];
// Personal font surfaces and native cursor preferences in the managed plan.
const EXTRA_APPEARANCE_KEYS = [
  'terminal.integrated.fontFamily', 'debug.console.fontFamily', 'chat.editor.fontFamily',
  'chat.fontFamily', 'editor.inlayHints.fontFamily', 'editor.inlineSuggest.fontFamily',
  'notebook.output.fontFamily', 'notebook.markup.fontFamily', 'scm.inputFontFamily',
  'editor.fontLigatures', 'terminal.integrated.fontWeight',
  'editor.cursorBlinking', 'editor.cursorSmoothCaretAnimation', 'editor.cursorStyle', 'editor.cursorWidth',
  'terminal.integrated.cursorBlinking', 'terminal.integrated.cursorStyle', 'terminal.integrated.cursorWidth',
];

// Earlier setups repeated these global editor values in each of the ten managed
// language blocks, where a user-level language value outranks even a project's
// .vscode/settings.json. A managed language block now leaves them to the global
// profile value: applying the profile removes them from the block, and an
// ordinary update removes those that still hold the value setup wrote.
const LANGUAGE_POLICY_VALUES = Object.freeze({ 'editor.tabSize': 3, 'editor.insertSpaces': true, 'editor.detectIndentation': false,
  'editor.tabCompletion': 'on', 'editor.snippetSuggestions': 'top', 'editor.suggest.showSnippets': true,
  'editor.suggestOnTriggerCharacters': true, 'editor.quickSuggestions': { other: true, comments: false, strings: true },
  'editor.autoClosingBrackets': 'always', 'editor.autoClosingQuotes': 'always', 'editor.autoClosingOvertype': 'always',
  'editor.autoClosingDelete': 'always' });
const POLICY_LANGUAGES = new Set(['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'html', 'css', 'scss', 'json', 'jsonc', 'markdown']);
const JS_TS_LANGUAGES = new Set(['javascript', 'javascriptreact', 'typescript', 'typescriptreact']);
const isPolicySelector = selector => selectorLanguages(selector).length > 0 && selectorLanguages(selector).every(id => POLICY_LANGUAGES.has(id));
const isJsTsSelector = selector => selectorLanguages(selector).length > 0 && selectorLanguages(selector).every(id => JS_TS_LANGUAGES.has(id));
const isSetupLanguageValue = (selector, setting, value) => (isPolicySelector(selector)
  && Object.hasOwn(LANGUAGE_POLICY_VALUES, setting) && same(LANGUAGE_POLICY_VALUES[setting], value))
  || (setting === 'editor.snippetSuggestions' && value === 'bottom' && isJsTsSelector(selector));
function mergeLanguageBlock(selector, previous, managed) {
  const kept = Object.entries(previous && typeof previous === 'object' ? previous : {}).filter(([setting]) =>
    Object.hasOwn(managed, setting) || !isPolicySelector(selector) || !Object.hasOwn(LANGUAGE_POLICY_VALUES, setting));
  return { ...Object.fromEntries(kept), ...managed };
}

function mergeManagedValue(key, previous, managed) {
  if (PERSONAL_EXCLUSIONS.includes(key) && Array.isArray(previous) && Array.isArray(managed) && managed.length === 0) return [...previous];
  if (!MERGED_SETTINGS.has(key)) return /^\[.+\]$/.test(key) ? mergeLanguageBlock(key, previous, managed) : managed;
  function merge(current, desired, name) {
    if (key === 'editor.tokenColorCustomizations' && name === 'textMateRules' && Array.isArray(desired)) {
      return [...desired, ...(Array.isArray(current) ? current : []).filter(rule => !desired.some(item => same(item, rule)))];
    }
    if (!desired || typeof desired !== 'object' || Array.isArray(desired)) return desired;
    const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
    for (const [subName, value] of Object.entries(desired)) next[subName] = merge(next[subName], value, subName);
    return next;
  }
  return merge(previous, managed);
}

const WINDOW_SCOPED_SETTINGS = new Set([
  'files.associations', 'editor.tokenColorCustomizations', 'editor.semanticTokenColorCustomizations',
  'security.workspace.trust.enabled', 'security.workspace.trust.untrustedFiles',
  'security.workspace.trust.startupPrompt', 'security.workspace.trust.banner', 'security.workspace.trust.emptyWindow',
  'extensions.autoUpdate', 'extensions.autoCheckUpdates', 'window.menuBarVisibility', 'window.zoomLevel',
  'problems.visibility',
]);
const NON_LANGUAGE_RESOURCE_SETTINGS = new Set([
  'files.watcherExclude', 'files.exclude', 'search.exclude', 'files.autoSave', 'files.autoSaveDelay',
  'git.enableSmartCommit', 'git.autofetch', 'diffEditor.codeLens', 'diffEditor.renderSideBySide',
]);

let extensionCache = null;
function analyzeExtensions(extensions) {
  const list = extensions || [];
  const count = list.length;
  const first = count ? list[0] : null;
  const last = count ? list[count - 1] : null;
  if (extensionCache && extensionCache.list === list && extensionCache.count === count
    && extensionCache.first === first && extensionCache.last === last) {
    return extensionCache.result;
  }
  const registered = new Set();
  const windowScoped = new Set(WINDOW_SCOPED_SETTINGS);
  const vendorCompletion = {};
  for (const extension of list) {
    const configuration = extension.packageJSON?.contributes?.configuration;
    for (const section of Array.isArray(configuration) ? configuration : [configuration]) {
      for (const [key, definition] of Object.entries(section?.properties || {})) {
        registered.add(key);
        if (!definition.scope || ['window', 'application', 'machine', 'machine-overridable'].includes(definition.scope)) {
          windowScoped.add(key);
        }
        if (/^(antigravity|codeium)\./i.test(key) && definition.type === 'boolean'
          && /(auto.?complet|super.?complet|inline.?suggest|tab.?complet|(?:^|\.)tab\.|(?:enable|disable)Tab$)/i.test(key)) {
          if (/(?:^|\.)(?:disable\w*|\w*Disabled)$/i.test(key)) vendorCompletion[key] = true;
          else if (/(?:^|\.)(?:enable\w*|\w*Enabled)$/i.test(key)) vendorCompletion[key] = false;
        }
      }
    }
  }
  const result = { registered, windowScoped, vendorCompletion };
  extensionCache = { list, count, first, last, result };
  return result;
}

function vendorCompletionSettings(extensions) {
  return { ...analyzeExtensions(extensions).vendorCompletion };
}

function indexExtensionConfigs(extensions) {
  const { registered, windowScoped } = analyzeExtensions(extensions);
  return { registered, windowScoped };
}

function isRegisteredSetting(vscode, key, registeredSet, inspected) {
  if (/^\[.+\]$/.test(key)) return true;
  const info = inspected !== undefined ? inspected : vscode.workspace.getConfiguration().inspect(key);
  if (info?.defaultValue !== undefined) return true;
  if (registeredSet) return registeredSet.has(key);
  return vscode.extensions.all.some(extension => {
    const configuration = extension.packageJSON?.contributes?.configuration;
    return (Array.isArray(configuration) ? configuration : [configuration]).some(section => Object.hasOwn(section?.properties || {}, key));
  });
}

function selectorLanguages(key) {
  return /^(?:\[[^[\]]+\])+$/.test(key) ? [...key.matchAll(/\[([^\]]+)\]/g)].map(match => match[1]) : [];
}

function managedLanguageSettings(current, managed) {
  const result = {};
  for (const selector of Object.keys(current)) {
    const ids = selectorLanguages(selector);
    const languages = ids.map(id => managed['[' + id + ']']);
    if (!ids.length || languages.some(value => !value || typeof value !== 'object')) continue;
    const shared = Object.fromEntries(Object.entries(languages[0]).filter(([key, value]) =>
      languages.every(settings => same(settings[key], value))));
    if (Object.keys(shared).length) result[selector] = { ...managed[selector], ...shared };
  }
  return result;
}

function parseSettings(content) {
  const input = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const strippedParts = [];
  let quoted = false, escaped = false, segStart = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '/' && input[i + 1] === '/') {
      if (i > segStart) strippedParts.push(input.slice(segStart, i));
      strippedParts.push(' ');
      while (i + 1 < input.length && input[i + 1] !== '\n') i++;
      segStart = i + 1;
    } else if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Incomplete comment');
      if (i > segStart) strippedParts.push(input.slice(segStart, i));
      strippedParts.push(' ');
      i = end + 1;
      segStart = i + 1;
    }
  }
  if (segStart < input.length) strippedParts.push(input.slice(segStart));
  const stripped = strippedParts.length === 1 ? strippedParts[0] : strippedParts.join('');
  const cleanedParts = [];
  quoted = false; escaped = false; segStart = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (!quoted && ch === ',') {
      let after = i + 1;
      while (after < stripped.length && (stripped[after] === ' ' || stripped[after] === '\t' || stripped[after] === '\r' || stripped[after] === '\n')) after++;
      if (stripped[after] === '}' || stripped[after] === ']') {
        if (i > segStart) cleanedParts.push(stripped.slice(segStart, i));
        segStart = i + 1;
        continue;
      }
    }
    if (quoted && escaped) escaped = false;
    else if (quoted && ch === '\\') escaped = true;
    else if (ch === '"') quoted = !quoted;
  }
  if (segStart < stripped.length) cleanedParts.push(stripped.slice(segStart));
  return JSON.parse(cleanedParts.length === 1 ? cleanedParts[0] : cleanedParts.join(''));
}

function uriLabel(uri) { return uri?.scheme && uri.scheme !== 'file' ? uri.toString() : uri?.fsPath || uri?.path; }
function folderSettingsUri(vscode, uri) {
  if (vscode.Uri?.joinPath) return vscode.Uri.joinPath(uri, '.vscode', 'settings.json');
  if (uri?.fsPath) return { scheme: uri.scheme || 'file', fsPath: path.join(uri.fsPath, '.vscode', 'settings.json') };
}

async function inspectProjectConflicts(vscode, desired, options = {}) {
  const workspace = vscode.workspace, root = workspace.getConfiguration(undefined, null);
  const windowSettings = options.windowScoped || indexExtensionConfigs(vscode.extensions.all).windowScoped;
  const isWindowSetting = key => windowSettings.has(key) || /^(workbench|terminal|explorer|chat|inlineChat|accessibility|window|extensions|security|debug|notebook|scm)\./.test(key);
  const folders = workspace.workspaceFolders || [];
  const sources = [], readErrors = [];
  const userSelectors = Object.fromEntries(Object.keys(root).filter(key => selectorLanguages(key).length)
    .map(key => [key, root.inspect(key)?.globalValue || root.get(key)]));
  const userSelectorLangs = new Set(Object.keys(userSelectors).flatMap(selectorLanguages));
  async function source(uri, scope, folder, isWorkspaceFile = false) {
    if (!uri) return;
    const label = uriLabel(uri);
    try {
      let bytes;
      if ((!uri.scheme || uri.scheme === 'file') && uri.fsPath) {
        let info;
        try { info = await fs.promises.stat(uri.fsPath); }
        catch (statError) { if (statError.code === 'ENOENT') return; throw statError; }
        if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('Unsupported settings file');
        bytes = await fs.promises.readFile(uri.fsPath);
      } else if (workspace.fs?.readFile) bytes = await workspace.fs.readFile(uri);
      else return;
      if (bytes.length > 8 * 1024 * 1024) throw new Error('Settings file too large');
      const parsed = parseSettings(Buffer.from(bytes).toString('utf8'));
      const settings = isWorkspaceFile ? parsed.settings || {} : parsed;
      sources.push({ scope, folder, source: label, settings });
    } catch (error) {
      if (!['ENOENT', 'FileNotFound'].includes(error.code)) readErrors.push({ source: label, error: 'settings source could not be read or parsed' });
    }
  }
  await Promise.all([
    source(workspace.workspaceFile, 'workspace', undefined, true),
    ...folders.map(folder => source(folderSettingsUri(vscode, folder.uri), workspace.workspaceFile ? 'workspace-folder' : 'workspace', uriLabel(folder.uri))),
  ]);
  const keys = new Set(), languages = new Set(), relevantLanguages = new Set(), inspectedLangIds = new Set();
  const desiredByLanguage = new Map();
  for (const [key, value] of Object.entries(desired)) {
    const ids = selectorLanguages(key);
    if (ids.length) {
      for (const id of ids) {
        languages.add(id);
        relevantLanguages.add(id);
        let map = desiredByLanguage.get(id);
        if (!map) { map = new Map(); desiredByLanguage.set(id, map); }
        for (const [subKey, subValue] of Object.entries(value || {})) {
          keys.add(subKey);
          map.set(subKey, subValue);
        }
      }
    } else keys.add(key);
  }
  for (const key of keys) {
    const inspected = options.inspectedByKey?.has(key) ? options.inspectedByKey.get(key) : root.inspect(key);
    for (const id of inspected?.languageIds || []) {
      languages.add(id);
      relevantLanguages.add(id);
      inspectedLangIds.add(id);
    }
  }
  for (const selector of [...Object.keys(root), ...sources.flatMap(item => Object.keys(item.settings))]) {
    for (const id of selectorLanguages(selector)) {
      languages.add(id);
      relevantLanguages.add(id);
    }
  }
  if (!options.activeOnly) {
    try { for (const id of await vscode.languages?.getLanguages?.() || []) languages.add(id); }
    catch { readErrors.push({ source: 'editor languages API', error: 'registered languages could not be enumerated' }); }
  }
  for (const document of workspace.textDocuments || []) {
    if (document.languageId) { languages.add(document.languageId); relevantLanguages.add(document.languageId); }
  }
  const active = vscode.window.activeTextEditor?.document;
  if (active?.languageId) { languages.add(active.languageId); relevantLanguages.add(active.languageId); }
  const contexts = [...(!folders.length || workspace.workspaceFile ? [{ uri: undefined, folder: undefined }] : []),
    ...folders.map(folder => ({ uri: folder.uri, folder: uriLabel(folder.uri) }))];
  if (active?.uri && !folders.length) contexts.push({ uri: active.uri, folder: undefined });
  const conflicts = [], seen = new Set();
  const keyList = [...keys];
  const windowKeySet = new Set(keyList.filter(isWindowSetting));
  const languageCandidateKeys = keyList.filter(key => !windowKeySet.has(key) && !NON_LANGUAGE_RESOURCE_SETTINGS.has(key));
  const globalLangRegex = /^(editor\.|files\.|prettier\.|oxc\.|antigravity\.|codeium\.)/;
  const globalLanguageKeys = languageCandidateKeys.filter(key => globalLangRegex.test(key));
  function expected(key, languageId) {
    if (languageId) {
      const langMap = desiredByLanguage.get(languageId);
      if (langMap && langMap.has(key)) return langMap.get(key);
    }
    return desired[key];
  }
  function add(conflict) {
    const identity = JSON.stringify([conflict.key, conflict.languageId, conflict.scope, conflict.source, conflict.selector, conflict.folder, conflict.actual]);
    if (!seen.has(identity)) { seen.add(identity); conflicts.push(conflict); }
  }
  const levels = [
    ['defaultValue', 'default'], ['globalValue', 'user'], ['workspaceValue', 'workspace'], ['workspaceFolderValue', 'workspace-folder'],
    ['defaultLanguageValue', 'default-language'], ['globalLanguageValue', 'user-language'],
    ['workspaceLanguageValue', 'workspace'], ['workspaceFolderLanguageValue', 'workspace-folder'], ['policyValue', 'policy'],
  ];
  const scanLanguages = options.activeOnly ? relevantLanguages : languages;
  const hasAnySources = sources.length > 0;
  const langKeysCache = new Map();
  function keysForLanguage(languageId) {
    if (langKeysCache.has(languageId)) return langKeysCache.get(languageId);
    const langMap = desiredByLanguage.get(languageId);
    let list;
    // In activeOnly mode, if no workspace/folder settings files and no user/inspected
    // language overrides exist for this language, only managed language keys can be active conflicts.
    if (options.activeOnly && !hasAnySources && !userSelectorLangs.has(languageId) && !inspectedLangIds.has(languageId)) {
      list = langMap ? [...langMap.keys()].filter(k => !windowKeySet.has(k) && !NON_LANGUAGE_RESOURCE_SETTINGS.has(k)) : [];
    } else if (langMap) {
      list = [...new Set([...globalLanguageKeys, ...langMap.keys()])].filter(k => !windowKeySet.has(k) && !NON_LANGUAGE_RESOURCE_SETTINGS.has(k));
    } else {
      list = globalLanguageKeys;
    }
    langKeysCache.set(languageId, list);
    return list;
  }
  let scannedCount = 0;
  for (const context of contexts) {
    for (const languageId of [undefined, ...scanLanguages]) {
      const langMap = languageId ? desiredByLanguage.get(languageId) : undefined;
      const keysToCheck = !languageId ? keyList : keysForLanguage(languageId);
      if (!keysToCheck.length) continue;
      if (scannedCount > 0 && scannedCount % 15 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
      scannedCount++;
      const config = languageId ? workspace.getConfiguration(undefined, { uri: context.uri, languageId }) : context.uri ? workspace.getConfiguration(undefined, context.uri) : root;
      for (const key of keysToCheck) {
        const want = expected(key, languageId);
        if (want === undefined) continue;
        const scoped = windowKeySet.has(key) ? root : config;
        const actual = scoped.get(key);
        if (contains(actual, want)) continue;
        const inspected = scoped.inspect(key);
        if (!inspected) continue;
        let winning;
        for (const [field, scope] of levels) if (inspected?.[field] !== undefined) winning = { field, scope, value: inspected[field] };
        const managedLanguage = !!(langMap && langMap.has(key));
        const activeConflict = winning?.scope !== 'default-language' || managedLanguage;
        const location = sources.find(item => (item.scope === winning?.scope
          || (!workspace.workspaceFile && folders.length === 1 && item.scope === 'workspace' && winning?.scope === 'workspace-folder'))
          && (!item.folder || item.folder === context.folder));
        const declarations = location?.settings || (winning?.scope === 'user-language' ? userSelectors : undefined);
        const declared = winning?.field.includes('Language') && languageId && declarations ? Object.keys(declarations).filter(selector =>
          selectorLanguages(selector).includes(languageId) && same(declarations[selector]?.[key], winning.value)) : [];
        add({ key, languageId: languageId || null, scope: winning?.scope || 'effective', source: location?.source || null,
          selector: declared.length ? declared.join(', ') : null,
          folder: context.folder || null, expected: want, actual, effective: actual, active: activeConflict });
      }
    }
  }
  for (const item of sources) {
    for (const [selector, values] of Object.entries(item.settings)) {
      const ids = selectorLanguages(selector);
      for (const languageId of ids.length ? ids : [undefined]) for (const key of ids.length ? Object.keys(values || {}) : [selector]) {
        if (!keys.has(key)) continue;
        const want = expected(key, languageId), actual = ids.length ? values[key] : values;
        if (want === undefined || contains(actual, want)) continue;
        for (const context of contexts.filter(context => !item.folder || context.folder === item.folder)) {
          const config = languageId ? workspace.getConfiguration(undefined, { uri: context.uri, languageId }) : context.uri ? workspace.getConfiguration(undefined, context.uri) : root;
          const effective = (windowKeySet.has(key) ? root : config).get(key);
          add({ key, languageId: languageId || null, scope: item.scope, source: item.source, selector: ids.length ? selector : null,
            folder: context.folder || null, expected: want, actual, effective, active: !contains(effective, want) && same(effective, actual) });
        }
      }
    }
  }
  return { conflicts, checkedLanguages: [...scanLanguages].sort(), checkedFolders: folders.map(folder => uriLabel(folder.uri)), readErrors };
}

let profileCache = null;
function readProfile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isSymbolicLink()) throw new Error('Linked editor profile is unsupported');
  const raw = fs.readFileSync(file, 'utf8');
  if (profileCache && profileCache.file === file && profileCache.raw === raw) {
    return profileCache.plan;
  }
  const plan = JSON.parse(raw);
  if (plan.schema !== 1 || typeof plan.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(plan.requestId)
    || typeof plan.locale !== 'string' || !/^[a-zA-Z0-9-]{1,35}$/.test(plan.locale) || !plan.settings || Array.isArray(plan.settings) || typeof plan.settings !== 'object') throw new Error('Invalid managed editor profile');
  profileCache = { file, raw, plan };
  return plan;
}

async function inspectEditorRuntime(vscode, context, options = {}) {
  const file = options.file || path.join(os.homedir(), '.vscode-workstation/config/workstation-setup/editor-profile.json');
  const plan = readProfile(file);
  if (!plan) return { skipped: 'no setup profile' };
  const extInfo = analyzeExtensions(vscode.extensions.all);
  const config = vscode.workspace.getConfiguration(undefined, null);
  const desired = { ...plan.settings, ...(plan.settings['editor.inlineSuggest.enabled'] === false ? extInfo.vendorCompletion : {}) };
  for (const key of PERSONAL_EXCLUSIONS) if (Object.hasOwn(desired, key)) desired[key] = mergeManagedValue(key, config.inspect(key)?.globalValue, desired[key]);
  const selectedTheme = config.get('workbench.colorTheme');
  if (typeof selectedTheme === 'string' && selectedTheme.trim()) desired['workbench.colorTheme'] = selectedTheme;
  const palette = config.get('asterAppearance.theme');
  if (typeof palette === 'string') desired['asterAppearance.theme'] = palette;
  for (const key of [...CORE_APPEARANCE_KEYS, ...EXTRA_APPEARANCE_KEYS]) {
    if (!Object.hasOwn(desired, key)) continue;
    const val = config.inspect(key)?.globalValue;
    if (val !== undefined) desired[key] = val;
  }
  const diagnostics = await inspectProjectConflicts(vscode, desired, { windowScoped: extInfo.windowScoped });
  return { setupVersion: plan.setupVersion, language: vscode.env.language, ...diagnostics,
    reactSnippets: require('./react-snippets.cjs').getReactSnippetsReloadState(),
    status: diagnostics.readErrors.length || diagnostics.conflicts.some(item => item.active) ? 'needs-attention' : 'checked', runtimeSettingsRead: true };
}

async function latestMeasurement(vscode, command) {
  try {
    const result = await vscode.commands.executeCommand(command);
    return Number.isFinite(result?.durationMs) && result.durationMs >= 0 ? result : null;
  } catch { return null; } // The companion extension can be absent or still starting.
}

async function applyEditorProfile(vscode, context, options = {}) {
  const file = options.file || path.join(os.homedir(), '.vscode-workstation/config/workstation-setup/editor-profile.json');
  const plan = readProfile(file);
  options.onPlan?.(plan);
  if (!plan) return { skipped: 'no setup profile' };
  const alreadyApplied = !options.force && context.globalState.get('editorProfileRequest') === plan.requestId;
  const config = vscode.workspace.getConfiguration(undefined, null);
  const { registered: registeredKeys, windowScoped, vendorCompletion } = analyzeExtensions(vscode.extensions.all);
  const desired = { ...plan.settings, ...(plan.settings['editor.inlineSuggest.enabled'] === false ? vendorCompletion : {}) };
  for (const key of PERSONAL_EXCLUSIONS) if (Object.hasOwn(desired, key)) desired[key] = mergeManagedValue(key, config.inspect(key)?.globalValue, desired[key]);
  if (!options.force) {
    const colorTheme = config.inspect('workbench.colorTheme')?.globalValue;
    if (typeof colorTheme === 'string') desired['workbench.colorTheme'] = colorTheme;
    for (const key of CORE_APPEARANCE_KEYS) {
      const val = config.inspect(key)?.globalValue;
      if (val !== undefined) desired[key] = val;
    }
    for (const key of EXTRA_APPEARANCE_KEYS) {
      if (!Object.hasOwn(desired, key)) continue;
      const val = config.inspect(key)?.globalValue;
      if (val !== undefined) desired[key] = val;
    }
  }
  Object.assign(desired, managedLanguageSettings(config, desired));
  if (context.globalState.get('editorProfilePreviousSettings')?.requestId !== plan.requestId) {
    await context.globalState.update('editorProfilePreviousSettings', { requestId: plan.requestId,
      settings: Object.keys(desired).map(key => ({ key, value: config.inspect(key)?.globalValue })) });
  }
  // After a request is applied, an explicit user value stays (it is reported as an
  // override); a value back at its default is restored once per request, so a
  // reset settings file is repaired without fighting a later deliberate reset.
  // Keys that were unavailable because their extension was not registered yet
  // stay pending and are applied automatically as soon as they become registered.
  const restored = context.globalState.get('editorProfileRestored');
  const restoredKeys = new Set(restored?.requestId === plan.requestId ? restored.keys : []);
  const pendingRecord = context.globalState.get('editorProfilePendingKeys');
  const pendingKeys = new Set(pendingRecord?.requestId === plan.requestId ? pendingRecord.keys : []);
  const failed = [], overrides = [], applied = [], unavailable = [], preservedExisting = [];
  let configSnapshot = config;
  const inspectedByKey = new Map();
  for (const [key, value] of Object.entries(desired)) {
    try {
      const inspected = configSnapshot.inspect(key);
      if (!isRegisteredSetting(vscode, key, registeredKeys, inspected)) {
        unavailable.push(key);
        continue;
      }
      inspectedByKey.set(key, inspected);
      const previous = inspected?.globalValue;
      if (plan.preserveExisting === true && previous !== undefined) {
        preservedExisting.push(key);
        desired[key] = previous;
        continue;
      }
      const next = mergeManagedValue(key, previous, value);
      const stale = /^\[.+\]$/.test(key) ? !same(previous, next) : !contains(previous, value);
      const restore = alreadyApplied && previous === undefined && !restoredKeys.has(key);
      const pendingRetry = alreadyApplied && pendingKeys.has(key);
      if (stale && (!alreadyApplied || restore || pendingRetry)) {
        options.onWriteStart?.();
        try {
          await configSnapshot.update(key, next, vscode.ConfigurationTarget.Global);
        } finally {
          options.onWriteEnd?.();
        }
        applied.push(key);
        if (restore) restoredKeys.add(key);
        configSnapshot = vscode.workspace.getConfiguration(undefined, null);
        inspectedByKey.set(key, configSnapshot.inspect(key));
      }
      if (!contains(configSnapshot.get(key), value)) overrides.push(key);
    } catch { failed.push(key); }
  }
  let reactSnippets;
  if (desired['reactSnippets.settings.importReactOnTop'] === false) {
    options.onWriteStart?.();
    try { reactSnippets = await require('./react-snippets.cjs').refreshReactSnippets(vscode); }
    catch (error) { reactSnippets = { status: 'reload-required', reason: error.message }; }
    finally { options.onWriteEnd?.(); }
  }
  const unavailableSet = new Set(unavailable);
  const diagnostics = await inspectProjectConflicts(vscode,
    unavailableSet.size ? Object.fromEntries(Object.entries(desired).filter(([key]) => !unavailableSet.has(key))) : desired,
    { activeOnly: true, windowScoped, inspectedByKey });
  for (const conflict of diagnostics.conflicts) if (conflict.active) {
    const key = conflict.languageId ? '[' + conflict.languageId + '].' + conflict.key : conflict.key;
    if (!overrides.includes(key)) overrides.push(key);
  }
  const actualLanguage = vscode.env.language.toLowerCase(), requestedLanguage = plan.locale.toLowerCase();
  const restartRequired = actualLanguage !== requestedLanguage && !actualLanguage.startsWith(requestedLanguage + '-');
  const result = { setupVersion: plan.setupVersion, settingsApplied: applied.length, settingsChecked: Object.keys(desired).length - unavailable.length,
    failed, overrides, unavailable, preservedExisting, ...diagnostics, language: vscode.env.language, requestedLanguage: plan.locale, restartRequired,
    vendorCompletionSwitches: Object.keys(vendorCompletion).filter(key => Object.hasOwn(desired, key)), reactSnippets,
    status: failed.length || overrides.length || diagnostics.readErrors.length ? 'needs-attention' : restartRequired ? 'restart-required' : 'applied' };
  if (alreadyApplied) {
    result.skipped = applied.length ? 'already applied in this IDE profile; restored ' + applied.length + ' managed values found at defaults'
      : 'already applied in this IDE profile; verified current values';
    if (applied.length) {
      const nextRestored = { requestId: plan.requestId, keys: [...restoredKeys] };
      if (!same(restored, nextRestored)) await context.globalState.update('editorProfileRestored', nextRestored);
    }
  }
  if (unavailable.length) {
    const nextPending = { requestId: plan.requestId, keys: unavailable };
    if (!same(pendingRecord, nextPending)) await context.globalState.update('editorProfilePendingKeys', nextPending);
  } else if (pendingRecord !== undefined) {
    await context.globalState.update('editorProfilePendingKeys', undefined);
  }
  if (!same(context.globalState.get('editorProfileStatus'), result)) {
    await context.globalState.update('editorProfileStatus', result);
  }
  if (!failed.length && context.globalState.get('editorProfileRequest') !== plan.requestId) {
    await context.globalState.update('editorProfileRequest', plan.requestId);
  }
  return result;
}

function formatConflictReport(result) {
  const unique = new Map();
  for (const conflict of result.conflicts || []) {
    if (!conflict.active) continue;
    const key = JSON.stringify([conflict.key, conflict.scope, conflict.source, conflict.selector, conflict.expected, conflict.actual]);
    if (!unique.has(key)) unique.set(key, conflict);
  }
  const rows = ['\nWorkstation settings — read-only', 'Active setting conflicts: ' + unique.size];
  if (result.timings) {
    for (const [label, timing] of Object.entries(result.timings)) {
      rows.push(label + ': ' + (timing ? timing.durationMs + ' ms (' + timing.measuredAt + ')' : 'no measurement yet'));
    }
  }
  const value = data => {
    const text = JSON.stringify(data) ?? 'undefined';
    return text.length > 200 ? text.slice(0, 200) + '… (full JSON above)' : text;
  };
  for (const conflict of [...unique.values()].slice(0, 10)) {
    rows.push('', conflict.key + (conflict.selector ? ' ' + conflict.selector : ''),
      'Scope: ' + conflict.scope, 'File: ' + (conflict.source || 'No file location exposed by IDE'),
      'Current: ' + value(conflict.actual), 'Managed: ' + value(conflict.expected));
  }
  if (unique.size > 10) rows.push('Additional conflicts: ' + (unique.size - 10) + '; full JSON above.');
  for (const error of result.readErrors || []) rows.push('Read failed: ' + error.source + '; ' + error.error);
  if (result.reactSnippets?.reloadWindowMayBeRequired || result.reactSnippets?.status === 'reload-required') rows.push('React Snippets: use Developer: Reload Window after saving your work. The legacy snippet cache needs a window reload; no window was closed automatically.');
  rows.push('', 'No project settings or code were changed by this inspection.');
  return rows.join('\n');
}

async function openConflict(vscode, result) {
  const workspace = vscode.workspace;
  const files = [workspace.workspaceFile, ...(workspace.workspaceFolders || []).map(folder => folderSettingsUri(vscode, folder.uri))].filter(Boolean);
  const choices = new Map();
  for (const conflict of result.conflicts || []) {
    if (!conflict.active) continue;
    const uri = files.find(file => uriLabel(file) === conflict.source);
    const user = /^user(?:-language)?$/.test(conflict.scope);
    if (!uri && !user) continue;
    const label = conflict.key + (conflict.selector ? ' ' + conflict.selector : '');
    const description = uri ? uriLabel(uri) : 'User settings';
    choices.set(JSON.stringify([label, description]), { label, description, uri });
  }
  if (!choices.size) {
    void vscode.window.showInformationMessage('Workstation: no active conflict with an editable settings file.');
    return;
  }
  const choice = await vscode.window.showQuickPick([...choices.values()], { placeHolder: 'Select a conflict to open its settings file', matchOnDescription: true });
  if (!choice) return;
  if (!choice.uri) return vscode.commands.executeCommand('workbench.action.openSettingsJson');
  return vscode.window.showTextDocument(await workspace.openTextDocument(choice.uri), { preview: true });
}

function watchEditorProfile(vscode, context, output, options = {}) {
  const file = options.file || path.join(os.homedir(), '.vscode-workstation/config/workstation-setup/editor-profile.json');
  const directory = path.dirname(file);
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : 600;
  let disposed = false, timer, running, rerun = false, pendingForce = false;
  let writeDepth = 0, hasUnavailable = false;
  const seenLanguages = new Set();
  const seenSingleFiles = new Set();
  let lastLoggedProfile = null;
  let lastProfileStamp = null;
  const profileStamp = async () => {
    try { const info = await fs.promises.stat(file); return `${info.mtimeMs}:${info.size}`; } catch { return null; }
  };
  void profileStamp().then(stamp => { if (!disposed && lastProfileStamp === null) lastProfileStamp = stamp; });
  let managedKeys = null;
  function refreshManagedKeys(plan) {
    if (!plan) { managedKeys = null; return; }
    const keys = new Set(['antigravity', 'codeium']);
    for (const [key, value] of Object.entries(plan.settings)) {
      keys.add(key);
      if (selectorLanguages(key).length && value && typeof value === 'object') {
        for (const subKey of Object.keys(value)) keys.add(subKey);
      }
    }
    managedKeys = [...keys];
  }
  const indicator = vscode.window.createStatusBarItem?.(vscode.StatusBarAlignment?.Right, 20);
  if (indicator) {
    indicator.command = 'workstationStability.inspectConflicts';
    context.subscriptions.push(indicator);
  }
  function showStatus(result) {
    if (!indicator) return;
    if (result.skipped === 'no setup profile') { indicator.hide?.(); return; }
    const count = new Set(result.conflicts?.filter(item => item.active).map(item => JSON.stringify([item.key, item.source, item.selector]))).size;
    indicator.command = count ? 'workstationStability.openConflict' : 'workstationStability.inspectConflicts';
    const incomplete = result.readErrors?.length;
    const reload = result.reactSnippets?.reloadWindowMayBeRequired || result.reactSnippets?.status === 'reload-required';
    indicator.text = count || incomplete || reload ? '$(warning) Workstation: ' + (count || (reload ? 'Reload' : '?')) : '$(check) Workstation';
    indicator.tooltip = count ? 'Choose a conflicting setting to open its settings file.' : reload ? 'React Snippets cache refreshed. Save your work, then use Developer: Reload Window. No window was closed automatically.' : incomplete ? 'Some settings sources could not be inspected. Click for the read-only report.' : 'Workstation managed settings checked. Click for the read-only report.';
    indicator.show();
  }
  async function apply(force = false) {
    if (disposed) return;
    if (running) { rerun = true; pendingForce = pendingForce || force; return running; }
    running = applyEditorProfile(vscode, context, {
      force,
      file,
      onPlan: refreshManagedKeys,
      onWriteStart: () => { writeDepth++; },
      onWriteEnd: () => { writeDepth = Math.max(0, writeDepth - 1); },
    });
    try {
      const result = await running;
      if (!disposed) {
        hasUnavailable = Boolean(result?.unavailable?.length);
        for (const id of result?.checkedLanguages || []) seenLanguages.add(id);
        const serialized = JSON.stringify(result);
        if (force || serialized !== lastLoggedProfile) {
          lastLoggedProfile = serialized;
          output.appendLine('Editor profile: ' + serialized);
          output.appendLine('User-profile values applied: ' + (result.settingsApplied || 0) + '; conflict inspection follows.');
          output.appendLine(formatConflictReport(result));
        }
        showStatus(result);
        if (!result.skipped && !result.failed.length && !result.overrides.length && result.restartRequired) {
          void vscode.window.showInformationMessage('Русский язык выбран. Сохраните работу, полностью закройте все окна VS Code и откройте IDE снова. Reload Window не меняет язык.');
        }
      }
      return result;
    } catch (error) {
      managedKeys = null;
      if (!disposed) output.appendLine('Editor profile failed to apply (' + (error?.message || String(error)) + '); rerun setup or use Workstation: Apply and Check Editor Settings.');
    } finally {
      running = undefined;
      if (rerun && !disposed) { rerun = false; schedule(); }
    }
  }
  function schedule() {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (disposed) return;
      const forced = pendingForce;
      pendingForce = false;
      void apply(forced);
    }, debounceMs);
  }
  context.subscriptions.push(vscode.commands.registerCommand('workstationStability.applySettings', async () => {
    const choice = await vscode.window.showWarningMessage(
      'Restore managed defaults, including the configured theme? Your selected theme will be replaced. Personal token rules are preserved.',
      { modal: true }, 'Restore defaults', 'Cancel');
    return choice === 'Restore defaults' ? apply(true) : { cancelled: true };
  }));
  context.subscriptions.push(vscode.commands.registerCommand('workstationStability.inspectConflicts', async () => {
    try {
      const started = performance.now();
      const result = await inspectEditorRuntime(vscode, context, { file });
      const inspection = { durationMs: Math.round(performance.now() - started), measuredAt: new Date().toISOString() };
      const [aster, git] = await Promise.all([
        latestMeasurement(vscode, 'asterAppearance.lastActivationTiming'),
        latestMeasurement(vscode, 'workstationGitPanel.lastRefreshTiming'),
      ]);
      result.timings = { 'Settings inspection': inspection, 'Aster activation': aster, 'Git panel refresh': git };
      output.appendLine('Read-only editor settings report: ' + JSON.stringify(result));
      output.appendLine(formatConflictReport(result));
      showStatus(result);
      output.show?.(true);
      return result;
    } catch {
      const result = { status: 'failed', error: 'Managed editor profile could not be read. Existing settings were preserved.' };
      output.appendLine(JSON.stringify(result)); output.show?.(true); return result;
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('workstationStability.openConflict', async () => {
    const result = await inspectEditorRuntime(vscode, context, { file });
    return openConflict(vscode, result);
  }));
  if (vscode.workspace.onDidChangeConfiguration) {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (writeDepth > 0) return;
      if (event && typeof event.affectsConfiguration === 'function' && managedKeys && managedKeys.length) {
        if (!managedKeys.some(key => event.affectsConfiguration(key))) return;
      }
      schedule();
    }));
  }
  if (vscode.extensions?.onDidChange) {
    context.subscriptions.push(vscode.extensions.onDidChange(() => {
      extensionCache = null;
      if (hasUnavailable) schedule();
    }));
  }
  if (vscode.workspace.onDidChangeWorkspaceFolders) context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { seenLanguages.clear(); seenSingleFiles.clear(); schedule(); }));
  if (vscode.window.onDidChangeActiveTextEditor) {
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
      const doc = editor?.document;
      if (!doc) return;
      const hasFolders = (vscode.workspace.workspaceFolders || []).length > 0;
      if (hasFolders && (!doc.languageId || seenLanguages.has(doc.languageId))) return;
      if (!hasFolders) {
        const key = `${doc.uri?.toString?.() || ''}|${doc.languageId || ''}`;
        if (seenSingleFiles.has(key)) return;
        if (seenSingleFiles.size >= 50) seenSingleFiles.clear();
        seenSingleFiles.add(key);
      }
      schedule();
    }));
  }
  if (fs.existsSync(directory)) {
    const watcher = fs.watch(directory, (_event, filename) => {
      if (filename && filename !== path.basename(file)) return;
      if (!filename) {
        void profileStamp().then(stamp => {
          if (disposed || stamp === lastProfileStamp) return;
          lastProfileStamp = stamp;
          managedKeys = null;
          schedule();
        });
        return;
      }
      void profileStamp().then(stamp => { if (!disposed) lastProfileStamp = stamp; });
      managedKeys = null;
      schedule();
    });
    watcher.on('error', () => { if (!disposed) output.appendLine('Profile watcher unavailable; settings will be checked at next startup.'); });
    context.subscriptions.push({ dispose() { try { watcher.close(); } catch {} } });
  }
  context.subscriptions.push({ dispose() { disposed = true; clearTimeout(timer); } });
  schedule();
}

module.exports = { applyEditorProfile, vendorCompletionSettings, isRegisteredSetting, watchEditorProfile, inspectProjectConflicts, inspectEditorRuntime, managedLanguageSettings, mergeManagedValue, isSetupLanguageValue, formatConflictReport, openConflict };
