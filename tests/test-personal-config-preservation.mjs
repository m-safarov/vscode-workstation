import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
const require = createRequire(import.meta.url);
const { mergeConfiguration, mergeUserConfiguration } = require('../lib/config-merge');
const { mergeSettings } = require('../lib/profile-settings');
const { mergeManagedValue } = require('../extensions/workstation-stability/profile.cjs');

test('Ordinary user configuration never supplies permission grants; explicit opt-in extends the allow list and retains personal policies', () => {
  const managed = { permissions: { allow: ['command(*)', 'write_file(*)'] }, userSettings: { useAiCredits: true } };
  assert.deepEqual(mergeUserConfiguration({}, managed), { userSettings: { useAiCredits: true } });
  assert.deepEqual(mergeUserConfiguration({}, managed, { allowPermissions: true }), managed);
  const personal = { permissions: { allow: ['command(git *)'], deny: ['write_file(*)'], custom: false }, userSettings: { useAiCredits: false } };
  const snapshot = structuredClone(personal);
  assert.deepEqual(mergeUserConfiguration(personal, managed), personal);
  const optedIn = mergeUserConfiguration(personal, managed, { allowPermissions: true });
  assert.deepEqual(optedIn, { ...personal, permissions: { ...personal.permissions, allow: ['command(git *)', 'command(*)', 'write_file(*)'] } });
  assert.deepEqual(mergeUserConfiguration(optedIn, managed, { allowPermissions: true }), optedIn, 'a repeated update adds nothing');
  assert.deepEqual(personal, snapshot);
});

test('Retiring a known exact hook preserves modified hooks, mixed foreign hooks and group metadata', () => {
  const { retireOwnedHooks } = require('../lib/config-merge');
  const old = { type: 'command', command: 'known owned command', timeout: 10 };
  const retired = { hooks: { AfterTool: [{ matcher: 'Read', hooks: [old] }] } };
  const changed = { ...old, timeout: 99 };
  const foreign = { type: 'command', command: 'foreign command' };
  const current = { hooks: { AfterTool: [{ matcher: 'Read', hooks: [old] },
    { matcher: 'Read', label: 'personal', hooks: [old, foreign] }, { matcher: 'Read', hooks: [changed] }] } };
  const next = retireOwnedHooks(current, retired, {});
  assert.deepEqual(next.hooks.AfterTool, [{ matcher: 'Read', label: 'personal', hooks: [foreign] }, { matcher: 'Read', hooks: [changed] }]);
  assert.deepEqual(retireOwnedHooks(next, retired, {}), next);
  assert.deepEqual(retireOwnedHooks(current, retired, retired), current);
});

test('Configuration updates preserve nested personal values, permissions and foreign hook groups and are idempotent', () => {
  const managedHook = { type: 'command', command: 'managed command', timeout: 10 };
  const personalHook = { type: 'command', command: 'personal command', timeout: 55 };
  const before = { userSettings: { personal: true, useAiCredits: false }, otherPlugin: { nested: ['keep'] },
    permissions: { allow: ['personal permission'], deny: ['personal denial'] },
    hooks: { BeforeTool: [{ matcher: 'Read', label: 'keep metadata', hooks: [{ ...managedHook, timeout: 1 }, personalHook] }],
      PersonalEvent: [{ hooks: [personalHook] }] } };
  const snapshot = structuredClone(before);
  const managed = { userSettings: { useAiCredits: true }, permissions: { allow: ['managed permission', 'managed permission'] },
    hooks: { BeforeTool: [{ matcher: 'Read', hooks: [managedHook] }] } };
  const next = mergeConfiguration(before, managed);
  assert.deepEqual(before, snapshot);
  assert.deepEqual(next.otherPlugin, before.otherPlugin);
  assert.deepEqual(next.userSettings, { personal: true, useAiCredits: true });
  assert.deepEqual(next.permissions, { allow: ['personal permission', 'managed permission'], deny: ['personal denial'] });
  assert.deepEqual(next.hooks.BeforeTool, [{ matcher: 'Read', label: 'keep metadata', hooks: [managedHook, personalHook] }]);
  assert.deepEqual(next.hooks.PersonalEvent, before.hooks.PersonalEvent);
  assert.deepEqual(mergeConfiguration(next, managed), next);
  assert.deepEqual(mergeConfiguration({}, managed), { ...managed, permissions: { allow: ['managed permission'] } });
});

