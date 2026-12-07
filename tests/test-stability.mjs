import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const { buildVsix } = require('../scripts/package-stability.cjs');
const { applyEditorProfile, vendorCompletionSettings, watchEditorProfile } = require('../extensions/workstation-stability/profile.cjs');
const { registerGoogleChat } = require('../extensions/workstation-stability/google-chat.cjs');

function editorProfile(t, options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-profile-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = path.join(base, 'editor-profile.json');
  const settings = require('../config/settings.json');
  const plan = { schema: 1, requestId: randomUUID(), setupVersion: require('../package.json').version, locale: 'ru', settings };
  fs.writeFileSync(file, JSON.stringify(plan));
  const values = { 'user.unrelated': 'KEEP', 'editor.fontSize': 9, '[typescript]': { 'editor.rulers': [120] }, ...options.values };
  const state = {}, updates = [];
  const context = { subscriptions: [], globalState: { get(key) { return state[key]; }, async update(key, value) { state[key] = value; } } };
  let failKey = options.failKey;
  const vscode = { env: { language: options.language || 'ru' }, ConfigurationTarget: { Global: 1 },
    window: {}, extensions: { all: options.extensions || [] },
    workspace: { getConfiguration(_section, scope) { return {
      ...Object.fromEntries(Object.keys(values).filter(key => key.startsWith('[')).map(key => [key, values[key]])),
      inspect(key) { return { globalValue: values[key], defaultValue: null }; },
      get(key) { return options.overrides?.[key] ?? (scope ? values['[' + scope.languageId + ']']?.[key] : undefined) ?? values[key]; },
      async update(key, value, target) {
        assert.equal(target, 1);
        if (key === failKey) throw new Error('Fixture write failure');
        values[key] = value; updates.push(key);
      },
    }; } } };
  return { plan, values, state, updates, file, context, vscode, allowWrites() { failKey = undefined; } };
}

test('A preservation request retains vendor AI completion and edits made after installer planning', async t => {
  const f = editorProfile(t, { values: { 'codeium.enableTabCompletion': true, 'editor.tabSize': 7 }, extensions: [{ packageJSON: { contributes: { configuration: { properties: { 'codeium.enableTabCompletion': { type: 'boolean' } } } } } }] });
  const plan = { ...f.plan, preserveExisting: true, settings: { 'editor.tabSize': 4 } };
  fs.writeFileSync(f.file, JSON.stringify(plan));
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.values['editor.tabSize'], 7);
  assert.equal(f.values['codeium.enableTabCompletion'], true);
  assert.equal(f.updates.length, 0);
  assert.deepEqual(result.preservedExisting, ['editor.tabSize', 'editor.fontSize']);
  assert.equal(f.values['editor.fontSize'], 9);
  assert.deepEqual(result.vendorCompletionSwitches, []);
});

test('A preserved English locale is accepted and does not request a Russian restart', async t => {
  const f = editorProfile(t, { language: 'en' });
  fs.writeFileSync(f.file, JSON.stringify({ ...f.plan, locale: 'en', preserveExisting: true, settings: {} }));
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(result.requestedLanguage, 'en');
  assert.equal(result.restartRequired, false);
});

test('Editor applies the whole managed profile, selects formatter/icons and keeps normal completion with AI ghost text disabled', async t => {
  const f = editorProfile(t);
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.failed, []);
  assert.equal(f.values['editor.defaultFormatter'], 'esbenp.prettier-vscode');
  assert.equal(f.values['workbench.iconTheme'], 'material-icon-theme');
  assert.equal(f.values['workbench.colorTheme'], 'Aster One Dark Pro');
  assert.equal(f.values['workbench.colorCustomizations']['[One Dark Pro]'], undefined);
  assert.equal(f.values['editor.tokenColorCustomizations']['[One Dark Pro]'], undefined);
  assert.equal(f.values['editor.fontWeight'], '400');
  assert.equal(f.values['window.zoomLevel'], 0);
  assert.equal(f.values['files.autoSave'], 'afterDelay');
  assert.equal(f.values['calmTypeScript.typingPulse'], true);
  assert.equal(f.values['editor.inlineSuggest.enabled'], false);
  assert.equal(f.values['editor.suggestOnTriggerCharacters'], true);
  assert.equal(f.values['typescript.suggest.autoImports'], true);
  assert.equal(f.values['editor.wordBasedSuggestions'], 'off');
  assert.equal(f.values['editor.snippetSuggestions'], 'top');
  assert.equal(f.values['editor.suggest.showWords'], false);
  assert.equal(f.values['editor.suggest.showKeywords'], true);
  assert.equal(f.values['editor.suggest.showVariables'], true);
  assert.equal(f.values['editor.suggest.showFunctions'], true);
  assert.equal(f.values['editor.suggest.showClasses'], true);
  assert.equal(f.values['editor.suggest.showFiles'], true);
  assert.equal(f.values['emmet.showExpandedAbbreviation'], 'always');
  assert.deepEqual(f.values['[typescript]']['editor.rulers'], [120]);
  assert.equal(f.values['[typescript]']['editor.defaultFormatter'], 'esbenp.prettier-vscode');
  assert.equal(f.values['user.unrelated'], 'KEEP');
  assert.equal(f.state.editorProfilePreviousSettings.settings.find(item => item.key === 'editor.fontSize').value, 9);
  const count = f.updates.length;
  f.values['editor.fontSize'] = 17;
  assert.match((await applyEditorProfile(f.vscode, f.context, { file: f.file })).skipped, /already applied/);
  assert.equal(f.updates.length, count);
  assert.equal(f.values['editor.fontSize'], 17);
  f.plan.requestId = randomUUID(); fs.writeFileSync(f.file, JSON.stringify(f.plan));
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.values['editor.fontSize'], 17, 'A new setup request preserves the selected font size');
});

