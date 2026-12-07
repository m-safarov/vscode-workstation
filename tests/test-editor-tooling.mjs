import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const { runInstaller } = require('../lib/installer');
const { getEnvironmentPaths } = require('../lib/paths');
const { installGalleryExtensions } = require('../lib/extensions');
const catalog = require('../config/extensions.json');

test('Installation persists library IntelliSense, manual formatting and autosave in a fresh portable profile', t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-tooling-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const userProfile = path.join(base, 'User With Spaces');
    const gitBashPath = path.join(base, 'Git/bin/bash.exe');
    fs.mkdirSync(path.dirname(gitBashPath), { recursive: true });
    fs.writeFileSync(gitBashPath, 'fixture');
    const customRoots = { userProfile, appData: path.join(userProfile, 'AppData/Roaming'), localAppData: path.join(userProfile, 'AppData/Local'), gitBashPath,
        totalMemoryBytes: 4 * 1024 ** 3 };
    const env = getEnvironmentPaths(customRoots);
    const project = path.join(userProfile, 'Existing Project');
    fs.mkdirSync(project, { recursive: true });
    const projectConfigs = { '.editorconfig': 'root=true\n[*]\nindent_size=4\n', '.prettierrc': '{"tabWidth":4}\n' };
    for (const [name, bytes] of Object.entries(projectConfigs)) fs.writeFileSync(path.join(project, name), bytes);
    fs.mkdirSync(path.dirname(env.settingsJson), { recursive: true });
    const oldEditor = { 'editor.tabSize': 2, 'editor.tabCompletion': 'off', 'editor.snippetSuggestions': 'none',
        'editor.suggest.showSnippets': false, 'editor.renderValidationDecorations': 'off', 'editor.rulers': [120] };
    fs.writeFileSync(env.settingsJson, JSON.stringify({ '[typescript]': oldEditor,
        '[javascript][typescript]': oldEditor, '[python]': { 'editor.tabSize': 8 },
        'files.associations': { '*.personal': 'plaintext' },
    'workbench.editorAssociations': { '*.personalbook': 'personal.notebook' },
    'files.watcherExclude': { '**/personal-cache/**': true }, 'search.exclude': { '**/personal-cache': true }, 'emmet.includeLanguages': { 'vue-html': 'html' },
        'tailwindCSS.includeLanguages': { astro: 'html' },
        'workbench.colorCustomizations': { 'editor.background': '#101010' },
        'terminal.integrated.profiles.windows': { PersonalShell: { path: 'C:/personal/shell.exe' } },
        'personal.connectionGroups': [{ name: 'Personal databases', id: 'personal' }] }));
    const result = runInstaller({ applyProfile: true, quietCompletion: true, customRoots, repoRoot, skipExtensions: true, skipAgentBrowser: true, skipPermissions: true, skipFont: true, log() {} });
    assert.equal(result.success, true, result.failures?.join('; '));
    const settings = JSON.parse(fs.readFileSync(env.settingsJson));
    for (const language of ['javascript', 'typescript']) {
        assert.equal(settings[language + '.suggest.enabled'], true);
        assert.equal(settings[language + '.suggest.autoImports'], true);
        assert.equal(settings[language + '.suggest.includeCompletionsForImportStatements'], true);
        assert.equal(Object.hasOwn(settings, language + '.suggest.importStatements'), false);
    }
    // "on" offers imports from every installed package; "auto" stopped after ten dependency entry points.
    assert.equal(settings['typescript.preferences.includePackageJsonAutoImports'], 'on');
    for (const language of ['javascript', 'typescript']) assert.equal(settings[language + '.suggest.paths'], true, 'the IDE completes relative paths, @/ aliases and package names');
    assert.equal(Object.hasOwn(settings['files.watcherExclude'], '**/node_modules/**'), false, 'files.watcherExclude must keep native TypeScript --canUseWatchEvents enabled');
    assert.equal(Object.keys(settings).some(key => key.startsWith('oxc.')), false, 'Oxc is retired');
    assert.equal(settings['typescript.tsserver.maxTsServerMemory'], 3072, 'The 4 GiB fixture keeps the IDE default ceiling that package auto-imports need');
    assert.equal(settings['editor.suggest.showInlineDetails'], true);
    assert.equal(settings['editor.inlineSuggest.enabled'], false);
    assert.equal(settings['editor.tabSize'], settings['prettier.tabWidth']);
    assert.equal(settings['prettier.tabWidth'], 2);
    assert.equal(settings['editor.insertSpaces'], true);
    assert.equal(settings['editor.detectIndentation'], false);
    for (const selector of ['[typescript]', '[javascript][typescript]']) {
        // Command 2 leaves these to the global profile values inside managed languages.
        for (const key of ['editor.tabSize', 'editor.tabCompletion', 'editor.suggest.showSnippets']) {
            assert.equal(Object.hasOwn(settings[selector], key), false, selector + ' ' + key);
        }
        assert.equal(settings[selector]['editor.defaultFormatter'], 'esbenp.prettier-vscode');
        assert.equal(settings[selector]['editor.renderValidationDecorations'], 'off');
        assert.deepEqual(settings[selector]['editor.rulers'], [120], 'Personal language settings survive migration');
    }
    assert.equal(settings['editor.suggest.matchOnWordStartOnly'], true);
    assert.equal(settings['editor.suggest.localityBonus'], true);
    assert.equal(settings['editor.suggest.shareSuggestSelections'], true);
    assert.equal(settings['editor.suggestSelection'], 'recentlyUsedByPrefix');
    for (const lang of ['javascript', 'javascriptreact', 'typescript', 'typescriptreact']) {
        assert.equal(settings['[' + lang + ']']['editor.snippetSuggestions'], 'inline');
        assert.equal(settings['[' + lang + ']']['editor.acceptSuggestionOnEnter'], 'on');
    }
    assert.equal(settings['[javascript][typescript]']['editor.snippetSuggestions'], 'inline');
    assert.equal(settings['[javascript][typescript]']['editor.acceptSuggestionOnEnter'], 'on');
    assert.equal(settings['[python]']['editor.tabSize'], 8);
    assert.equal(settings['problems.visibility'], true);
    assert.equal(Object.hasOwn(settings, 'editor.renderValidationDecorations'), false);
    assert.equal(settings['files.associations']['*.personal'], 'plaintext');
    assert.equal(settings['workbench.editorAssociations']['*.personalbook'], 'personal.notebook');
    assert.equal(settings['files.watcherExclude']['**/personal-cache/**'], true);
    assert.equal(settings['search.exclude']['**/personal-cache'], true);
    assert.equal(settings['emmet.includeLanguages']['vue-html'], 'html');
    assert.equal(settings['tailwindCSS.includeLanguages'].astro, 'html');
    assert.equal(settings['workbench.colorCustomizations']['editor.background'], '#101010');
    assert.equal(settings['terminal.integrated.profiles.windows'].PersonalShell.path, 'C:/personal/shell.exe');
    assert.deepEqual(settings['personal.connectionGroups'], [{ name: 'Personal databases', id: 'personal' }]);
    const plan = JSON.parse(fs.readFileSync(path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json')));
    assert.equal(plan.settings['[javascript][typescript]']['editor.defaultFormatter'], 'esbenp.prettier-vscode', 'The active profile receives the migration too');
    assert.equal(plan.settings['[javascript][typescript]']['editor.rulers'], undefined, 'Personal values are not copied into the managed plan');
    assert.equal(plan.settings['personal.connectionGroups'], undefined, 'Personal connection groups are not a managed default');
    assert.equal(settings['emmet.showExpandedAbbreviation'], 'always');
    assert.equal(settings['emmet.triggerExpansionOnTab'], true);
    assert.equal(settings['reactSnippets.settings.importReactOnTop'], false);
    assert.equal(Object.hasOwn(settings, 'htmlEndTagLabels.labelColor'), false, 'Retired HTML End Tag Labels setting must stay absent');
    assert.equal(Object.hasOwn(settings, 'htmlEndTagLabels.labelPrefix'), false);
    assert.equal(Object.hasOwn(settings['workbench.colorCustomizations'], 'htmlEndTagLabels.labelColor'), false);
    assert.deepEqual(settings['tailwindCSS.classFunctions'], ['clsx', 'cn', 'cva', 'twMerge']);
    assert.equal(settings['files.watcherExclude']['**/.next/**'], true);
    assert.equal(settings['search.exclude']['**/.next'], true);
    assert.match(settings['explorer.fileNesting.patterns']['next.config.*'], /next-env\.d\.ts/);
    for (const language of ['javascript', 'typescript']) assert.equal(settings[language + '.validate.enable'], true);
    assert.equal(settings['workbench.colorCustomizations']['editorError.foreground'], '#ef4444b3');
    assert.equal(settings['prettier.useEditorConfig'], true);
    assert.equal(settings['prettier.proseWrap'], 'preserve');
    assert.equal(settings['files.autoSave'], 'afterDelay');
    assert.equal(settings['files.autoSaveDelay'], 1000);
    assert.equal(settings['files.associations']['.env.*'], 'dotenv');
    const bindings = JSON.parse(fs.readFileSync(env.keybindingsJson));
    assert.ok(bindings.some(item => item.key === 'shift+alt+f' && item.command === 'editor.action.formatDocument'
        && item.when === 'editorTextFocus && !editorReadonly'));
    assert.equal(bindings.some(item => item.key === 'ctrl+shift+f'), false, 'Ctrl+Shift+F stays Find in Files');
    assert.ok(bindings.some(item => item.key === 'ctrl+space' && item.command === 'editor.action.triggerSuggest'));
    for (const [name, bytes] of Object.entries(projectConfigs)) assert.equal(fs.readFileSync(path.join(project, name), 'utf8'), bytes);
});

test('Updating replaces retired import and validation settings while preserving personal settings and backup bytes', t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-import-settings-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const customRoots = { userProfile: path.join(base, 'Existing User'), gitBashPath: process.execPath };
    const env = getEnvironmentPaths(customRoots);
    const options = { applyProfile: true, quietCompletion: true, customRoots, repoRoot, skipExtensions: true, skipAgentBrowser: true,
        skipPermissions: true, skipFont: true, log() {} };
    const initial = runInstaller(options);
    assert.equal(initial.success, true, initial.failures?.join('; '));
    const existing = JSON.parse(fs.readFileSync(env.settingsJson));
    for (const language of ['javascript', 'typescript']) {
        existing[language + '.suggest.importStatements'] = false;
        existing[language + '.suggest.includeCompletionsForImportStatements'] = false;
    }
    existing['personal.importPreference'] = 'retain';
    existing['editor.renderValidationDecorations'] = 'off';
    existing['problems.visibility'] = false;
    existing['[python]'] = { 'editor.tabSize': 8, 'editor.renderValidationDecorations': 'off' };
    existing['[javascript][typescript]'] = { 'editor.rulers': [88], 'editor.renderValidationDecorations': 'off' };
    existing['[typescript]']['editor.renderValidationDecorations'] = 'off';
    existing['[typescript]']['editor.rulers'] = [99];
    const before = JSON.stringify(existing, null, 2);
    fs.writeFileSync(env.settingsJson, before);

    const updated = runInstaller(options);
    assert.equal(updated.success, true, updated.failures?.join('; '));
    assert.ok(updated.backupInfo, 'The existing profile must be backed up before migration');
    assert.equal(fs.readFileSync(path.join(updated.backupInfo.backupDir, 'settings.json'), 'utf8'), before);
    const settings = JSON.parse(fs.readFileSync(env.settingsJson));
    const plan = JSON.parse(fs.readFileSync(path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json')));
    for (const language of ['javascript', 'typescript']) {
        const key = language + '.suggest.includeCompletionsForImportStatements';
        assert.equal(settings[key], true);
        assert.equal(plan.settings[key], true, 'The active-profile helper receives the supported key');
        assert.equal(settings[language + '.suggest.importStatements'], false);
        assert.equal(Object.hasOwn(plan.settings, language + '.suggest.importStatements'), false);
    }
    assert.equal(settings['personal.importPreference'], 'retain');
    assert.equal(settings['problems.visibility'], true);
    assert.equal(plan.settings['problems.visibility'], true);
    assert.equal(settings['editor.renderValidationDecorations'], 'off');
    assert.equal(Object.hasOwn(plan.settings, 'editor.renderValidationDecorations'), false);
    for (const [selector, value] of Object.entries(settings)) {
        if (/^(?:\[[^\[\]]+\])+$/.test(selector)) {
            assert.equal(value['editor.renderValidationDecorations'], existing[selector]?.['editor.renderValidationDecorations'], selector);
            assert.equal(Object.hasOwn(value, 'problems.visibility'), false, 'Window settings are not written into language overrides');
        }
    }
    assert.equal(settings['[python]']['editor.tabSize'], 8);
    assert.deepEqual(settings['[javascript][typescript]']['editor.rulers'], [88]);
    assert.deepEqual(settings['[typescript]']['editor.rulers'], [99]);
    const after = fs.readFileSync(env.settingsJson);
    const repeated = runInstaller(options);
    assert.equal(repeated.success, true, repeated.failures?.join('; '));
    assert.equal(repeated.backupInfo, null, 'Repeating the migrated profile creates no duplicate backup');
    assert.deepEqual(fs.readFileSync(env.settingsJson), after);
});

test('Every requested gallery tool participates in the latest-compatible installer, without Live Server or an extra import provider', () => {
    const calls = [];
    const result = installGalleryExtensions('fixture-cli', catalog, {
        listInstalled: () => [],
        install(_cli, id, options) { calls.push({ id: id.toLowerCase(), options }); return { success: true, version: '9.0.0' }; },
        log() {},
    });
    assert.deepEqual(result.failures, []);
    for (const id of ['vincaslt.highlight-matching-tag', 'prisma.prisma', 'redhat.vscode-yaml',
        'editorconfig.editorconfig', 'esbenp.prettier-vscode']) {
        const request = calls.find(item => item.id === id);
        assert.ok(request, id + ' reaches the installer');
        assert.equal(request.options.trackLatest, true);
        assert.equal(request.options.version, undefined);
    }
    assert.ok(!catalog.some(item => item.id.toLowerCase() === 'anteprimorac.html-end-tag-labels'), 'Retired gray closing-tag label extension must not be installed');
    assert.ok(!catalog.some(item => item.id.toLowerCase() === 'ritwickdey.liveserver'));
    assert.ok(!catalog.some(item => item.id.toLowerCase() === 'mikestead.dotenv'), 'Built-in dotenv handles .env files');
    assert.ok(catalog.filter(item => item.source === 'gallery').every(item => item.trackLatest && !item.version));
    assert.ok(!catalog.some(item => /auto.?import/i.test(item.name)), 'Built-in TypeScript owns symbol imports');
});

test('Staged stability helper replaces stale index entries so the editor fixture loads the current keybindings', t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-stage-stability-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const extensionsDir = path.join(base, 'extensions');
    fs.mkdirSync(extensionsDir, { recursive: true });
    const manifest = require('../extensions/workstation-stability/package.json');
    const id = manifest.publisher + '.' + manifest.name;
    const staleVersion = '0.0.0-fixture';
    const untouched = { identifier: { id: 'esbenp.prettier-vscode' }, version: '12.4.0', relativeLocation: 'esbenp.prettier-vscode-12.4.0' };
    fs.writeFileSync(path.join(extensionsDir, 'extensions.json'), JSON.stringify([untouched,
        { identifier: { id }, version: staleVersion, relativeLocation: id + '-' + staleVersion }]));
    const host = require('./editor-tooling-host.cjs');
    host.stageStabilityHelper(repoRoot, extensionsDir);
    const index = JSON.parse(fs.readFileSync(path.join(extensionsDir, 'extensions.json')));
    const staged = index.filter(item => item.identifier?.id === id);
    assert.equal(staged.length, 1, 'stale stability helper entry must be replaced, not duplicated');
    assert.equal(staged[0].version, manifest.version);
    assert.equal(staged[0].relativeLocation, id + '-' + manifest.version);
    assert.equal(staged[0].location.path, path.join(extensionsDir, id + '-' + manifest.version).replace(/\\/g, '/'));
    assert.ok(fs.readFileSync(path.join(extensionsDir, staged[0].relativeLocation, 'package.json')).includes('"version": "' + manifest.version + '"'));
    assert.deepEqual(index.filter(item => item.identifier?.id !== id), [untouched], 'unrelated entries must survive staging');
});

test('README command 1 resets settings and shortcuts completely to the profile and keeps the old bytes in the backup', t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-reset-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const userProfile = path.join(base, 'User With Spaces');
    const gitBashPath = path.join(base, 'Git/bin/bash.exe');
    fs.mkdirSync(path.dirname(gitBashPath), { recursive: true });
    fs.writeFileSync(gitBashPath, 'fixture');
    const customRoots = { userProfile, appData: path.join(userProfile, 'AppData/Roaming'), localAppData: path.join(userProfile, 'AppData/Local'), gitBashPath,
        totalMemoryBytes: 4 * 1024 ** 3 };
    const env = getEnvironmentPaths(customRoots);
    fs.mkdirSync(path.dirname(env.settingsJson), { recursive: true });
    const oldSettings = JSON.stringify({ 'personal.leftover': true, 'workbench.colorTheme': 'Personal Theme', 'editor.fontSize': 22,
        'files.autoSave': 'off', '[python]': { 'editor.tabSize': 8 } });
    const oldBindings = JSON.stringify([{ key: 'ctrl+alt+p', command: 'personal.command' }]);
    fs.writeFileSync(env.settingsJson, oldSettings);
    fs.writeFileSync(env.keybindingsJson, oldBindings);
    const result = runInstaller({ resetProfile: true, quietCompletion: true, customRoots, repoRoot, skipExtensions: true, skipAgentBrowser: true,
        skipPermissions: true, skipFont: true, log() {} });
    assert.equal(result.success, true, result.failures?.join('; '));
    const settings = JSON.parse(fs.readFileSync(env.settingsJson));
    const managed = require('../config/settings.json');
    for (const key of ['personal.leftover', '[python]']) assert.equal(Object.hasOwn(settings, key), false, key + ' is removed by the full reset');
    assert.equal(settings['workbench.colorTheme'], managed['workbench.colorTheme']);
    assert.equal(settings['editor.fontSize'], managed['editor.fontSize']);
    assert.equal(settings['files.autoSave'], 'afterDelay');
    const bindings = JSON.parse(fs.readFileSync(env.keybindingsJson));
    assert.equal(bindings.some(binding => binding.command === 'personal.command'), false, 'Personal shortcuts are removed');
    const backup = result.backupInfo.backupDir;
    const saved = fs.readdirSync(backup, { recursive: true }).map(String);
    assert.ok(saved.some(file => file.endsWith('settings.json')), 'The previous settings.json stays in the backup');
});