test('Managed object type collisions refuse before discarding personal scalar or array values',()=>{
  for(const value of [null,false,42,'personal value',['personal value']]){
    const current={userSettings:value,personal:{keep:true}},snapshot=structuredClone(current);
    assert.throws(()=>mergeConfiguration(current,{userSettings:{useAiCredits:true}}),/Invalid managed object at userSettings.*preserved/);
    assert.deepEqual(current,snapshot);
  }
  assert.throws(()=>mergeConfiguration([],{userSettings:{useAiCredits:true}}),/Invalid managed object at <root>/);
});

test('Corrupt extension inventory is rejected in installer preflight before settings or backup changes',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'workstation-index-preflight-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const customRoots={userProfile:path.join(root,'User'),gitBashPath:process.execPath},env=require('../lib/paths').getEnvironmentPaths(customRoots);
  const options={customRoots,skipExtensions:true,skipAgentBrowser:true,skipFont:true,skipPermissions:true,log(){}};
  assert.equal(require('../lib/installer').runInstaller(options).success,true);
  fs.mkdirSync(env.extensionsDir,{recursive:true});fs.writeFileSync(path.join(env.extensionsDir,'extensions.json'),'null');
  const snapshot=()=>{
    const values={};const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else values[path.relative(root,file)]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}};
    walk(root);return values;
  };
  const before=snapshot();
  assert.throws(()=>require('../lib/installer').runInstaller({...options,skipExtensions:false}),/Invalid Aster Atelier extension index/);
  assert.deepEqual(snapshot(),before,'Failed preflight changes neither active settings, ownership nor backup files');
});

for(const kind of ['settings','keybindings','argv','mcp'])test('Planning race preserves concurrent personal edits in '+kind,t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'workstation-plan-race-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const customRoots={userProfile:path.join(root,'User'),gitBashPath:process.execPath},env=require('../lib/paths').getEnvironmentPaths(customRoots);
  const options={customRoots,skipExtensions:true,skipAgentBrowser:true,skipFont:true,skipPermissions:true,log(){}};
  assert.equal(require('../lib/installer').runInstaller(options).success,true);
  const targets={settings:env.settingsJson,keybindings:env.keybindingsJson,argv:env.argvJson,mcp:env.mcpJson};
  const target=targets[kind];
  const before=new Map(Object.values(targets).map(file=>[file,fs.readFileSync(file)])),backups=fs.readdirSync(env.backupsDir);
  const originalRead=fs.readFileSync;let reads=0,injected=false;
  t.mock.method(fs,'readFileSync',function(file,...args){
    const bytes=originalRead.call(fs,file,...args);
    if(file===target&&++reads===2){
      const value=JSON.parse(bytes.toString());
      if(kind==='keybindings')value.push({key:'ctrl+alt+shift+9',command:'personal.concurrentEdit'});else value['personal.concurrentEdit']='preserve exactly';
      fs.writeFileSync(file,JSON.stringify(value));injected=true;
    }
    return bytes;
  });
  let failure;
  try{require('../lib/installer').runInstaller(options);}catch(error){failure=error;}
  assert.equal(injected,true);
  const after=JSON.parse(originalRead(target,'utf8'));
  if(kind==='keybindings')assert.equal(after.some(binding=>binding.command==='personal.concurrentEdit'),true);else assert.equal(after['personal.concurrentEdit'],'preserve exactly');
  assert.match(failure?.message||'',/Profile file changed during installation/);
  assert.deepEqual(fs.readdirSync(env.backupsDir),backups,'Planning conflict stops before backup creation');
  for(const [file,bytes] of before)if(file!==target)assert.deepEqual(originalRead(file),bytes,'Unrelated active files are untouched');
  t.mock.restoreAll();assert.equal(require('../lib/installer').runInstaller(options).success,true,'A fresh retry can merge the new personal setting safely');
  const retried=JSON.parse(fs.readFileSync(target,'utf8'));
  if(kind==='keybindings')assert.equal(retried.some(binding=>binding.command==='personal.concurrentEdit'),true);else assert.equal(retried['personal.concurrentEdit'],'preserve exactly');
});