test('An applied request restores managed values found at defaults once and keeps explicit user values', async t => {
  const f = editorProfile(t);
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  for (const key of Object.keys(f.plan.settings)) if (key !== 'user.unrelated') delete f.values[key];
  f.values['editor.minimap.enabled'] = true;
  f.values['[typescript]'] = { 'editor.rulers': [80] };
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.match(result.skipped, /restored \d+ managed values found at defaults/);
  assert.equal(f.values['editor.tabSize'], 2);
  assert.equal(f.values['files.autoSave'], 'afterDelay');
  assert.equal(f.values['workbench.colorTheme'], 'Aster One Dark Pro');
  assert.equal(f.values['editor.minimap.enabled'], true, 'An explicit value set after the request stays');
  assert.ok(result.overrides.includes('editor.minimap.enabled'), 'and is reported as different from the profile');
  assert.deepEqual(f.values['[typescript]'], { 'editor.rulers': [80] }, 'An explicit language block stays');
  assert.equal(f.values['user.unrelated'], 'KEEP');
  delete f.values['editor.tabSize'];
  const count = f.updates.length;
  const repeated = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.updates.length, count, 'A value reset again after its restore is left to the user');
  assert.match(repeated.skipped, /verified current values/);
  f.plan.requestId = randomUUID(); fs.writeFileSync(f.file, JSON.stringify(f.plan));
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.values['editor.tabSize'], 2, 'A new setup request applies it again');
  assert.equal(f.values['editor.minimap.enabled'], false);
});

test('A new setup request preserves a manual theme while explicit Apply can restore the managed default', async t => {
  const f = editorProfile(t, { values: { 'workbench.colorTheme': 'One Dark Pro Flat', 'asterAppearance.theme': 'Nord Light' } });
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.values['workbench.colorTheme'], 'One Dark Pro Flat');
  f.plan.requestId = randomUUID();
  fs.writeFileSync(f.file, JSON.stringify(f.plan));
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.values['workbench.colorTheme'], 'One Dark Pro Flat');
  assert.equal(f.values['asterAppearance.theme'], 'Nord Light', 'the chosen Aster palette survives a new setup request');
  await applyEditorProfile(f.vscode, f.context, { file: f.file, force: true });
  assert.equal(f.values['workbench.colorTheme'], 'Aster One Dark Pro');
  assert.equal(f.values['asterAppearance.theme'], 'One Dark Pro');
});

test('Ordinary profile application preserves all native editor and terminal cursor choices', async t => {
  const choices = { 'editor.cursorBlinking': 'phase', 'editor.cursorSmoothCaretAnimation': 'explicit', 'editor.cursorStyle': 'block',
    'editor.cursorWidth': 4, 'terminal.integrated.cursorBlinking': false, 'terminal.integrated.cursorStyle': 'underline',
    'terminal.integrated.cursorWidth': 5 };
  const f = editorProfile(t, { values: choices });
  for (let run = 0; run < 2; run++) {
    await applyEditorProfile(f.vscode, f.context, { file: f.file });
    for (const [key, value] of Object.entries(choices)) assert.equal(f.values[key], value);
    f.plan.requestId = randomUUID();
    fs.writeFileSync(f.file, JSON.stringify(f.plan));
  }
});

test('Empty Error Lens defaults preserve personal exclusion lists on active-profile apply, repeat and explicit reset', async t => {
  const personal = { 'errorLens.excludeBySource': ['personal-linter'], 'errorLens.excludeByMessage': ['^ignore$'] };
  const f = editorProfile(t, { values: personal });
  for (const force of [false, false, true]) {
    const result = await applyEditorProfile(f.vscode, f.context, { file: f.file, force });
    for (const [key, value] of Object.entries(personal)) {
      assert.deepEqual(f.values[key], value);
      assert.ok(!result.overrides?.includes(key), 'Personal lists are not a managed-default conflict');
    }
  }
});

test('Legacy React snippet refresh uses unchanged effective defaults, restores assignment and preserves a concurrent personal change', async t => {
  const { refreshReactSnippets } = require('../extensions/workstation-stability/react-snippets.cjs');
  for (const concurrent of [false, true]) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-react-refresh-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.mkdirSync(path.join(base, 'lib/snippets'), { recursive: true });
    const file = path.join(base, 'lib/snippets/generated.json');
    const cache = imports => Object.fromEntries(['rfc', 'rafce'].map(prefix => [prefix, { prefix, body: imports ? ['import React from "react"'] : ['export default function Component() {}'] }]));
    fs.writeFileSync(file, JSON.stringify(cache(true)));
    const values = { importReactOnTop: false }, defaults = { importReactOnTop: true, languageScopes: 'javascript,typescriptreact', prettierEnabled: false, typescript: true };
    const updates = [];
    const configuration = { get: key => values[key] ?? defaults[key], inspect: key => ({ globalValue: values[key], defaultValue: defaults[key] }), async update(key, value, target) {
      assert.equal(target, 1); assert.equal(key, 'languageScopes');
      values[key] = value; updates.push(value);
      assert.equal(values[key] ?? defaults[key], defaults[key], 'Effective scope does not change during the public configuration round-trip');
      fs.writeFileSync(file, JSON.stringify(cache(false)));
      if (concurrent && updates.length === 1) values[key] = 'personal-concurrent-scopes';
    } };
    const vscode = { ConfigurationTarget: { Global: 1 }, workspace: { getConfiguration: () => configuration },
      extensions: { getExtension: () => ({ packageJSON: { version: '4.4.3' }, extensionPath: base, async activate() {} }) } };
    const result = await refreshReactSnippets(vscode);
    assert.equal(result.status, 'refreshed');
    assert.equal(result.reloadWindowMayBeRequired, true);
    assert.deepEqual(updates, concurrent ? [defaults.languageScopes] : [defaults.languageScopes, undefined]);
    assert.equal(values.languageScopes, concurrent ? 'personal-concurrent-scopes' : undefined);
    assert.equal((await refreshReactSnippets(vscode)).status, 'current');
    assert.equal(values.importReactOnTop, false);
  }
});

test('React refresh leaves unknown versions and a deliberate effective React-import override untouched', async () => {
  const { refreshReactSnippets } = require('../extensions/workstation-stability/react-snippets.cjs');
  for (const version of ['4.4.3', '5.0.2']) {
    const vscode = { extensions: { getExtension: () => ({ packageJSON: { version }, async activate() { assert.fail('An override/unknown version must not be activated by refresh'); } }) },
      workspace: { getConfiguration: () => ({ get: () => true, update() { assert.fail('Do not change unrelated preferences'); } }) } };
    assert.equal((await refreshReactSnippets(vscode)).status, version === '4.4.3' ? 'override-preserved' : 'not-needed');
  }
});