test('Typing closes brackets and quotes in every code language and a string attribute gets "" while others get {}', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  for (const key of ['editor.autoClosingBrackets', 'editor.autoClosingQuotes', 'editor.autoClosingOvertype', 'editor.autoClosingDelete']) {
    assert.equal(settings[key], 'always', key);
    // No built-in language default overrides these, so the global value applies in every language
    // and a project's own .vscode/settings.json can still choose differently.
    for (const language of ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'html', 'css', 'scss', 'json', 'jsonc']) {
      assert.equal(Object.hasOwn(settings['[' + language + ']'], key), false, language + ': ' + key);
    }
  }
  // "auto" lets TypeScript choose from the prop type: className="" and id="", onClick={} and style={}.
  for (const language of ['typescript', 'javascript']) assert.equal(settings[language + '.preferences.jsxAttributeCompletionStyle'], 'auto');
});

test('The profile uses two spaces, clean files, smart Enter, linked tag editing, Unicode safety and Vite file nesting', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  assert.equal(settings['editor.tabSize'], 2);
  assert.equal(settings['prettier.tabWidth'], 2);
  assert.equal(settings['editor.acceptSuggestionOnEnter'], 'smart');
  assert.equal(settings['editor.linkedEditing'], true, 'The IDE renames paired HTML and JSX tags itself');
  assert.equal(Object.keys(settings).some(key => key.startsWith('auto-rename-tag.')), false);
  assert.equal(catalog.some(item => item.id === 'formulahendry.auto-rename-tag'), false);
  assert.equal(catalog.some(item => item.id === 'anteprimorac.html-end-tag-labels'), false);
  assert.equal(Object.keys(settings).some(key => key.startsWith('htmlEndTagLabels.')), false);
  for (const id of ['vincaslt.highlight-matching-tag', 'Prisma.prisma', 'redhat.vscode-yaml']) assert.ok(catalog.some(item => item.id === id), id);
  for (const id of ['wix.vscode-import-cost', 'christian-kohler.npm-intellisense', 'christian-kohler.path-intellisense']) assert.ok(!catalog.some(item => item.id === id), id + ' is retired');
  assert.deepEqual(settings['tailwindCSS.classFunctions'], ['clsx', 'cn', 'cva', 'twMerge']);
  assert.equal(settings['highlight-matching-tag.enabled'], true);
  assert.equal(settings['editor.guides.indentation'], false, 'Indent guides stay off');
  for (const key of ['files.trimTrailingWhitespace', 'files.insertFinalNewline', 'files.trimFinalNewlines']) assert.equal(settings[key], true, key);
  assert.equal(settings['[markdown]']['files.trimTrailingWhitespace'], false, 'Markdown keeps its two-space line breaks');
  // Cyrillic look-alikes in identifiers (сount) and invisible characters are marked; the Russian
  // display language must not exempt Cyrillic, and comments and strings stay unpainted.
  assert.equal(settings['editor.unicodeHighlight.ambiguousCharacters'], true);
  assert.equal(settings['editor.unicodeHighlight.invisibleCharacters'], true);
  assert.equal(settings['editor.unicodeHighlight.nonBasicASCII'], false);
  assert.equal(settings['editor.unicodeHighlight.includeComments'], false);
  assert.equal(settings['editor.unicodeHighlight.includeStrings'], false);
  assert.deepEqual(settings['editor.unicodeHighlight.allowedLocales'], { _os: false, _vscode: false });
  assert.equal(settings['[markdown]']['editor.unicodeHighlight.ambiguousCharacters'], false, 'Russian prose in Markdown stays plain');
  assert.equal(settings['explorer.fileNesting.enabled'], true);
  assert.equal(settings['explorer.fileNesting.expand'], false);
  const nesting = settings['explorer.fileNesting.patterns'];
  assert.match(nesting['package.json'], /package-lock\.json/);
  assert.equal(nesting['tsconfig.json'], 'tsconfig.*.json');
  assert.equal(nesting['.env'], '.env.*');
  assert.equal(JSON.stringify(nesting).includes('index'), false, 'index.html stays visible');
  const colors = settings['workbench.colorCustomizations'];
  const alpha = value => parseInt(value.slice(7), 16) / 255;
  for (const [severity, minimum, maximum] of [['error', 0.65, 0.75], ['warning', 0.5, 0.6], ['info', 0.4, 0.5], ['hint', 0.3, 0.4]]) {
    for (const key of ['errorLens.' + severity + 'Foreground', 'errorLens.' + severity + 'ForegroundLight',
      ...(severity === 'hint' ? [] : ['editor' + severity[0].toUpperCase() + severity.slice(1) + '.foreground'])]) {
      assert.ok(alpha(colors[key]) >= minimum && alpha(colors[key]) <= maximum, key + ' ' + colors[key]);
    }
    for (const suffix of ['Background', 'BackgroundLight', 'MessageBackground', 'RangeBackground']) assert.equal(colors['errorLens.' + severity + suffix], '#00000000');
  }
  assert.equal(Object.hasOwn(colors, 'htmlEndTagLabels.labelColor'), false, 'Retired HTML End Tag Labels color is removed from workbench.colorCustomizations');
  assert.match(nesting['next.config.*'], /next-env\.d\.ts/);
  assert.match(nesting['vite.config.*'], /vitest\.config\.\*/);
});