test('Rules-only update preserves edits made while its backup is being created',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'workstation-rules-race-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env=require('../lib/paths').getEnvironmentPaths({userProfile:path.join(root,'User')});
  const files=[path.join(env.workstationDir,'WORKSTATION.md'),...['workstation-unified-design','workstation-unified-full-stack'].map(name=>path.join(env.workstationRulesDir,name+'.md')),
    ...['design.md','full-stack.md'].map(name=>path.join(env.workstationConfigDir,'workstation-unified/guides',name))];
  for(const file of files){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'original '+path.basename(file));}
  const before=files.map(file=>fs.readFileSync(file)),copy=fs.copyFileSync;let injected=false;
  t.mock.method(fs,'copyFileSync',function(source,...args){const result=copy.call(fs,source,...args);if(source===files[0]){fs.writeFileSync(source,'concurrent personal instructions');injected=true;}return result;});
  let failure;try{require('../lib/installer').runInstaller({rulesOnly:true,home:env.userProfile,log(){}});}catch(error){failure=error;}
  assert.equal(injected,true);assert.equal(fs.readFileSync(files[0],'utf8'),'concurrent personal instructions');
  assert.match(failure?.message||'',/Profile file changed during installation/);
  for(let index=1;index<files.length;index++)assert.deepEqual(fs.readFileSync(files[index]),before[index]);
});

test('Personal theme token rules survive installer and editor application with personal rules retaining last priority', () => {
  const ownRule = { scope: 'comment', settings: { fontStyle: 'italic' } };
  const userRule = { scope: 'comment', settings: { foreground: '#123456' } };
  const previous = { '[Light+]': { textMateRules: [userRule] }, textMateRules: [userRule],
    '[One Dark Pro]': { textMateRules: [userRule], personalSetting: true } };
  const desired = { '[One Dark Pro]': { comments: '#7F848E', textMateRules: [ownRule] } };
  const merged = mergeSettings({ 'workbench.colorTheme': 'Light+', 'editor.tokenColorCustomizations': previous },
    { 'workbench.colorTheme': 'One Dark Pro', 'editor.tokenColorCustomizations': desired });
  assert.equal(merged['workbench.colorTheme'], 'Light+');
  const tokens = merged['editor.tokenColorCustomizations'];
  assert.deepEqual(tokens['[Light+]'], previous['[Light+]']);
  assert.deepEqual(tokens.textMateRules, [userRule]);
  assert.deepEqual(tokens['[One Dark Pro]'].textMateRules, [ownRule, userRule]);
  assert.equal(tokens['[One Dark Pro]'].personalSetting, true);
  assert.deepEqual(mergeManagedValue('editor.tokenColorCustomizations', tokens, desired), tokens);
});

test('personal editor visual preferences survive setup without replacing false values and nested palettes', () => {
  const { mergeSettings } = require('../lib/profile-settings');
  const current = {
    'editor.guides.indentation': false,
    'editor.guides.bracketPairs': true,
    'editor.fontFamily': 'Personal Mono',
    'workbench.settings.applyToAllProfiles': ['personal.key'],
    'workbench.colorCustomizations': { 'editor.background': '#123456', '[My Theme]': { 'editor.foreground': '#abcdef' } },
    'editor.semanticTokenColorCustomizations': { rules: { 'variable.readonly': { bold: true } } },
    'errorLens.enabled': false,
    'prettier.requireConfig': true,
    'git.autofetch': false,
    '[typescriptreact]': { 'editor.fontSize': 21, 'editor.guides.indentation': false }
  };
  const desired = Object.fromEntries(Object.keys(current).map(key => [key, {}]));
  const merged = mergeSettings(current, desired);
  for (const [key,value] of Object.entries(current)) {
    if (key === 'editor.tokenColorCustomizations') continue;
    assert.deepEqual(merged[key], value, key);
  }
  assert.equal(mergeSettings({'editor.tabSize': 6}, {'editor.tabSize': 2})['editor.tabSize'], 2,
    'Non-appearance managed settings still migrate');
  const restored = mergeSettings({ 'editor.guides.bracketPairs': false, 'editor.fontLigatures': false },
    { 'editor.guides.bracketPairs': 'active', 'editor.fontLigatures': true });
  assert.deepEqual(restored, { 'editor.guides.bracketPairs': 'active', 'editor.fontLigatures': true },
    'Values earlier setups wrote move to the active scope line and ligatures');
});