test('React refresh rechecks personal overrides after asynchronous vendor activation', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-react-race-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'lib/snippets'), { recursive: true });
  fs.writeFileSync(path.join(base, 'lib/snippets/generated.json'), JSON.stringify({ rfc: { prefix: 'rfc', body: ['import React from "react"'] } }));
  let enabled = false;
  const vscode = { workspace: { getConfiguration: () => ({ get: () => enabled, update() { assert.fail('Do not override a concurrent personal preference'); } }) },
    extensions: { getExtension: () => ({ extensionPath: base, packageJSON: { version: '4.4.3' }, async activate() { enabled = true; } }) } };
  assert.equal((await require('../extensions/workstation-stability/react-snippets.cjs').refreshReactSnippets(vscode)).status, 'override-preserved');
  assert.equal(enabled, true);
});

test('A named active profile migrates its own stale combined language overrides and keeps personal keys', async t => {
  const selector = '[javascript][typescript]';
  const f = editorProfile(t, { values: { [selector]: { 'editor.tabSize': 2, 'editor.tabCompletion': 'off',
    'editor.renderValidationDecorations': 'off', 'editor.rulers': [100] }, '[python]': { 'editor.tabSize': 8 },
    'problems.visibility': false } });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.overrides, ['[python].editor.tabSize'], 'Only the preserved personal Python preference remains different');
  assert.equal(Object.hasOwn(f.values[selector], 'editor.tabSize'), false, 'The global two-space profile applies');
  assert.equal(Object.hasOwn(f.values[selector], 'editor.tabCompletion'), false);
  assert.equal(f.values['editor.tabSize'], 2);
  assert.equal(f.values[selector]['editor.defaultFormatter'], 'esbenp.prettier-vscode');
  assert.equal(f.values[selector]['editor.renderValidationDecorations'], 'off');
  assert.equal(f.values['problems.visibility'], true);
  assert.deepEqual(f.values[selector]['editor.rulers'], [100]);
  assert.equal(f.values['[python]']['editor.tabSize'], 8);
  const count = f.updates.length;
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.updates.length, count, 'Reopening an applied profile does not repeatedly write settings');
});

test('isSetupLanguageValue retires legacy bottom snippetSuggestions in JS/TS selectors without touching deliberate personal choices', () => {
  const { isSetupLanguageValue } = require('../extensions/workstation-stability/profile.cjs');
  for (const selector of ['[javascript]', '[javascriptreact]', '[typescript]', '[typescriptreact]', '[javascript][typescript]']) {
    assert.equal(isSetupLanguageValue(selector, 'editor.snippetSuggestions', 'bottom'), true, selector + ' bottom migrates');
    assert.equal(isSetupLanguageValue(selector, 'editor.snippetSuggestions', 'none'), false, selector + ' none stays personal');
    assert.equal(isSetupLanguageValue(selector, 'editor.snippetSuggestions', 'top'), true, selector + ' legacy top policy migrates');
  }
  assert.equal(isSetupLanguageValue('[python]', 'editor.snippetSuggestions', 'bottom'), false, 'non-JS/TS languages keep their own setting');
});

test('A profile preserves an unowned diagnostic option when managed language values already match', async t => {
  const settings = require('../config/settings.json');
  const f = editorProfile(t, { values: { '[typescript]': { ...settings['[typescript]'],
    'editor.renderValidationDecorations': 'off', 'editor.rulers': [99] } } });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(result.failed, []);
  assert.equal(f.values['[typescript]']['editor.renderValidationDecorations'], 'off');
  assert.deepEqual(f.values['[typescript]']['editor.rulers'], [99]);
  assert.equal(f.values['problems.visibility'], true);
  const count = f.updates.length;
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(f.updates.length, count);
});