test('Line height follows the font size, so a large Aster font size never overlaps lines', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  const lineHeight = settings['editor.lineHeight'];
  // The IDE reads a value below 8 as a multiple of editor.fontSize and rounds the result.
  assert.ok(lineHeight > 1 && lineHeight < 8, 'editor.lineHeight is a multiplier, not pixels: ' + lineHeight);
  assert.equal(Math.round(settings['editor.fontSize'] * lineHeight), 25, 'the profile font size keeps its 25 px lines');
  // Aster Atelier offers font sizes 8 to 40; every one keeps the same airy spacing.
  for (const size of [8, 15, 24, 40]) assert.ok(Math.round(size * lineHeight) >= size * 1.6, size + ' px font');
  const preview = fs.readFileSync(path.join(repoRoot, 'extensions/aster-appearance/panel.css'), 'utf8');
  assert.match(preview, new RegExp('pre\\.code \\{[^}]*line-height:' + lineHeight + ';'), 'the Aster preview uses the same line height');
});

test('Vitest remains in the catalog while staying silent on non-Vitest projects and YAML telemetry stays off', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/settings.json'), 'utf8'));
  const vitestEntry = catalog.find(item => item.id === 'vitest.explorer');
  assert.ok(vitestEntry && vitestEntry.trackLatest === true, 'vitest.explorer remains in the catalog');
  assert.equal(settings['vitest.disableWorkspaceWarning'], true);
  assert.equal(settings['vitest.logLevel'], 'info');
  assert.equal(settings['vitest.configSearchPatternInclude'], '**/.vitest.vscode-explicit.config.{ts,js,mjs,cjs,cts,mts}');
  assert.equal(settings['redhat.telemetry.enabled'], false);
  assert.equal(settings['security.workspace.trust.enabled'], false);
  assert.equal(settings['security.workspace.trust.startupPrompt'], 'never');
  assert.equal(settings['security.workspace.trust.banner'], 'never');
  assert.equal(settings['security.workspace.trust.emptyWindow'], true);
});