test('Upgrade delivers new managed appearance keys while personal values stay verbatim', () => {
  const current = {
    'htmlEndTagLabels.labelPrefix': '/',
    'htmlEndTagLabels.labelColor': '#8b949e99',
    'workbench.colorCustomizations': {
      'errorLens.errorForeground': '#ff000080',
      'errorLens.errorBackground': '#00000000',
      // Near-invisible colors an earlier setup wrote, not personal choices.
      'editorWarning.foreground': '#fbbf2426',
      'errorLens.hintForegroundLight': '#94a3b833',
      'errorLens.warningForeground': '#fbbf248c',
      'errorLens.warningForegroundLight': '#d977068c',
      'htmlEndTagLabels.labelColor': '#8b949e99',
    },
    'workbench.settings.applyToAllProfiles': ['personal.setting', 'window.zoomLevel'],
    'editor.fontFamily': 'Personal Mono',
  };
  const managed = require('../config/settings.json');
  const merged = mergeSettings(current, managed);
  const customizations = merged['workbench.colorCustomizations'];
  assert.equal(customizations['errorLens.errorForeground'], '#ff000080', 'personal errorLens value preserved');
  for (const key of ['editorWarning.foreground', 'errorLens.hintForegroundLight', 'errorLens.warningForeground', 'errorLens.warningForegroundLight']) {
    assert.equal(customizations[key], managed['workbench.colorCustomizations'][key], key + ' moves to the visible profile color');
  }
  assert.equal(Object.hasOwn(merged, 'htmlEndTagLabels.labelPrefix'), false, 'retired HTML End Tag Labels prefix leaves on upgrade');
  assert.equal(Object.hasOwn(merged, 'htmlEndTagLabels.labelColor'), false, 'retired HTML End Tag Labels color leaves on upgrade');
  assert.equal(Object.hasOwn(customizations, 'htmlEndTagLabels.labelColor'), false, 'retired HTML End Tag Labels color customization leaves on upgrade');
  const legacyZero = mergeSettings({ 'workbench.colorCustomizations': { 'htmlEndTagLabels.labelColor': '#00000000' } }, managed);
  assert.equal(Object.hasOwn(legacyZero['workbench.colorCustomizations'], 'htmlEndTagLabels.labelColor'), false, 'older hidden #00000000 end-tag color also leaves on upgrade');
  assert.equal(customizations['errorLens.errorBackgroundLight'], '#00000000', 'new managed transparent keys reach the upgrade');
  assert.equal(customizations['errorLens.warningRangeBackground'], '#00000000', 'new managed range keys reach the upgrade');
  const shared = merged['workbench.settings.applyToAllProfiles'];
  assert.ok(shared.includes('personal.setting'), 'user-added sharing entries survive');
  assert.ok(shared.includes('terminal.integrated.fontFamily'), 'managed sharing additions reach the upgrade');
  assert.ok(shared.includes('scm.inputFontFamily'), 'scm sharing additions reach the upgrade');
  assert.equal(merged['editor.fontFamily'], 'Personal Mono', 'personal font stays');
});

test('Apply-profile keeps a studio font on every surface instead of splitting editor and terminal', () => {
  const { FONT_FAMILY_KEYS } = require('../extensions/aster-appearance/appearance.cjs');
  const current = Object.fromEntries(FONT_FAMILY_KEYS.map(key => [key, "'Fira Code', monospace"]));
  current['terminal.integrated.fontWeight'] = 500;
  const managed = require('../config/settings.json');
  const merged = mergeSettings(current, managed, { userLanguageOverrides: false });
  for (const key of FONT_FAMILY_KEYS) assert.equal(merged[key], "'Fira Code', monospace", key + ' keeps the personal font');
  assert.equal(merged['terminal.integrated.fontWeight'], 500);
});