test('The active profile retains personal colors, language mappings, shells and connection groups while applying managed entries', async t => {
  const personal = { 'workbench.colorCustomizations': { 'editor.background': '#101010' },
    'files.associations': { '*.personal': 'plaintext' },
    'workbench.editorAssociations': { '*.personalbook': 'personal.notebook' },
    'files.watcherExclude': { '**/personal-cache/**': true }, 'search.exclude': { '**/personal-cache': true }, 'emmet.includeLanguages': { 'vue-html': 'html' },
    'tailwindCSS.includeLanguages': { astro: 'html' },
    'terminal.integrated.profiles.windows': { PersonalShell: { path: 'C:/personal/shell.exe' } },
    'personal.connectionGroups': [{ name: 'Personal databases', id: 'personal' }] };
  const f = editorProfile(t, { values: personal });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.overrides, []);
  assert.equal(f.values['workbench.colorCustomizations']['editor.background'], '#101010');
  assert.equal(f.values['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
  assert.equal(f.values['explorer.fileNesting.patterns']['package.json'], require('../config/settings.json')['explorer.fileNesting.patterns']['package.json']);
  assert.equal(f.values['files.associations']['*.personal'], 'plaintext');
  assert.equal(f.values['workbench.editorAssociations']['*.personalbook'], 'personal.notebook');
  assert.equal(f.values['files.watcherExclude']['**/personal-cache/**'], true);
  assert.equal(f.values['search.exclude']['**/personal-cache'], true);
  assert.equal(f.values['files.associations']['*.tsx'], 'typescriptreact');
  assert.equal(f.values['emmet.includeLanguages']['vue-html'], 'html');
  assert.equal(f.values['tailwindCSS.includeLanguages'].astro, 'html');
  assert.equal(f.values['terminal.integrated.profiles.windows'].PersonalShell.path, 'C:/personal/shell.exe');
  assert.deepEqual(f.values['personal.connectionGroups'], personal['personal.connectionGroups']);
});

test('Runtime reports English as requiring full restart and reports workspace overrides without modifying the project', async t => {
  const overrides = { 'editor.defaultFormatter': 'project.formatter' };
  const f = editorProfile(t, { language: 'en', overrides });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(result.status, 'needs-attention');
  assert.equal(result.restartRequired, true);
  assert.ok(result.overrides.includes('editor.defaultFormatter'));
  assert.ok(result.overrides.includes('[typescript].editor.defaultFormatter'));
  assert.deepEqual(overrides, { 'editor.defaultFormatter': 'project.formatter' });
  const english = editorProfile(t, { language: 'en' });
  assert.equal((await applyEditorProfile(english.vscode, english.context, { file: english.file })).status, 'restart-required');
});

test('Failed active-profile writes remain retryable and are not reported as applied', async t => {
  const f = editorProfile(t, { failKey: 'editor.defaultFormatter' });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(result.failed, ['editor.defaultFormatter']);
  assert.equal(result.status, 'needs-attention');
  assert.equal(f.state.editorProfileRequest, undefined);
  assert.equal(f.state.editorProfilePreviousSettings.settings.find(item => item.key === 'editor.fontSize').value, 9);
  f.allowWrites();
  assert.equal((await applyEditorProfile(f.vscode, f.context, { file: f.file })).status, 'applied');
  assert.equal(f.state.editorProfilePreviousSettings.settings.find(item => item.key === 'editor.fontSize').value, 9);
});

test('The same setup request rechecks the actual language after restart without rewriting settings', async t => {
  const f = editorProfile(t, { language: 'en' });
  assert.equal((await applyEditorProfile(f.vscode, f.context, { file: f.file })).restartRequired, true);
  const writes = f.updates.length;
  f.vscode.env.language = 'ru';
  const current = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(current.status, 'applied');
  assert.equal(current.restartRequired, false);
  assert.equal(current.language, 'ru');
  assert.equal(f.updates.length, writes);
});

test('Startup and a new installer request automatically apply settings through the watched profile without manual commands', async t => {
  const f = editorProfile(t);
  const commands = new Map(), output = [];
  f.vscode.commands = { registerCommand(key, action) { commands.set(key, action); return { dispose() { commands.delete(key); } }; } };
  f.vscode.window.showWarningMessage = async () => assert.fail('No partial settings expected');
  f.vscode.window.showInformationMessage = async () => assert.fail('Russian is already active');
  watchEditorProfile(f.vscode, f.context, { appendLine(line) { output.push(line); } }, { file: f.file, debounceMs: 25 });
  t.after(() => { for (const disposable of f.context.subscriptions) disposable.dispose(); });
  async function waitForRequest() {
    const until = Date.now() + 5000;
    while (f.state.editorProfileRequest !== f.plan.requestId && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.state.editorProfileRequest, f.plan.requestId);
  }
  await waitForRequest();
  assert.equal(f.values['editor.fontSize'], 9, 'Startup preserves the personal font size');
  f.values['editor.fontSize'] = 8;
  f.plan.requestId = randomUUID(); fs.writeFileSync(f.file, JSON.stringify(f.plan));
  await waitForRequest();
  assert.equal(f.values['editor.fontSize'], 8, 'A repeated setup request preserves the changed font size');
  assert.ok(commands.has('workstationStability.applySettings'));
  assert.ok(output.some(line => line.includes('"status":"applied"')));
});

test('A manual Apply issued while a check is running keeps its force (K4 regression)', async t => {
  const f = editorProfile(t);
  f.vscode.window.showWarningMessage = async () => 'Restore defaults';
  const commands = new Map();
  f.vscode.commands = { registerCommand(key, action) { commands.set(key, action); return { dispose() { commands.delete(key); } }; } };
  let changeHandler;
  f.vscode.workspace.onDidChangeConfiguration = handler => { changeHandler = handler; return { dispose() {} }; };
  const originalUpdate = f.context.globalState.update.bind(f.context.globalState);
  let hold;
  f.context.globalState.update = async (key, value) => {
    if (key === 'editorProfileStatus' && hold) {
      hold.entered?.();
      await hold.promise;
    }
    return originalUpdate(key, value);
  };
  watchEditorProfile(f.vscode, f.context, { appendLine() {}, show() {} }, { file: f.file, debounceMs: 25 });
  t.after(() => { for (const disposable of f.context.subscriptions) disposable.dispose(); });
  const initialDeadline = Date.now() + 5000;
  while (f.state.editorProfileRequest !== f.plan.requestId && Date.now() < initialDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.state.editorProfileRequest, f.plan.requestId, 'The initial check applied and recorded the request');
  f.values['editor.fontSize'] = 17;
  hold = {};
  hold.promise = new Promise(resolve => { hold.resolve = resolve; });
  const enteredHold = new Promise(resolve => { hold.entered = resolve; });
  changeHandler();
  await enteredHold;
  const manual = commands.get('workstationStability.applySettings')();
  hold.resolve(); hold = null;
  await manual;
  const rerunDeadline = Date.now() + 5000;
  while (!f.updates.includes('editor.fontSize') && Date.now() < rerunDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.values['editor.fontSize'], f.plan.settings['editor.fontSize'], 'The forced rerun restored the managed value');
  assert.ok(f.updates.includes('editor.fontSize'), 'The forced rerun actually wrote the setting');
});

test('Force-defaults command explains theme replacement and Cancel preserves personal theme and tokens', async t => {
  const personal = { scope: 'comment.custom', settings: { foreground: '#123456' } };
  const f = editorProfile(t, { values: { 'workbench.colorTheme': 'Light+',
    'editor.tokenColorCustomizations': { '[Light+]': { comments: '#234567' }, textMateRules: [personal] } } });
  const commands = new Map(); let choice = 'Cancel';
  f.vscode.commands = { registerCommand(key, action) { commands.set(key, action); return { dispose() {} }; } };
  f.vscode.window.showWarningMessage = async (message, options) => {
    assert.match(message, /theme will be replaced/); assert.equal(options.modal, true); return choice;
  };
  watchEditorProfile(f.vscode, f.context, { appendLine() {} }, { file: f.file, debounceMs: 25 });
  t.after(() => f.context.subscriptions.forEach(item => item.dispose()));
  const until = Date.now() + 5000;
  while (f.state.editorProfileRequest !== f.plan.requestId && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.state.editorProfileRequest, f.plan.requestId);
  const before = JSON.stringify(f.values);
  assert.deepEqual(await commands.get('workstationStability.applySettings')(), { cancelled: true });
  assert.equal(JSON.stringify(f.values), before);
  choice = 'Restore defaults'; await commands.get('workstationStability.applySettings')();
  assert.equal(f.values['workbench.colorTheme'], 'Aster One Dark Pro');
  assert.equal(f.values['editor.tokenColorCustomizations']['[Light+]'].comments, '#234567');
  assert.ok(f.values['editor.tokenColorCustomizations'].textMateRules.some(rule => JSON.stringify(rule) === JSON.stringify(personal)));
});

test('editorProfilePendingKeys retries unavailable settings once their extension registers via extensions.onDidChange', async t => {
  const f = editorProfile(t, { values: { 'tailwindCSS.emmetCompletions': false } });
  let tailwindRegistered = false;
  const get = f.vscode.workspace.getConfiguration;
  f.vscode.workspace.getConfiguration = (...args) => {
    const configuration = get(...args);
    const inspect = configuration.inspect;
    configuration.inspect = key => key.startsWith('tailwindCSS.') && !tailwindRegistered ? { globalValue: f.values[key] } : inspect(key);
    return configuration;
  };
  let onExtensionsChange;
  f.vscode.extensions.onDidChange = handler => { onExtensionsChange = handler; return { dispose() {} }; };
  f.vscode.commands = { registerCommand: () => ({ dispose() {} }) };
  let statusWrites = 0;
  const origUpdate = f.context.globalState.update.bind(f.context.globalState);
  f.context.globalState.update = async (key, value) => {
    if (key === 'editorProfileStatus') statusWrites++;
    return origUpdate(key, value);
  };

  watchEditorProfile(f.vscode, f.context, { appendLine() {} }, { file: f.file, debounceMs: 20 });
  t.after(() => f.context.subscriptions.forEach(item => item.dispose()));
  const waitUntil = async predicate => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), 'Timed out waiting for expected profile state');
  };

  await waitUntil(() => f.state.editorProfileRequest === f.plan.requestId);
  assert.ok(f.state.editorProfilePendingKeys?.keys?.includes('tailwindCSS.emmetCompletions'),
    'Unavailable setting is persisted in editorProfilePendingKeys');
  assert.equal(f.values['tailwindCSS.emmetCompletions'], false, 'Unavailable setting is not written before extension registers');

  tailwindRegistered = true;
  f.vscode.extensions.all = [{ packageJSON: { contributes: { configuration: { properties: {
    'tailwindCSS.emmetCompletions': { type: 'boolean', default: false },
  } } } } }];
  onExtensionsChange();
  await waitUntil(() => f.state.editorProfilePendingKeys === undefined);
  assert.equal(f.values['tailwindCSS.emmetCompletions'], true,
    'Pending key is applied automatically once its extension registers, even when previous value was non-default');
  assert.equal(f.state.editorProfileStatus.unavailable.length, 0);

  const writesBefore = statusWrites;
  onExtensionsChange();
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(statusWrites, writesBefore, 'extensions.onDidChange is a no-op once no pending unavailable keys remain');
});

test('applyEditorProfile skips identical globalState.update writes on steady-state reruns', async t => {
  const f = editorProfile(t);
  const get = f.vscode.workspace.getConfiguration;
  f.vscode.workspace.getConfiguration = (...args) => {
    const configuration = get(...args);
    const inspect = configuration.inspect;
    configuration.inspect = key => key === 'tailwindCSS.emmetCompletions' ? { globalValue: undefined } : inspect(key);
    return configuration;
  };
  const globalWrites = [];
  const origUpdate = f.context.globalState.update.bind(f.context.globalState);
  f.context.globalState.update = async (key, value) => {
    globalWrites.push(key);
    return origUpdate(key, value);
  };

  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.ok(globalWrites.includes('editorProfilePreviousSettings'));
  assert.ok(globalWrites.includes('editorProfilePendingKeys'));
  assert.ok(globalWrites.includes('editorProfileStatus'));
  assert.ok(globalWrites.includes('editorProfileRequest'));

  globalWrites.length = 0;
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(globalWrites, ['editorProfileStatus'],
    'Second run updates only editorProfileStatus without rewriting request, previousSettings, or unchanged pendingKeys');

  globalWrites.length = 0;
  await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.deepEqual(globalWrites, [], 'Steady-state rerun performs zero redundant globalState.update writes');
});

test('watchEditorProfile coalesces rapid change events within debounceMs and blocks schedule() after dispose()', async t => {
  const f = editorProfile(t);
  let changeHandler, workspaceHandler, editorHandler;
  f.vscode.commands = { registerCommand: () => ({ dispose() {} }) };
  f.vscode.workspace.onDidChangeConfiguration = handler => { changeHandler = handler; return { dispose() {} }; };
  f.vscode.workspace.onDidChangeWorkspaceFolders = handler => { workspaceHandler = handler; return { dispose() {} }; };
  f.vscode.window.onDidChangeActiveTextEditor = handler => { editorHandler = handler; return { dispose() {} }; };

  let applyCount = 0;
  const origGetConfig = f.vscode.workspace.getConfiguration;
  const origGetState = f.context.globalState.get.bind(f.context.globalState);
  f.context.globalState.get = key => {
    if (key === 'editorProfilePreviousSettings') applyCount++;
    return origGetState(key);
  };

  watchEditorProfile(f.vscode, f.context, { appendLine() {} }, { file: f.file, debounceMs: 60 });
  t.after(() => f.context.subscriptions.forEach(item => item.dispose()));
  const waitUntil = async predicate => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate());
  };
  await waitUntil(() => f.state.editorProfileRequest === f.plan.requestId);
  await new Promise(resolve => setTimeout(resolve, 15));
  const countAfterStartup = applyCount;

  for (let i = 0; i < 5; i++) {
    changeHandler({ affectsConfiguration: key => key === 'editor.tabSize' });
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(applyCount - countAfterStartup, 1, '5 rapid config events inside debounceMs coalesce into exactly 1 apply');

  for (const disposable of f.context.subscriptions) disposable.dispose();
  const countAfterDispose = applyCount;
  let configReadsAfterDispose = 0;
  f.vscode.workspace.getConfiguration = (...args) => { configReadsAfterDispose++; return origGetConfig(...args); };
  changeHandler({ affectsConfiguration: () => true });
  workspaceHandler();
  editorHandler({ document: { uri: { toString: () => 'file:///after-dispose.ts' }, languageId: 'typescript' } });
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(applyCount, countAfterDispose, 'schedule() must not run apply() after dispose()');
  assert.equal(configReadsAfterDispose, 0, 'disposed watcher performs zero configuration reads');
});