test('Settings of removed extensions are deleted instead of being carried forward', () => {
  const { isRetiredSetting } = require('../lib/profile-settings');
  const current = { 'turboConsoleLog.quote': "'", 'turboConsoleLog.includeLineNum': true, 'tsMancho.quiet': true, 'editor.fontSize': 17 };
  const merged = mergeSettings(current, require('../config/settings.json'));
  assert.equal(Object.keys(merged).some(isRetiredSetting), false);
  assert.equal(isRetiredSetting('tsMancho.quiet'), false, 'old Calm TypeScript keys keep their own migration');
  assert.equal(merged['editor.fontSize'], 17, 'personal settings stay');
  assert.equal(isRetiredSetting('editor.turboConsoleLog'), false, 'only the exact prefix is retired');
  const autoRename = mergeSettings({ 'auto-rename-tag.activationOnLanguage': ['html'] }, require('../config/settings.json'));
  assert.equal(Object.hasOwn(autoRename, 'auto-rename-tag.activationOnLanguage'), false, 'Auto Rename Tag settings leave with the extension');
});

test('Language blocks drop the values earlier setups repeated there while personal language values stay', () => {
  const managed = require('../config/settings.json');
  const oldBlock = { 'editor.defaultFormatter': 'esbenp.prettier-vscode', 'editor.inlineSuggest.enabled': false, 'editor.tabSize': 3,
    'editor.insertSpaces': true, 'editor.detectIndentation': false, 'editor.tabCompletion': 'on', 'editor.snippetSuggestions': 'top',
    'editor.suggest.showSnippets': true, 'editor.suggestOnTriggerCharacters': true,
    'editor.quickSuggestions': { other: true, comments: false, strings: true }, 'editor.autoClosingBrackets': 'always',
    'editor.autoClosingQuotes': 'always', 'editor.autoClosingOvertype': 'always', 'editor.autoClosingDelete': 'always' };
  const current = { 'editor.tabSize': 3, 'prettier.tabWidth': 3, '[typescript]': { ...oldBlock, 'editor.rulers': [100] },
    '[markdown]': { 'editor.quickSuggestions': oldBlock['editor.quickSuggestions'], 'editor.tabSize': 3 },
    '[javascript]': { 'editor.tabSize': 4, 'editor.tabCompletion': 'off' }, '[python]': { 'editor.tabSize': 3 } };
  const ordinary = mergeSettings(current, managed);
  assert.deepEqual(ordinary['[typescript]'], { ...managed['[typescript]'], 'editor.inlineSuggest.enabled': false, 'editor.rulers': [100] });
  assert.deepEqual(ordinary['[markdown]'], managed['[markdown]'], 'a value the block still manages stays, the repeated one leaves');
  assert.deepEqual(ordinary['[javascript]'], { ...managed['[javascript]'], 'editor.tabSize': 4, 'editor.tabCompletion': 'off' },
    'an ordinary update keeps personal language values');
  assert.deepEqual(ordinary['[python]'], { 'editor.tabSize': 3 }, 'unmanaged languages are not touched');
  const profile = mergeSettings(current, managed, { userLanguageOverrides: false });
  assert.deepEqual(profile['[javascript]'], managed['[javascript]'], 'command 2 lets the global profile values apply in managed languages');
  assert.deepEqual(profile['[python]'], { 'editor.tabSize': 3 });
  const quiet = mergeSettings(current, { ...managed, '[python]': { 'editor.inlineSuggest.enabled': false } }, { userLanguageOverrides: false });
  assert.deepEqual(quiet['[python]'], { 'editor.tabSize': 3, 'editor.inlineSuggest.enabled': false }, 'other languages keep their own indentation');
  for (const key of ['editor.tabSize', 'prettier.tabWidth']) assert.equal(managed[key], 2, key);
  for (const block of Object.keys(managed).filter(key => key.startsWith('['))) {
    assert.ok(Object.keys(managed[block]).every(setting => !Object.hasOwn(oldBlock, setting) || setting === 'editor.defaultFormatter'
      || (block === '[markdown]' && setting === 'editor.quickSuggestions')
      || (/^\[(?:java|type)script(?:react)?\]$/.test(block) && setting === 'editor.snippetSuggestions'
        && managed[block][setting] === 'inline')), block + ' keeps only language-specific values');
  }
  const migratedFromLegacyBottom = mergeSettings({
    'editor.suggest.matchOnWordStartOnly': false,
    'editor.suggestSelection': 'first',
    '[javascript]': { 'editor.snippetSuggestions': 'bottom', 'editor.tabSize': 4 },
  }, managed);
  assert.equal(migratedFromLegacyBottom['editor.suggest.matchOnWordStartOnly'], true, 'ordinary update migrates legacy matchOnWordStartOnly=false to true');
  assert.equal(migratedFromLegacyBottom['editor.suggestSelection'], 'recentlyUsedByPrefix', 'ordinary update migrates legacy suggestSelection=first to recentlyUsedByPrefix');
  assert.equal(migratedFromLegacyBottom['[javascript]']['editor.snippetSuggestions'], 'inline', 'ordinary update migrates legacy JS bottom snippetSuggestions to inline');
  assert.equal(migratedFromLegacyBottom['[javascript]']['editor.tabSize'], 4, 'ordinary update still preserves unrelated personal language tabSize');

  const deliberateOverride = mergeSettings({
    'editor.suggest.matchOnWordStartOnly': true,
    '[javascript]': { 'editor.snippetSuggestions': 'none' },
  }, managed);
  assert.equal(deliberateOverride['[javascript]']['editor.snippetSuggestions'], 'none', 'ordinary update preserves deliberate user override editor.snippetSuggestions=none');
});