test('An unregistered optional setting is reported unavailable instead of being written or counted as configured', async t => {
  const f = editorProfile(t);
  const get = f.vscode.workspace.getConfiguration;
  f.vscode.workspace.getConfiguration = (...args) => {
    const configuration = get(...args);
    const inspect = configuration.inspect;
    configuration.inspect = key => key.startsWith('tailwindCSS.') ? { globalValue: true } : inspect(key);
    return configuration;
  };
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.ok(result.unavailable.includes('tailwindCSS.emmetCompletions'));
  assert.ok(!f.updates.some(key => key.startsWith('tailwindCSS.')));
  assert.equal(result.settingsChecked, Object.keys(f.plan.settings).length - result.unavailable.length);
  assert.deepEqual(result.failed, []);
});

test('Vendor AI switches come only from actual installed configuration declarations and do not affect chat or native IntelliSense', async t => {
  const extensions = [{ packageJSON: { contributes: { configuration: { properties: {
    'antigravity.enableTabAutocomplete': { type: 'boolean' },
    'antigravity.autocomplete.enabled': { type: 'boolean' },
    'antigravity.disableSupercomplete': { type: 'boolean' },
    'antigravity.chat.enabled': { type: 'boolean' },
    'antigravity.autocomplete.model': { type: 'string' },
    'editor.suggestOnTriggerCharacters': { type: 'boolean' },
  } } } } }];
  assert.deepEqual(vendorCompletionSettings(extensions), {
    'antigravity.enableTabAutocomplete': false, 'antigravity.autocomplete.enabled': false,
    'antigravity.disableSupercomplete': true,
  });
  const f = editorProfile(t, { extensions });
  const result = await applyEditorProfile(f.vscode, f.context, { file: f.file });
  assert.equal(result.vendorCompletionSwitches.length, 3);
  assert.equal(f.values['antigravity.enableTabAutocomplete'], false);
  assert.equal(f.values['antigravity.disableSupercomplete'], true);
  assert.equal(f.values['antigravity.chat.enabled'], undefined);
  assert.equal(f.values['editor.suggestOnTriggerCharacters'], true);
});

test('Published stability VSIX reproduces source bytes, its MIT license and shortcuts available in every profile', () => {
  assert.deepEqual(require('../extensions/workstation-stability/package.json').contributes.keybindings, require('../config/keybindings.json'));
  const tab = require('../config/keybindings.json').find(item => item.key === 'tab');
  assert.equal(tab.command, 'acceptSelectedSuggestion');
  for (const guard of ['editorTextFocus', 'suggestWidgetVisible', 'suggestWidgetHasFocusedSuggestion', '!editorReadonly', '!tabMovesFocus']) {
    assert.ok(tab.when.split(' && ').includes(guard), 'Tab must respect context: ' + guard);
  }
  const result = buildVsix();
  assert.deepEqual(fs.readFileSync(result.file), result.bytes);
  let offset = 0;
  const names = [];
  while (result.bytes.readUInt32LE(offset) === 0x04034b50) {
    const header = result.bytes.subarray(offset, offset + 30);
    const size = header.readUInt32LE(18), nameSize = header.readUInt16LE(26), extraSize = header.readUInt16LE(28);
    const name = result.bytes.subarray(offset + 30, offset + 30 + nameSize).toString('utf8');
    const start = offset + 30 + nameSize + extraSize;
    const bytes = inflateRawSync(result.bytes.subarray(start, start + size));
    names.push(name);
    if (name.startsWith('extension/')) {
      const source = name === 'extension/LICENSE.txt' ? fs.readFileSync(path.join(root, 'LICENSE')) : require('../scripts/package-stability.cjs').payload(root).get(name.slice(10));
      assert.ok(source, 'Every packaged asset has an independently checked source: ' + name);
      assert.deepEqual(bytes, source, name);
    }
    offset = start + size;
  }
  assert.equal(names.length, 14);
  assert.ok(names.includes('extension/import-suggestions.cjs'), 'native import fixes are available from member completions');
  for (const retired of ['maintenance.cjs', 'gallery-updates.cjs', 'jelly-patch.cjs']) assert.ok(!names.includes('extension/' + retired), retired + ' is no longer shipped');
  assert.ok(names.includes('extension/ai-assistant.cjs'), 'the optional local AI SecretStorage helper ships with the stability helper');
  assert.ok(names.includes('extension/inline-diff-guard.cjs'), 'the inlineDiff undo guard ships with the stability helper');
  assert.ok(names.includes('extension/google-chat.cjs'), 'startup can place the official Google chat in the Secondary Side Bar');
  assert.ok(names.includes('extension/questions.cjs'));
  assert.ok(names.includes('extension/icon.png'), 'The published extension includes its actual icon');
  assert.equal(result.bytes.readUInt32LE(offset), 0x02014b50);
});

test('Global helper activation registers only live commands and uses the native VS Code reload', () => {
  const result = execFileSync(process.execPath, [path.join(root, 'tests/fixtures/stability-helper.cjs')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(JSON.parse(result).passed, 5);
});

test('The official Google view opens once in the Secondary Side Bar and keeps an existing editor focused', async () => {
  const { contributes } = require('../extensions/workstation-stability/package.json');
  const container = contributes.viewsContainers.secondarySidebar[0];
  assert.equal(contributes.configuration.properties['workstationStability.googleChat.openOnStartup'].default, true);
  const calls = [];
  let enabled = true;
  let editor = {};
  let officialViewId = 'antigravity.panel';
  let openManually;
  const context = { subscriptions: [] };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: () => enabled }) },
    window: { get activeTextEditor() { return editor; } },
    extensions: { getExtension(id) {
      assert.equal(id, 'google.google-antigravity');
      return { packageJSON: { contributes: { views: { 'antigravity-sidebar': [{ id: officialViewId }] } } } };
    } },
    commands: {
      registerCommand(id, callback) {
        assert.equal(id, 'workstationStability.openGoogleChat');
        openManually = callback;
        return { dispose() {} };
      },
      async executeCommand(id, args) { calls.push([id, args]); },
    },
  };
  const output = { appendLine() { assert.fail('Opening the native view should succeed'); } };
  const move = ['vscode.moveViews', { viewIds: ['antigravity.panel'], destinationId: `workbench.view.extension.${container.id}` }];

  await registerGoogleChat(vscode, context, output);
  assert.deepEqual(calls, [move, ['workbench.action.focusActiveEditorGroup', undefined]]);
  assert.equal(context.subscriptions.length, 1, 'The extension registers one manual command without persistent job subscriptions');

  calls.length = 0;
  editor = undefined;
  await registerGoogleChat(vscode, context, output);
  assert.deepEqual(calls, [move], 'An empty window opens the official chat');

  calls.length = 0;
  officialViewId = 'unrelated.view';
  await registerGoogleChat(vscode, context, output);
  assert.deepEqual(calls, [], 'An unavailable view leaves the window alone');

  officialViewId = 'antigravity.panel';
  enabled = false;
  await registerGoogleChat(vscode, context, output);
  assert.deepEqual(calls, [], 'An explicit preference disables startup opening');
  await openManually();
  assert.deepEqual(calls, [move], 'Manual command can still restore the right-side location after opting out');
});

test('The skill inventory contains only the active workstation skills', () => {
  const inventory = require('../config/skill-inventory.json');
  const actual = fs.readdirSync(path.join(root, 'skills')).filter(name => fs.existsSync(path.join(root, 'skills', name, 'SKILL.md'))).sort();
  assert.deepEqual(inventory.skills, actual);
  assert.deepEqual(actual, ['agent-browser', 'in-chat-screenshot-to-code',
    'workstation-frontend-mentor', 'workstation-practice']);
});