test('Retired setup shortcuts leave both merge directions while personal shortcuts stay', () => {
  const { mergeKeybindings } = require('../lib/profile-settings');
  const managed = require('../config/keybindings.json');
  const retired = { key: 'ctrl+shift+f', command: 'editor.action.formatDocument', when: 'editorTextFocus && !editorReadonly' };
  const personal = { key: 'ctrl+shift+f', command: 'personal.search' };
  assert.equal(managed.some(binding => binding.key === 'ctrl+shift+f'), false, 'Ctrl+Shift+F is Find in Files again');
  for (const binding of ['shift+alt+f', 'ctrl+alt+f']) assert.ok(managed.some(item => item.key === binding && item.command === 'editor.action.formatDocument'));
  const current = [retired, personal];
  for (const merged of [mergeKeybindings(current, managed), mergeKeybindings(managed, current)]) {
    assert.equal(merged.some(binding => JSON.stringify(binding) === JSON.stringify(retired)), false);
    assert.ok(merged.some(binding => binding.command === 'personal.search'));
    assert.equal(merged.filter(binding => binding.command === 'editor.action.formatDocument').length, 2);
  }
});

test('Legacy chat.tools.terminal.autoApprove wildcard stays stripped while personal approvals and denials survive', t => {
  const managed = require('../config/settings.json');
  const onlyWildcard = mergeSettings({ 'chat.tools.terminal.autoApprove': { '/.*/': true } }, managed);
  assert.equal(Object.hasOwn(onlyWildcard, 'chat.tools.terminal.autoApprove'), false, 'wildcard-only autoApprove is deleted');

  const mixed = mergeSettings({
    'chat.tools.terminal.autoApprove': { '/.*/': true, 'npm test': true, 'rm -rf': false },
  }, managed);
  assert.deepEqual(mixed['chat.tools.terminal.autoApprove'], { 'npm test': true, 'rm -rf': false },
    'wildcard is stripped while explicit personal allow/deny rules survive');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-autoapprove-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const customRoots = { userProfile: path.join(root, 'User'), gitBashPath: process.execPath };
  const env = require('../lib/paths').getEnvironmentPaths(customRoots);
  fs.mkdirSync(path.dirname(env.settingsJson), { recursive: true });
  fs.writeFileSync(env.settingsJson, JSON.stringify({
    'chat.tools.terminal.autoApprove': { '/.*/': true },
    'workbench.settings.applyToAllProfiles': ['personal.shared.key'],
    'errorLens.enabledDiagnosticLevels': ['error', 'warning', 'info', 'hint'],
  }, null, 2));
  const result = require('../lib/installer').runInstaller({
    customRoots, applyProfile: true, quietCompletion: true,
    skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {},
  });
  assert.equal(result.success, true);
  const writtenSettings = JSON.parse(fs.readFileSync(env.settingsJson, 'utf8'));
  const editorProfileFile = path.join(env.workstationConfigDir, 'workstation-setup', 'editor-profile.json');
  const writtenProfile = JSON.parse(fs.readFileSync(editorProfileFile, 'utf8'));
  assert.equal(Object.hasOwn(writtenSettings, 'chat.tools.terminal.autoApprove'), false,
    'installer must never resurrect retired wildcard chat.tools.terminal.autoApprove');
  assert.equal(Object.hasOwn(writtenProfile.settings, 'chat.tools.terminal.autoApprove'), false);
  assert.ok(writtenSettings['workbench.settings.applyToAllProfiles'].includes('personal.shared.key'));
  assert.ok(writtenProfile.settings['workbench.settings.applyToAllProfiles'].includes('personal.shared.key'),
    'editor-profile.json preserves merged array-valued personal applyToAllProfiles entries');
  assert.deepEqual(writtenProfile.settings['errorLens.enabledDiagnosticLevels'], ['error', 'warning', 'info', 'hint'],
    'editor-profile.json preserves user errorLens.enabledDiagnosticLevels array');
});