test('Built-in Node.js IntelliSense provides auto-imports, member access, module specifiers, Quick Fix, and yields to @types/node', t => {
  const { registerImportSuggestions, _nodeInternals } = require('../extensions/workstation-stability/import-suggestions.cjs');
  _nodeInternals.clearNodeCaches();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-node-intelli-'));
  t.after(() => {
    _nodeInternals.clearNodeCaches();
    fs.rmSync(base, { recursive: true, force: true });
  });

  class Position {
    constructor(line, character) { this.line = line; this.character = character; }
    translate(dl = 0, dc = 0) { return new Position(this.line + dl, this.character + dc); }
    isBeforeOrEqual(other) { return this.line < other.line || (this.line === other.line && this.character <= other.character); }
  }
  class Range {
    constructor(start, end) { this.start = start; this.end = end; }
  }
  class CompletionItem {
    constructor(label, kind) { this.label = label; this.kind = kind; }
  }
  class CodeAction {
    constructor(title, kind) { this.title = title; this.kind = kind; }
  }
  class WorkspaceEdit {
    constructor() { this._edits = new Map(); }
    set(uri, edits) { this._edits.set(uri, edits); }
  }
  const TextEdit = { insert: (pos, newText) => ({ pos, newText }) };

  const providers = [];
  const codeActionProviders = [];
  const configValues = {};
  const vscodeMock = {
    Position, Range, CompletionItem, CodeAction, WorkspaceEdit, TextEdit,
    CompletionItemKind: { Module: 9, Class: 7, Function: 3, Method: 2, Constant: 21, Property: 10, Variable: 6, Reference: 18 },
    CodeActionKind: { QuickFix: { value: 'quickfix' } },
    workspace: {
      getConfiguration(section) {
        return { get(key, fallback) { return configValues[section + '.' + key] ?? fallback; } };
      },
    },
    languages: {
      registerCompletionItemProvider(_langs, provider) { providers.push(provider); return { dispose() {} }; },
      registerCodeActionsProvider(_langs, provider) { codeActionProviders.push(provider); return { dispose() {} }; },
      getDiagnostics() { return []; },
    },
  };
  const context = { subscriptions: [] };
  registerImportSuggestions(vscodeMock, context);
  assert.equal(providers.length, 2);
  assert.equal(codeActionProviders.length, 1);
  const nodeCompletion = providers[1];
  const nodeActions = codeActionProviders[0];

  function makeDoc(fsPath, text, languageId = 'javascript') {
    const lines = text.split('\n');
    const offsets = [];
    let acc = 0;
    for (const line of lines) { offsets.push(acc); acc += line.length + 1; }
    return {
      fileName: fsPath,
      uri: { scheme: 'file', fsPath, toString: () => 'file://' + fsPath },
      languageId,
      lineCount: lines.length,
      getText(r) {
        if (!r) return text;
        return text.slice(this.offsetAt(r.start), this.offsetAt(r.end));
      },
      lineAt(n) {
        const lineText = lines[n];
        return { text: lineText, range: new Range(new Position(n, 0), new Position(n, lineText.length)) };
      },
      offsetAt(pos) { return (offsets[pos.line] || 0) + pos.character; },
      positionAt(offset) {
        for (let i = lines.length - 1; i >= 0; i--) {
          if (offset >= offsets[i]) return new Position(i, offset - offsets[i]);
        }
        return new Position(0, 0);
      },
      getWordRangeAtPosition(pos, pattern = /[$\p{ID_Continue}]+/u) {
        const lineText = lines[pos.line] || '';
        const re = new RegExp(pattern.source, 'gu');
        for (const m of lineText.matchAll(re)) {
          if (pos.character >= m.index && pos.character <= m.index + m[0].length) {
            return new Range(new Position(pos.line, m.index), new Position(pos.line, m.index + m[0].length));
          }
        }
        return undefined;
      },
    };
  }
  function applyTextEdit(text, doc, edit) {
    const off = doc.offsetAt(edit.pos);
    return text.slice(0, off) + edit.newText + text.slice(off);
  }

  // 1. Bare partial and exact cursor before '(' in node.mjs
  const nodeFile = path.join(base, 'plain', 'node.mjs');
  fs.mkdirSync(path.dirname(nodeFile), { recursive: true });
  const partialDoc = makeDoc(nodeFile, 'pbkd');
  const partialItems = nodeCompletion.provideCompletionItems(partialDoc, new Position(0, 4));
  const pbkItem = partialItems.find(i => i.label.label === 'pbkdf2Sync');
  assert.ok(pbkItem, 'pbkd suggests pbkdf2Sync');
  assert.equal(pbkItem.label.description, 'node:crypto');
  assert.equal(applyTextEdit('pbkd', partialDoc, pbkItem.additionalTextEdits[0]), 'import { pbkdf2Sync } from "node:crypto"\npbkd');

  const callText = 'setTimeout(() => {\n  pbkdf2Sync("secret", "salt", 1_000_000, 64, "sha512")\n}, 1000)';
  const callDoc = makeDoc(nodeFile, callText);
  const callItems = nodeCompletion.provideCompletionItems(callDoc, new Position(1, '  pbkdf2Sync'.length));
  const exactPbk = callItems.find(i => i.label.label === 'pbkdf2Sync');
  assert.ok(exactPbk, 'exact pbkdf2Sync before "(" offers auto-import');
  assert.equal(applyTextEdit(callText, callDoc, exactPbk.additionalTextEdits[0]),
    'import { pbkdf2Sync } from "node:crypto"\n' + callText);

  // 2. Second import from node:crypto merges cleanly into existing named import
  const mergedText = 'import { pbkdf2Sync } from "node:crypto"\nrandomBytes(16)';
  const mergedDoc = makeDoc(nodeFile, mergedText);
  const randomItem = nodeCompletion.provideCompletionItems(mergedDoc, new Position(1, 'randomBytes'.length))
    .find(i => i.label.label === 'randomBytes');
  assert.ok(randomItem);
  assert.equal(applyTextEdit(mergedText, mergedDoc, randomItem.additionalTextEdits[0]),
    'import { pbkdf2Sync, randomBytes } from "node:crypto"\nrandomBytes(16)');

  // 3. CommonJS .cjs inserts const { readFileSync } = require("node:fs")
  const cjsFile = path.join(base, 'plain', 'script.cjs');
  const cjsDoc = makeDoc(cjsFile, 'readFileS');
  const readSyncItem = nodeCompletion.provideCompletionItems(cjsDoc, new Position(0, 'readFileS'.length))
    .find(i => i.label.label === 'readFileSync');
  assert.ok(readSyncItem);
  assert.equal(applyTextEdit('readFileS', cjsDoc, readSyncItem.additionalTextEdits[0]),
    'const { readFileSync } = require("node:fs")\nreadFileS');

  // 4. Member completions on crypto., fs., process., Buffer.
  const memberText = 'import crypto from "node:crypto"\nconst fs = require("node:fs")\ncrypto.\nfs.\nprocess.\nBuffer.';
  const memberDoc = makeDoc(nodeFile, memberText);
  assert.ok(nodeCompletion.provideCompletionItems(memberDoc, new Position(2, 'crypto.'.length)).some(i => i.label === 'pbkdf2Sync'));
  assert.ok(nodeCompletion.provideCompletionItems(memberDoc, new Position(3, 'fs.'.length)).some(i => i.label === 'readFileSync'));
  assert.ok(nodeCompletion.provideCompletionItems(memberDoc, new Position(4, 'process.'.length)).some(i => i.label === 'env'));
  assert.ok(nodeCompletion.provideCompletionItems(memberDoc, new Position(5, 'Buffer.'.length)).some(i => i.label === 'from'));

  // 5. Module specifier and named import completions
  const specDoc = makeDoc(nodeFile, 'import x from "node:');
  assert.ok(nodeCompletion.provideCompletionItems(specDoc, new Position(0, 'import x from "node:'.length)).some(i => i.label === 'node:crypto'));
  const namedDoc = makeDoc(nodeFile, 'import { pbkd } from "node:crypto"');
  const namedItems = nodeCompletion.provideCompletionItems(namedDoc, new Position(0, 'import { pbkd'.length));
  assert.ok(namedItems.some(i => i.label === 'pbkdf2Sync' && !i.additionalTextEdits));

  // 6. Quick Fix on unresolved pbkdf2Sync call
  const actions = nodeActions.provideCodeActions(callDoc, new Range(new Position(1, 2), new Position(1, 12)));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].title, 'Add import from "node:crypto"');
  assert.equal(applyTextEdit(callText, callDoc, actions[0].edit._edits.get(callDoc.uri)[0]),
    'import { pbkdf2Sync } from "node:crypto"\n' + callText);

  // 7. Single-char 'z', excluded globals ('setTimeout', 'console', 'log', 'fetch'), and comments/strings produce no bare Node auto-imports
  for (const text of ['z', 'setTimeout', 'console', 'log', 'fetch', '// pbkdf2Sync', '"pbkdf2Sync"']) {
    const doc = makeDoc(nodeFile, text);
    assert.equal(nodeCompletion.provideCompletionItems(doc, new Position(0, text.length)), undefined, 'No bare Node export for: ' + text);
  }

  // 8. Presence of node_modules/@types/node yields completely to native TypeScript (zero duplicates)
  const typedDir = path.join(base, 'with-types');
  const typesPkg = path.join(typedDir, 'node_modules', '@types', 'node', 'package.json');
  fs.mkdirSync(path.dirname(typesPkg), { recursive: true });
  fs.writeFileSync(typesPkg, '{}');
  const typedDoc = makeDoc(path.join(typedDir, 'sub', 'index.mjs'), 'pbkdf2Sync');
  assert.equal(nodeCompletion.provideCompletionItems(typedDoc, new Position(0, 'pbkdf2Sync'.length)), undefined);
  assert.equal(nodeActions.provideCodeActions(typedDoc, new Range(new Position(0, 0), new Position(0, 10))), undefined);
});