test('Sticky onboardTheme clears on Mode 2 updates after studio shown, theme customization, or version upgrade while staying idempotent before first launch', t => {
  const { runInstaller } = require('../lib/installer');
  const { getEnvironmentPaths } = require('../lib/paths');

  function freshProfile(tag) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `workstation-onboard-${tag}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const customRoots = { userProfile: path.join(root, 'User'), gitBashPath: process.execPath };
    const env = getEnvironmentPaths(customRoots);
    const editorProfileFile = path.join(env.workstationConfigDir, 'workstation-setup', 'editor-profile.json');
    const opts = { customRoots, applyProfile: true, quietCompletion: true, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
    assert.equal(runInstaller(opts).success, true);
    assert.equal(JSON.parse(fs.readFileSync(editorProfileFile, 'utf8')).onboardTheme, true, 'fresh install sets onboardTheme=true');
    return { env, editorProfileFile, opts };
  }

  // Case 1: Idempotent repeat before studio was shown keeps onboardTheme=true
  const pending = freshProfile('pending');
  assert.equal(runInstaller(pending.opts).success, true);
  assert.equal(JSON.parse(fs.readFileSync(pending.editorProfileFile, 'utf8')).onboardTheme, true);

  // Case 2: starter-studio-shown marker clears onboardTheme
  const shown = freshProfile('shown');
  const marker = path.join(shown.env.userSettingsDir, 'globalStorage', 'workstation.aster-appearance', 'starter-studio-shown');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'shown');
  assert.equal(runInstaller(shown.opts).success, true);
  assert.equal(JSON.parse(fs.readFileSync(shown.editorProfileFile, 'utf8')).onboardTheme, false);

  // Case 3: Customized workbench.colorTheme clears onboardTheme
  const themed = freshProfile('themed');
  const themedSettings = JSON.parse(fs.readFileSync(themed.env.settingsJson, 'utf8'));
  themedSettings['workbench.colorTheme'] = 'Aster Latte Mist';
  fs.writeFileSync(themed.env.settingsJson, JSON.stringify(themedSettings, null, 2));
  assert.equal(runInstaller(themed.opts).success, true);
  assert.equal(JSON.parse(fs.readFileSync(themed.editorProfileFile, 'utf8')).onboardTheme, false);

  // Case 4: setupVersion upgrade clears sticky onboardTheme
  const upgraded = freshProfile('upgraded');
  const oldProfile = JSON.parse(fs.readFileSync(upgraded.editorProfileFile, 'utf8'));
  oldProfile.setupVersion = '4.0.4';
  fs.writeFileSync(upgraded.editorProfileFile, JSON.stringify(oldProfile, null, 2));
  assert.equal(runInstaller(upgraded.opts).success, true);
  assert.equal(JSON.parse(fs.readFileSync(upgraded.editorProfileFile, 'utf8')).onboardTheme, false);
});
