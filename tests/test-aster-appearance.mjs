import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),root=path.resolve(import.meta.dirname,'..'),source=path.join(root,'extensions/aster-appearance');
const {styleSettings,updateGlobal,validate,STYLE_RULE,FONT_FAMILY_KEYS}=require('../extensions/aster-appearance/appearance.cjs');
const {mergeSettings}=require('../lib/profile-settings');
const pkg=require('../extensions/aster-appearance/package.json'),fonts=require('../extensions/aster-appearance/fonts.json');
const themes=require('../extensions/aster-appearance/themes.cjs'),palettes=require('../extensions/aster-appearance/palettes.cjs'),registry=require('../scripts/aster-color-registry.json');
const {contrast}=require('../extensions/aster-appearance/color.cjs');

test('Capture publication refuses non-hosted invocation and incomplete or non-native evidence', t => {
  const { verify, publish } = require('./publish-aster-capture.cjs');
  assert.throws(() => publish({}), /Explicit hosted capture publication/);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-capture-validator-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const synthetic = { host: { name: 'Visual Studio Code', platform: 'win32' }, installed: { id: 'workstation.aster-appearance', version: 'fixture-only' },
    themes: Array.from({ length: palettes.length }, (_, index) => ({ name: String(index), actual: '#000000', expected: '#000000', appliedThroughAster: true })),
    panel: { fonts: 10, fontPreviews: Array.from({ length: 10 }, () => ({ actualEditorFonts: [{ glyphCount: 1 }] })), selectorChangesActualSettings: true,
      captureStates: [{ kind: 'light', theme: 'GitHub Light', previewVisible: true }, { kind: 'dark', theme: 'One Dark Pro', previewVisible: true }] },
    applicationScoped: true, reopenedWithPriorSettings: true, extensionDetails: { nameDescriptionIconVerified: true } };
  const phases = ['fresh', 'restart-new-project', 'named-profile'];
  for (const phase of phases) fs.writeFileSync(path.join(fixture, 'result-' + phase + '.json'), JSON.stringify(synthetic));
  const pngHeaderFixture = Buffer.alloc(31000);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(pngHeaderFixture); pngHeaderFixture.write('IHDR', 12);
  pngHeaderFixture.writeUInt32BE(1440, 16); pngHeaderFixture.writeUInt32BE(1000, 20);
  for (const name of ['light', 'dark']) fs.writeFileSync(path.join(fixture, 'aster-' + name + '.png'), pngHeaderFixture);
  assert.equal(verify(fixture).phases.length, 3, 'Synthetic validation fixture is not live capture evidence');
  for (const change of [value => value.host.name = 'Code Fixture', value => value.panel.fontPreviews[0].actualEditorFonts = [],
    value => value.reopenedWithPriorSettings = false, value => value.themes[0].actual = '#ffffff',
    value => value.themes[0].name = value.themes[1].name]) {
    const invalid = structuredClone(synthetic); change(invalid);
    fs.writeFileSync(path.join(fixture, 'result-restart-new-project.json'), JSON.stringify(invalid));
    assert.throws(() => verify(fixture), /Incomplete actual native capture evidence/);
  }
  fs.writeFileSync(path.join(fixture, 'result-restart-new-project.json'), JSON.stringify(synthetic));
  pngHeaderFixture.writeUInt32BE(100, 16);
  fs.writeFileSync(path.join(fixture, 'aster-light.png'), pngHeaderFixture);
  assert.throws(() => verify(fixture), /Unreadable native viewport/);
});

test('Appearance panel opens before the asynchronous OS font detection and takes a fresh snapshot after it', async () => {
  let selected = 'Dark Modern', receive, release, entered;
  const detectionStarted = new Promise(resolve => entered = resolve), posted = [];
  const commands = new Map(), detection = new Promise(resolve => release = resolve);
  const webview = { asWebviewUri: uri => uri, postMessage: async value => { posted.push(value); return true; }, onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; } };
  const vscode = { ConfigurationTarget: { Global: 1 }, Uri: { file: file => ({ fsPath: file, toString: () => file }) }, ViewColumn: { One: 1 },
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return { dispose() {} }; } },
    window: { createWebviewPanel: () => ({ webview, onDidDispose: () => ({ dispose() {} }) }), showErrorMessage: message => assert.fail(message) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => {
      const snapshot = selected;
      return { inspect: () => ({ globalValue: undefined }), get: key => key === 'workbench.colorTheme' ? snapshot : undefined, update: async () => {} };
    } } };
  const module = { exports: {} }, nativeRequire = createRequire(path.join(source, 'extension.cjs'));
  const loader = name => name === 'vscode' ? vscode : name === './font-service.cjs' ? { installed: async () => { entered(); return detection; }, recorded: () => [], ensureBundled: async () => ({ added: [], failed: [] }) }
    : name === './profiles.cjs' ? { ensureAllProfiles: async () => ({ status: 'application-scoped' }) } : nativeRequire(name);
  vm.runInNewContext(fs.readFileSync(path.join(source, 'extension.cjs'), 'utf8'), { module, exports: module.exports, require: loader, setTimeout, clearTimeout, console });
  const context = { extensionPath: source, subscriptions: [], globalStorageUri: { fsPath: os.tmpdir() }, globalState: { get: () => ({ status: 'application-scoped' }), update: async () => {} } };
  await module.exports.activate(context);
  await commands.get('asterAppearance.open')();
  receive({ type: 'ready' });
  await detectionStarted;
  assert.equal(posted.find(value => value.type === 'init')?.state.theme, 'Dark Modern', 'the page opens without waiting for the font check');
  assert.equal(posted.find(value => value.type === 'init').state.detecting, true);
  selected = 'Light Modern'; release({});
  for (let attempt = 0; attempt < 20 && !posted.some(value => value.type === 'state'); attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(posted.filter(value => value.type === 'state').at(-1)?.theme, 'Light Modern', 'the state after the check is read after it');
});
test('selectTheme opens the click-only picker: navigation writes nothing, only an explicit accept commits', async () => {
  const commands = new Map(), values = { 'workbench.colorTheme': 'Light+', 'editor.fontSize': 21 };
  let writes = 0, accepts, shown = 0, webviewOpens = 0, picker;
  const webview = { asWebviewUri: uri => uri, postMessage: async () => true, onDidReceiveMessage: () => {} };
  const vscode = { ConfigurationTarget: { Global: 1 },
    Uri: { file: file => ({ fsPath: file, toString: () => file }) }, ViewColumn: { One: 1 },
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return { dispose() {} }; } },
    window: { createQuickPick: () => picker = { items: [], selectedItems: [], activeItems: [], placeholder: '',
        onDidAccept: callback => accepts = callback, onDidChangeActive: () => {}, show: () => shown++, hide() {} },
      createWebviewPanel: () => { webviewOpens++; return { webview, onDidDispose() {}, reveal() {} }; },
      showErrorMessage: message => assert.fail(message) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => ({
      get: (key, fallback) => values[key] ?? fallback, inspect: key => ({ globalValue: values[key] }),
      update: async (key, value) => { writes++; values[key] = value; }
    }) } };
  const module = { exports: {} }, nativeRequire = createRequire(path.join(source, 'extension.cjs'));
  const loader = name => name === 'vscode' ? vscode : name === './profiles.cjs' ? { ensureAllProfiles: async () => ({ status: 'application-scoped' }) }
    : name === './font-service.cjs' ? { installed: async () => ({}), recorded: () => [], ensureBundled: async () => ({ added: [], failed: [] }) } : nativeRequire(name);
  vm.runInNewContext(fs.readFileSync(path.join(source, 'extension.cjs'), 'utf8'), { module, exports: module.exports, require: loader, setTimeout, clearTimeout, console });
  const context = { extensionPath: source, subscriptions: [], globalStorageUri: { fsPath: os.tmpdir() }, globalState: { update: async () => {} } };
  await module.exports.activate(context);
  // Startup keeps the native theme and only adds the owned upright-style rule, once.
  assert.equal(values['workbench.colorTheme'], 'Light+', 'a native theme is left alone at startup');
  assert.equal(writes, 1, 'the only startup write is the chosen font style for every theme');
  assert.deepEqual(values['editor.tokenColorCustomizations'].textMateRules.map(rule => rule.settings.fontStyle), ['']);
  await module.exports.activate(context);
  assert.equal(writes, 1, 'a second start writes nothing');
  writes = 0;
  await commands.get('asterAppearance.selectTheme')();
  assert.equal(shown, 1);
  assert.equal(webviewOpens, 0, 'the shortcut opens the quick pick, not the studio');
  const rows = picker.items.filter(item => item.option);
  assert.equal(rows.length, themes.THEMES.length, 'every Aster palette is offered');
  picker.activeItems = [rows[2]];
  assert.equal(values['workbench.colorTheme'], 'Light+', 'highlighting another row must not change the theme');
  assert.equal(writes, 0);
  const target = rows.find(item => item.label === 'GitHub Dark');
  assert.ok(target, 'the picker lists Aster palettes by name');
  picker.selectedItems = [target];
  await accepts();
  for (let attempt = 0; attempt < 20 && !values['asterAppearance.theme']; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(values['asterAppearance.theme'], 'GitHub Dark', 'only the explicit accept commits the picked theme');
  assert.equal(values['workbench.colorTheme'], 'Aster GitHub Dark', 'the palette is a real IDE theme, so other extensions see a complete theme');
  assert.equal(values['workbench.colorCustomizations'], undefined, 'no palette colours are copied into settings.json');
});

test('setup opens the full studio once, including after the old first-run picker was shown', async t => {
  const starter = ['Dark Modern', 'Solarized Dark', 'Light Modern', 'Solarized Light'];
  const state = new Map([['starterThemesShown', true]]), values = { 'workbench.colorTheme': 'Solarized Light' };
  let onboardTheme = false, shows = 0;
  const webview = { asWebviewUri: uri => uri, onDidReceiveMessage() {} }, status = { show() {} };
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-startup-'));
  t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    Uri: { file: file => ({ fsPath: file, toString: () => file }) }, ViewColumn: { One: 1 }, StatusBarAlignment: { Right: 2 },
    extensions: { all: [{ packageJSON: { contributes: { themes: starter.map(id => ({ id })) } } }] },
    commands: { registerCommand: () => ({ dispose() {} }) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => ({
      get: key => values[key], inspect: key => ({ globalValue: values[key] }),
      update: async (key, value) => { values[key] = value; }
    }) },
    window: {
      createWebviewPanel: () => { shows++; return { webview, onDidDispose() {} }; },
      createStatusBarItem: () => status,
      createQuickPick: () => assert.fail('Setup must never open the quick picker'),
      showErrorMessage: message => assert.fail(message)
    }
  };
  const module = { exports: {} }, nativeRequire = createRequire(path.join(source, 'extension.cjs'));
  const requireFixture = name => {
    if (name === 'vscode') return vscode;
    if (name === 'node:fs') return { readFileSync: () => JSON.stringify({ onboardTheme }), promises: fs.promises };
    if (name === './profiles.cjs') return { ensureAllProfiles: async () => ({ status: 'application-scoped' }) };
    if (name === './font-service.cjs') return { ensureBundled: async () => ({ added: [], failed: [] }) };
    return nativeRequire(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(source, 'extension.cjs'), 'utf8'), { module, exports: module.exports, require: requireFixture, setTimeout, clearTimeout, console });
  const context = { extensionPath: source, subscriptions: [], globalStorageUri: { fsPath: storage },
    globalState: { get: key => state.get(key), update: async (key, value) => { state.set(key, value); } } };
  await module.exports.activate(context);
  assert.equal(shows, 0);
  onboardTheme = true;
  await module.exports.activate(context);
  assert.equal(shows, 1);
  assert.match(webview.html, /id="themeDemo".*id="tunePreview"/);
  assert.match(webview.html, /id="applyTheme"/);
  assert.equal(status.command, 'asterAppearance.open');
  assert.equal(values['workbench.colorTheme'], 'Solarized Light');
  state.delete('starterStudioShown'); // VS Code's test host can clear the in-memory extension state at restart.
  await module.exports.activate(context);
  assert.equal(shows, 1);
});

const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function luminance(hex){const rgb=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;}
test('the managed profile draws diagnostics at the calm opacity the palettes use: error 70%, warning 55%, info 45%, hint 35%',()=>{
  const {DIAGNOSTIC_ALPHA}=require('../scripts/build-aster.cjs'),customization=JSON.parse(fs.readFileSync(path.join(root,'config/settings.json')))['workbench.colorCustomizations'];
  for(const sev of ['error','warning','info','hint']){
    assert.match(customization['errorLens.'+sev+'Foreground'],new RegExp('^#[0-9a-f]{6}'+DIAGNOSTIC_ALPHA[sev]+'$','i'),sev+' message text opacity');
    assert.match(customization['errorLens.'+sev+'ForegroundLight'],new RegExp('^#[0-9a-f]{6}'+DIAGNOSTIC_ALPHA[sev]+'$','i'),sev+' Light message text opacity');
  }
  for(const sev of ['error','warning','info'])assert.match(customization['editor'+sev[0].toUpperCase()+sev.slice(1)+'.foreground'],new RegExp('^#[0-9a-f]{6}'+DIAGNOSTIC_ALPHA[sev]+'$','i'),sev+' squiggle opacity');
});
test('twenty-two distinct palettes colour every IDE surface with readable code and calm diagnostics without Error Lens backgrounds',()=>{
  const {DIAGNOSTIC_ALPHA}=require('../scripts/build-aster.cjs');
  const managed=JSON.parse(fs.readFileSync(path.join(source,'../../config/settings.json')));
  assert.equal(managed['editor.renderLineHighlight'],'none');
  const customization=managed['workbench.colorCustomizations'];
  for(const sev of ['error','warning','info','hint']){
    assert.equal(customization['errorLens.'+sev+'BackgroundLight'],'#00000000',sev+' Light line background must stay transparent');
    assert.equal(customization['errorLens.'+sev+'MessageBackground'],'#00000000',sev+' message background must stay transparent');
    assert.equal(customization['errorLens.'+sev+'RangeBackground'],'#00000000',sev+' range background must stay transparent');
  }
  for(const key of FONT_FAMILY_KEYS){
    assert.ok(managed['workbench.settings.applyToAllProfiles'].includes(key),key+' must be shared across every profile');
    assert.match(managed[key],/^'JetBrains Mono'/,key+' must be set on a fresh install, not only after the studio is used');
  }
  assert.equal(managed['asterAppearance.theme'],'One Dark Pro');
  assert.equal(managed['workbench.colorTheme'],'Aster One Dark Pro');
  assert.deepEqual(themes.THEMES.map(t=>t.name),['One Dark Pro','One Dark Obsidian','One Dark Carbon','Dracula','Tokyo Night','Catppuccin Mocha','GitHub Dark',
    'Darcula','Xcode Dark','Noctis','Andromeda','Bluloco Dark',
    'Latte Mist','Catppuccin Latte','Latte Cream','One Light','GitHub Light',
    'Tokyo Night Light','Bluloco Light','Flexoki Light','IntelliJ Light','Xcode Light']);
  assert.equal(palettes.length,22);assert.equal(new Set(themes.THEMES.map(t=>t.name.toLowerCase())).size,22);
  assert.equal(themes.THEMES.filter(t=>t.type==='dark').length,12);assert.equal(themes.THEMES.filter(t=>t.type==='light').length,10);
  // Every palette is a contributed IDE theme: Prisma, Error Lens and the IDE itself see a complete theme with its own id.
  assert.deepEqual(pkg.contributes.themes.map(item=>item.id),themes.THEMES.map(t=>'Aster '+t.name));
  for(const item of pkg.contributes.themes){
    const t=themes.find(item.id),file=JSON.parse(fs.readFileSync(path.join(source,item.path),'utf8'));
    assert.equal(item.label,item.id);assert.equal(item.uiTheme,t.type==='light'?'vs':'vs-dark',item.id);
    assert.equal(file.name,t.name);assert.ok(Array.isArray(file.tokenColors)&&file.tokenColors.length>=50,item.id+' carries full syntax colours');
    assert.equal(file.semanticHighlighting,true,item.id+' supports semantic highlighting');
  }
  assert.deepEqual(fs.readdirSync(path.join(source,'themes')).sort(),themes.THEMES.map(t=>t.name.toLowerCase().replace(/[^a-z0-9]+/g,'-')+'.json').sort(),'no orphan theme files');
  // Near-duplicates removed in 1.3.0 and replaced palettes in 1.10.0 map cleanly to kept palettes.
  assert.deepEqual(['Monokai','Material Palenight','Shades of Purple','Nord','Ayu Mirage','Light Owl'].map(name=>themes.find(name).name),['Dracula','Tokyo Night','One Dark Obsidian','One Dark Carbon','One Dark Obsidian','Latte Mist']);
  const readmeText = fs.readFileSync(path.join(source,'README.md'),'utf8');
  assert.match(readmeText, /Ctrl\+Shift\+P.*Aster Atelier: Темы и шрифты/);
  assert.match(readmeText, /Dark Modern · Solarized Dark · Light Modern · Solarized Light/);
  assert.doesNotMatch(readmeText, /!\[/, 'the installed guide is readable without external images');
  for(const name of Object.values(palettes.legacy))assert.ok(themes.find(name),'legacy label maps to an existing palette: '+name);
  const known=new Set(registry.registry),backgrounds=new Set();
  for(const t of themes.THEMES){
    assert.match(t.name,/^[A-Z][A-Za-z0-9]*(?: (?:of|[A-Z0-9][A-Za-z0-9]*))*$/,'professional title-case name: '+t.name);
    for(const key of registry.modern)assert.ok(Object.hasOwn(t.colors,key),`${t.name}: base theme colour ${key} is replaced`);
    for(const key of Object.keys(t.colors))assert.ok(known.has(key)||key.startsWith('errorLens.'),`${t.name}: ${key} is a registered colour`);
    for(const scope of registry.baseTokenScopes)assert.ok(t.tokenColors.some(rule=>rule.scope.includes(scope)),`${t.name}: base syntax scope ${scope} is recoloured`);
    const bg=luminance(t.colors['editor.background']);backgrounds.add(t.colors['editor.background']);
    assert.equal(bg>.5,t.type==='light');
    assert.equal(Object.hasOwn(t.colors,'editor.lineHighlightBackground'),false);
    assert.equal(Object.hasOwn(t.colors,'editor.lineHighlightBorder'),false);
    const button=luminance(t.colors['button.secondaryBackground']),buttonText=luminance(t.colors['button.secondaryForeground']);
    assert.ok((Math.max(button,buttonText)+.05)/(Math.min(button,buttonText)+.05)>=4.5,`${t.name}: secondary button contrast`);
    for(const sev of ['error','warning','info','hint']){
      for(const suffix of ['Background','BackgroundLight','MessageBackground','RangeBackground'])assert.equal(t.colors['errorLens.'+sev+suffix],'#00000000',`${t.name}: ${sev}${suffix} stays transparent`);
      // Squiggles and Error Lens text in the palette's own tint, at the profile's opacity.
      const squiggle=t.colors['editor'+sev[0].toUpperCase()+sev.slice(1)+'.foreground'];
      assert.match(squiggle,new RegExp('^#[0-9a-f]{6}'+DIAGNOSTIC_ALPHA[sev]+'$'),t.name+': '+sev+' squiggle opacity');
      assert.equal(t.colors['errorLens.'+sev+'Foreground'],squiggle,t.name+': '+sev+' Error Lens text');
      assert.equal(t.colors['errorLens.'+sev+'ForegroundLight'],squiggle,t.name+': '+sev+' Error Lens Light text');
    }
    const title=luminance(t.colors['titleBar.activeBackground']),titleForeground=luminance(t.colors['titleBar.inactiveForeground']);
    assert.ok((Math.max(title,titleForeground)+.05)/(Math.min(title,titleForeground)+.05)>=4.5,`${t.name}: inactive title controls contrast`);
    for(const fg of [t.colors['editor.foreground'],...t.tokenColors.map(r=>r.settings.foreground),...Object.values(t.semanticTokenColors)]){
      const l=luminance(fg),contrast=(Math.max(bg,l)+.05)/(Math.min(bg,l)+.05);
      assert.ok(contrast>=4.5,`${t.name}: ${fg} contrast ${contrast}`);
    }
  }
  assert.equal(backgrounds.size,22);
  // No palette repeats another: across background, text and twelve code roles of
  // the themes they follow, every two palettes of a kind differ by 0.10 in OKLab on average.
  const {toOklch}=require('../extensions/aster-appearance/color.cjs');
  const lab=hex=>{const [L,C,H]=toOklch(hex.slice(0,7));return [L,C*Math.cos(H*Math.PI/180),C*Math.sin(H*Math.PI/180)];};
  const roles=['keyword','func','type','variable','property','string','number','tag','attribute','parameter','comment','operator'];
  const colours=p=>[p[2],p[4],...roles.map(role=>p[7][role])];
  for(let i=0;i<palettes.length;i++)for(let j=0;j<i;j++){
    if(palettes[i][1]!==palettes[j][1])continue;
    const a=colours(palettes[i]),b=colours(palettes[j]);
    const average=a.reduce((sum,colour,index)=>sum+Math.hypot(...lab(colour).map((value,k)=>value-lab(b[index])[k])),0)/a.length;
    assert.ok(average>=0.10,`${palettes[i][0]} and ${palettes[j][0]} repeat each other (${average.toFixed(3)})`);
  }
  // Every code role has its own colour: a function never looks like an import or a string.
  for(const t of themes.THEMES){
    const roles=['keyword','function','string','number','type','comment'].map(role=>t.semanticTokenColors[role]);
    assert.equal(new Set(roles).size,roles.length,t.name+': keyword, function, string, number, type and comment are distinct');
  }
});
test('a palette is applied as its own IDE theme: personal colours stay, Aster 1.x blocks are removed, tuning is one block for that theme',()=>{
  const github=themes.find('GitHub Light'),oceanic=themes.find('oceanic pro');
  assert.equal(oceanic.name,'Catppuccin Mocha','an earlier palette opens its closest kept palette');assert.equal(themes.find('neon cyan').name,'Catppuccin Mocha');assert.equal(themes.find('ligth').name,'Catppuccin Latte');
  assert.equal(themes.find('Aster Darcula').name,'Darcula','the theme id finds its palette');
  const legacyColors=themes.blocks(themes.find('One Dark Pro'),{}).colors,legacyTokens=themes.blocks(themes.find('One Dark Pro'),{}).tokens;
  const values={'workbench.colorCustomizations':{'editorError.foreground':'#f8717126','[Personal Theme]':{'editor.background':'#abcdef'},'[Visual Studio Dark]':legacyColors},
    'editor.tokenColorCustomizations':{textMateRules:[{name:'mine',scope:'comment',settings:{foreground:'#123456'}}],'[Visual Studio Dark]':legacyTokens}};
  const apply=changes=>Object.assign(values,structuredClone(changes)),read=key=>values[key];
  apply(themes.themeChanges(read,github));
  assert.equal(values['workbench.colorTheme'],'Aster GitHub Light');assert.equal(values['asterAppearance.theme'],'GitHub Light');
  assert.equal(values['workbench.colorCustomizations']['[Visual Studio Dark]'],undefined,'the Aster 1.x palette block leaves settings.json');
  assert.equal(values['editor.tokenColorCustomizations']['[Visual Studio Dark]'],undefined);
  assert.equal(values['workbench.colorCustomizations']['editorError.foreground'],'#f8717126','a colour the user sets for every theme keeps winning');
  assert.deepEqual(values['workbench.colorCustomizations']['[Personal Theme]'],{'editor.background':'#abcdef'});
  assert.equal(values['editor.tokenColorCustomizations'].textMateRules[0].name,'mine');
  assert.equal(values['workbench.colorCustomizations']['[Aster GitHub Light]'],undefined,'an untuned palette writes no colours at all');
  // A block the user wrote for a Visual Studio theme is kept.
  values['workbench.colorCustomizations']['[Visual Studio Light]']={'editor.background':'#f9f9f7'};
  apply(themes.themeChanges(read,themes.find('One Dark Pro')));
  assert.deepEqual(values['workbench.colorCustomizations']['[Visual Studio Light]'],{'editor.background':'#f9f9f7'});
  // Startup: the Aster theme id, an Aster 1.x palette over its base theme, or an old label migrate; a native theme stays.
  assert.equal(themes.pending(key=>({'workbench.colorTheme':'Aster Noctis'})[key]).name,'Noctis');
  assert.equal(themes.pending(key=>({'workbench.colorTheme':'git hab light'})[key]).name,'GitHub Light','an old contributed label migrates');
  assert.equal(themes.pending(key=>({'workbench.colorTheme':'Tokyo Night'})[key],name=>name==='Tokyo Night'),undefined,'the IDE\'s own Tokyo Night theme wins over the palette name');
  assert.equal(themes.pending(key=>({'workbench.colorTheme':'Dark Modern','asterAppearance.theme':'One Dark'})[key]),undefined,'a native theme stays');
  assert.equal(themes.pending(key=>({'workbench.colorTheme':'Visual Studio Dark','asterAppearance.theme':'One Dark'})[key]).name,'One Dark Pro');
  // Setup moves an Aster 1.x profile before the IDE starts.
  const legacy={'workbench.colorTheme':'Visual Studio Light','asterAppearance.theme':'GitHub Light','workbench.colorCustomizations':{'[Visual Studio Light]':themes.blocks(github,{}).colors,'[Visual Studio Dark]':{'editor.background':'#000001'}}};
  const migrated=themes.migrateLegacy(legacy);
  assert.equal(migrated['workbench.colorTheme'],'Aster GitHub Light');
  assert.deepEqual(migrated['workbench.colorCustomizations'],{'[Visual Studio Dark]':{'editor.background':'#000001'}},'only the Aster-shaped block goes');
  assert.deepEqual(themes.migrateLegacy({'workbench.colorTheme':'Monokai','asterAppearance.theme':'GitHub Light'}),{},'a personal theme is left alone');
  // A Visual Studio base without its recorded palette keeps its kind: light stays light.
  assert.equal(themes.migrateLegacy({'workbench.colorTheme':'Visual Studio Light'})['workbench.colorTheme'],'Aster One Light');
  assert.equal(themes.migrateLegacy({'workbench.colorTheme':'Visual Studio Dark'})['workbench.colorTheme'],'Aster One Dark Pro');
  assert.equal(themes.migrateLegacy({'workbench.colorTheme':'Visual Studio Dark','asterAppearance.theme':'Latte Mist'})['workbench.colorTheme'],'Aster One Dark Pro','a light palette never replaces a dark base');
  assert.equal(themes.migrateLegacy({'workbench.colorTheme':'Visual Studio Light','asterAppearance.theme':'Dracula'})['workbench.colorTheme'],'Aster One Light');
  // Brightness and contrast retune only code colours, in one block scoped to that theme, and stay readable.
  const dracula=themes.find('Dracula'),tuned=themes.themeChanges(read,dracula,{brightness:30,contrast:30});
  assert.equal(tuned['asterAppearance.brightness'],30);assert.equal(tuned['asterAppearance.contrast'],30);
  assert.equal(tuned['workbench.colorCustomizations'],undefined,'workbench colours stay exactly as designed');
  const rules=tuned['editor.tokenColorCustomizations']['[Aster Dracula]'].textMateRules;
  assert.ok(rules.some((rule,index)=>rule.settings.foreground!==dracula.tokenColors[index].settings.foreground),'code colours change');
  for(const rule of rules)assert.ok(contrast(rule.settings.foreground,dracula.colors['editor.background'])>=4.5,'tuned code stays readable');
  apply(tuned);
  const back=themes.themeChanges(read,dracula,{brightness:0,contrast:0});
  assert.equal(back['editor.tokenColorCustomizations']['[Aster Dracula]'],undefined,'returning to 0 removes the tuning block');
  for(const level of [{brightness:-30,contrast:-20},{brightness:30,contrast:30}]){
    const block=themes.themeChanges(()=>undefined,dracula,level);
    for(const kind of ['tokens','semantic'])assert.ok(themes.owned(kind,block[themes.KEYS[kind]]['[Aster Dracula]']),kind+' block stays owned');
  }
  assert.deepEqual(themes.tuning({brightness:99,contrast:-99}),{brightness:30,contrast:-20});
});
test('brightness and contrast keep the rules a user writes into an Aster theme block, and the user\'s colours win',()=>{
  const dracula=themes.find('Dracula'),scope='[Aster Dracula]',TUNING='Aster Atelier · tuning';
  const italic={scope:'comment',settings:{fontStyle:'italic'}},green={name:'my strings',scope:['string'],settings:{foreground:'#00ff00'}};
  const values={'editor.tokenColorCustomizations':{[scope]:{comments:'#ff0000',textMateRules:[italic,green]}},
    'editor.semanticTokenColorCustomizations':{[scope]:{rules:{'property.readonly':'#ff00ff'}}},
    'asterAppearance.brightness':0,'asterAppearance.contrast':0};
  const read=key=>values[key],apply=changes=>{for(const [key,value] of Object.entries(structuredClone(changes)))values[key]=value;};
  const tokens=()=>values['editor.tokenColorCustomizations'][scope],semantic=()=>values['editor.semanticTokenColorCustomizations'][scope];
  const userTokens={comments:'#ff0000',textMateRules:[italic,green]},userSemantic={rules:{'property.readonly':'#ff00ff'}};
  // Untuned, the blocks are the user's alone and nothing is written.
  const untouched=themes.themeChanges(read,dracula,{brightness:0,contrast:0});
  assert.equal(untouched['editor.tokenColorCustomizations'],undefined);assert.equal(untouched['editor.semanticTokenColorCustomizations'],undefined);
  // Tuned: Aster's rules first, the user's short key repeated after them, the user's own rules last.
  for(const level of [{brightness:30,contrast:30},{brightness:-10,contrast:20}]){
    apply(themes.themeChanges(read,dracula,level));
    const rules=tokens().textMateRules,aster=rules.filter(rule=>rule.name===TUNING);
    assert.equal(tokens().comments,'#ff0000','the short key stays');
    assert.equal(aster.length,dracula.tokenColors.length+1,'one tuning rule per palette rule and one repeat of comments');
    assert.deepEqual(rules.slice(-2),[italic,green],'the user\'s rules come last, once, unchanged');
    assert.deepEqual(rules[dracula.tokenColors.length],{name:TUNING,scope:['comment','punctuation.definition.comment'],settings:{foreground:'#ff0000'}},'the user\'s comment colour follows the tuning');
    assert.equal(semantic().rules['property.readonly'],'#ff00ff');
    assert.equal(semantic().rules.keyword,themes.blocks(dracula,{},level).semantic.rules.keyword,'palette keys follow the tuning');
  }
  // Another theme: Aster's part leaves the Dracula block, the user's part stays.
  apply(themes.themeChanges(read,themes.find('One Dark Pro')));
  assert.deepEqual(tokens(),userTokens);assert.deepEqual(semantic(),userSemantic);
  apply(themes.themeChanges(read,dracula,{brightness:30,contrast:30}));
  // Back to 0: only what the user wrote remains.
  apply(themes.themeChanges(read,dracula,{brightness:0,contrast:0}));
  assert.deepEqual(tokens(),userTokens);assert.deepEqual(semantic(),userSemantic);
  // A user's own semantic block with a palette key is left alone while untuned.
  values['editor.semanticTokenColorCustomizations'][scope]={rules:{comment:'#123456'}};
  assert.equal(themes.themeChanges(read,dracula,{brightness:0,contrast:0})['editor.semanticTokenColorCustomizations'],undefined);
  // A block written by Aster 2.0.0 (unnamed palette rules) with a rule the user added after it.
  const old=themes.blocks(dracula,{},{brightness:20,contrast:10}).tokens.textMateRules.map(({name,...rule})=>rule);
  values['editor.tokenColorCustomizations'][scope]={textMateRules:[...old,italic]};
  apply(themes.themeChanges(read,dracula,{brightness:-20,contrast:0}));
  assert.equal(tokens().textMateRules.length,dracula.tokenColors.length+1,'the old unnamed rules are replaced, not repeated');
  assert.deepEqual(tokens().textMateRules.at(-1),italic);
  apply(themes.themeChanges(read,dracula,{brightness:0,contrast:0}));
  assert.deepEqual(tokens(),{textMateRules:[italic]});
  // A pure Aster 2.0.0 block disappears at 0, as before.
  values['editor.tokenColorCustomizations'][scope]={textMateRules:old};
  assert.equal(themes.themeChanges(read,dracula,{brightness:0,contrast:0})['editor.tokenColorCustomizations'][scope],undefined);
});
test('ten real OFL font families: pinned upstream sources, licences, payload hashes and sfnt headers; removed families are gone',()=>{
  assert.deepEqual(fonts.map(f=>f.family),['JetBrains Mono','Fira Code','Cascadia Code','Victor Mono','Monaspace Krypton Var','Iosevka','IBM Plex Mono','Geist Mono','Rec Mono Linear','Maple Mono']);
  assert.deepEqual(fs.readdirSync(path.join(source,'fonts')).sort(),fonts.map(font=>font.id).sort(),'only bundled families have a folder');
  for(const font of fonts){
    assert.match(font.id,/^[a-z]+$/);assert.equal(font.license,'OFL-1.1');assert.ok(font.version&&font.revision,font.family+' records its version and pinned source');
    assert.match(fs.readFileSync(path.join(source,'fonts',font.id,'OFL.txt'),'utf8'),/SIL Open Font License/i,font.family+' licence is bundled');
    assert.deepEqual(fs.readdirSync(path.join(source,'fonts',font.id)).sort(),font.files.map(f=>path.basename(f.file)).sort(),font.family+' has no stray files');
    for(const item of font.files){
      const bytes=fs.readFileSync(path.join(source,item.file));assert.equal(digest(bytes),item.sha256);assert.equal(bytes.length,item.bytes);
      assert.match(item.url,/^https:\/\/(raw\.githubusercontent\.com\/[^/]+\/[^/]+\/(?:[0-9a-f]{40}|v[\d.]+)\/|github\.com\/[^/]+\/[^/]+\/releases\/download\/)/,item.file+' comes from a pinned commit, tag or release');
      if(item.file.endsWith('.ttf')){assert.ok(['00010000','4f54544f'].includes(bytes.subarray(0,4).toString('hex')));assert.ok(item.families.includes(font.family));}
    }
    const weights=font.files.filter(f=>f.weight&&!f.italic).map(f=>f.weight);
    for(let weight=font.minWeight;weight<=font.maxWeight;weight+=font.weightStep)assert.ok(weights.some(([low,high])=>low<=weight&&weight<=high),font.family+' draws '+weight);
  }
  const by=id=>fonts.find(font=>font.id===id);
  assert.deepEqual(by('jetbrainsmono').files.filter(f=>f.file.endsWith('.ttf')).map(f=>f.sha256.slice(0,12)).sort(),['48715a42ec24','85ae2a5cd3f5'],'setup installs these JetBrains Mono files by name');
  assert.equal(by('recmono').cyrillic,false,'Rec Mono has no Cyrillic');
  assert.ok(fonts.filter(font=>font.id!=='recmono').every(font=>font.cyrillic),'every other family draws Russian text');
  assert.ok(fonts.every(font=>!/lilex|kode|fragment|argon|xenon|radon/i.test(font.id)),'removed families are not bundled');
});
test('font/style/settings validators reject unsupported parameters',()=>{
  assert.throws(()=>validate({key:'size',value:NaN},fonts),/Недопустимое значение настройки «size»/);assert.throws(()=>validate({key:'style',value:'bold'},fonts),/«style»/);
  assert.deepEqual(validate({key:'size',value:18},fonts),{'editor.fontSize':18});
});
test('every supported font and setting boundary validates, while invalid panel requests are refused',()=>{
  for(const font of fonts)assert.equal(validate({key:'font',value:font.id},fonts),font);
  for(const value of [8,19,40])assert.deepEqual(validate({key:'size',value},fonts),{'editor.fontSize':value});
  for(let value=100;value<=900;value+=100)assert.deepEqual(validate({key:'weight',value},fonts),{'editor.fontWeight':String(value)});
  for(const value of ['normal','italic','comments','keywords','accent','bold-keywords','bold-names'])assert.deepEqual(validate({key:'style',value},fonts),{'asterAppearance.fontStyle':value});
  for(const change of [null,[],{key:'unknown',value:1},{key:'font',value:'missing'},{key:'font',value:'lilex'},{key:'theme',value:'One Dark Pro'},
    ...[7,41,8.5,'19',null,NaN].map(value=>({key:'size',value})),...[0,50,1000,150,'700',NaN].map(value=>({key:'weight',value})),
    ...['oblique','light','medium','semibold','bold','bold-italic'].map(value=>({key:'style',value}))])assert.throws(()=>validate(change,fonts));
});
test('italic adds one owned rule and normal swaps it for an upright one, retaining personal colours and selectors',()=>{
  const current={text:{'[Light+]':{comments:'#112233'},textMateRules:[{name:'mine',scope:'comment',settings:{foreground:'#123456'}}]},semantic:{rules:{'*':{foreground:'#abcdef'},'variable.readonly':{bold:true}}}};
  const result=styleSettings(current,true);assert.equal(current.text.textMateRules.length,1);assert.deepEqual(result.text['[Light+]'],current.text['[Light+]']);assert.equal(result.text.textMateRules[0].name,'mine');
  assert.equal(result.text.textMateRules.find(r=>r.name===STYLE_RULE).settings.fontStyle,'italic');
  assert.equal(result.semantic.rules['*'].foreground,'#abcdef');assert.equal(result.semantic.rules['*'].italic,true);assert.equal(result.semantic.rules['variable.readonly'].bold,true);
  assert.deepEqual(styleSettings(result,true),result);
  const normal=styleSettings(result,false);
  // Normal is upright in every theme (Quiet Light's bold functions, Solarized's bold const included),
  // and the owned rule comes first so the user's own font styles still win.
  assert.deepEqual(normal.text.textMateRules.map(r=>r.name),[STYLE_RULE,'mine']);
  assert.equal(normal.text.textMateRules[0].settings.fontStyle,'');
  for(const scope of ['entity.name.function','entity.name.type','storage','comment'])assert.ok(normal.text.textMateRules[0].scope.includes(scope),scope+' is upright');
  assert.deepEqual(normal.text['[Light+]'],current.text['[Light+]']);
  assert.deepEqual(normal.semantic,{rules:{'*':{foreground:'#abcdef'},'variable.readonly':{bold:true}}});
  assert.deepEqual(styleSettings(normal,false),normal,'normal is idempotent');
  assert.deepEqual(styleSettings({},false).text.textMateRules.map(r=>r.settings.fontStyle),['']);
  assert.deepEqual(styleSettings(styleSettings({},false),true).text.textMateRules.map(r=>r.settings.fontStyle),['italic'],'switching back to italic leaves one rule');
});
test('global multi-setting failure rolls back prior writes, preserving unrelated concurrent settings',async()=>{
  const values={a:1,b:2,personal:42};
  const vscode={ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{if(key==='b')throw new Error('disk unavailable');values[key]=value;}})}};
  await assert.rejects(updateGlobal(vscode,{a:10,b:20}),/прежние настройки восстановлены/);assert.deepEqual(values,{a:1,b:2,personal:42});
});
test('multi-setting appearance updates never erase object fields edited while an earlier write awaits',async()=>{
  const values={a:1,b:{personal:'before'}};
  const vscode={ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{
    values[key]=structuredClone(value);if(key==='a'&&value===10)values.b={personal:'concurrent edit',foreign:true};
  }})}};
  let failure;try{await updateGlobal(vscode,{a:10,b:{personal:'before',italic:true}});}catch(error){failure=error;}
  assert.deepEqual(values.b,{personal:'concurrent edit',foreign:true});
  assert.equal(values.a,1);assert.match(failure?.message||'',/Настройка b изменилась во время применения/);
});
test('explicit scalar choices can follow the host changing their scope during profile-sharing setup',async()=>{
  const values={sharing:[],size:17};
  const vscode={ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{values[key]=structuredClone(value);if(key==='sharing')values.size=19;}})}};
  await updateGlobal(vscode,{sharing:['editor.fontSize'],size:25});
  assert.deepEqual(values,{sharing:['editor.fontSize'],size:25});
});
test('a concurrent identical object update remains idempotent and needs no second write',async()=>{
  const desired={personal:'keep',italic:true},values={a:1,b:{personal:'keep'}},writes=[];
  const vscode={ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{writes.push(key);values[key]=structuredClone(value);if(key==='a')values.b=structuredClone(desired);}})}};
  await updateGlobal(vscode,{a:10,b:desired});assert.deepEqual(values,{a:10,b:desired});assert.deepEqual(writes,['a']);
});
test('italic preserves shorthand semantic wildcard colors and normal restores only owned style',()=>{
  const input={text:{textMateRules:[]},semantic:{enabled:true,rules:{'*':'#abcdef','class':'#112233'}}};
  const italic=styleSettings(input,true);
  assert.deepEqual(italic.semantic.rules['*'],{foreground:'#abcdef',italic:true});
  assert.equal(italic.semantic.rules.class,'#112233');
  assert.equal(input.semantic.rules['*'],'#abcdef');
  assert.deepEqual(styleSettings(italic,false).semantic.rules['*'],{foreground:'#abcdef'});
});
test('font registration runs with -ExecutionPolicy Bypass so a default Windows policy cannot block it',()=>{
  const service=fs.readFileSync(path.join(source,'font-service.cjs'),'utf8');
  assert.match(service,/'-ExecutionPolicy','Bypass','-File'/,'the install-font.ps1 invocation must bypass the execution policy');
});
test('font registration never recreates the per-user Fonts registry key, which would unregister every user font',()=>{
  const script=fs.readFileSync(path.join(source,'install-font.ps1'),'utf8');
  assert.doesNotMatch(script,/New-Item\b[^\n]*\$registry[^\n]*-Force|New-Item\b[^\n]*-Force[^\n]*\$registry/i,'New-Item -Force on a registry key drops all its values');
  assert.match(script,/if \(-not \(Test-Path -LiteralPath \$registry\)\) \{ New-Item -Path \$registry \| Out-Null \}/,'the key is created only when it is missing');
});
test('setup preserves selected theme and all editor font preferences',()=>{
  const current={'workbench.colorTheme':'Light+','editor.fontFamily':'Fira Code','editor.fontSize':19,'editor.fontWeight':'600','asterAppearance.fontStyle':'italic'};
  const result=mergeSettings(current,{'workbench.colorTheme':'oceanic pro','editor.fontFamily':'JetBrains Mono','editor.fontSize':15,'editor.fontWeight':'400'});
  assert.deepEqual(result,current);
});
test('fonts install from the verified bundle only: no download, corrupt files refused, staging cleaned',async()=>{
  const service=require('../extensions/aster-appearance/font-service.cjs'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'aster-bundle-')),previousFetch=globalThis.fetch;
  try{
    globalThis.fetch=async()=>assert.fail('fonts must never be downloaded');
    const copy=path.join(temp,'root'),storage=path.join(temp,'storage');fs.mkdirSync(storage);
    const font=fonts.find(item=>item.id==='firacode'),file=font.files.find(item=>item.file.endsWith('.ttf'));
    fs.mkdirSync(path.dirname(path.join(copy,file.file)),{recursive:true});fs.writeFileSync(path.join(copy,file.file),'corrupt font');
    await assert.rejects(service.install(copy,font,storage),/SHA-256 не совпадает/);
    assert.deepEqual(fs.readdirSync(storage),[]);
    const stage=path.join(temp,'stage');fs.mkdirSync(stage);
    const staged=service.stageBundled(source,font,stage);
    assert.equal(staged.length,font.files.filter(item=>item.file.endsWith('.ttf')).length);
    for(const item of staged)assert.match(path.basename(item),/^Aster-firacode-[0-9a-f]{12}\.ttf$/);
  }finally{globalThis.fetch=previousFetch;fs.rmSync(temp,{recursive:true,force:true});}
});
test('rollback refuses to overwrite a concurrent user change and reports incomplete recovery',async()=>{
  const values={a:1,b:2};
  const vscode={ConfigurationTarget:{Global:1},workspace:{getConfiguration:()=>({inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{if(key==='b'){values.a=99;throw new Error('fixture disk failure');}values[key]=value;}})}};
  await assert.rejects(updateGlobal(vscode,{a:10,b:20}),/откат не завершён: a изменена одновременно/);
  assert.deepEqual(values,{a:99,b:2});
});
test('all-profiles host action is idempotent and cannot be duplicated by concurrent hosts',async()=>{
  const {ensureAllProfiles}=require('../extensions/aster-appearance/profiles.cjs');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'aster-global-')),extensionPath=path.join(temp,'workstation.aster-appearance-1.0.0'),index=path.join(temp,'extensions.json');
  fs.mkdirSync(extensionPath);const entry={identifier:{id:'workstation.aster-appearance'},metadata:{isApplicationScoped:false}};
  fs.writeFileSync(index,JSON.stringify([entry]));let calls=0,release;
  const held=new Promise(resolve=>release=resolve),context={extensionPath,extensionUri:{scheme:'file',path:extensionPath}};
  const vscode={version:'1.149.0',commands:{getCommands:async()=>['workbench.extensions.action.toggleApplyToAllProfiles'],executeCommand:async(command,id,argument)=>{
    assert.equal(command,'workbench.extensions.action.toggleApplyToAllProfiles');assert.equal(id,'workstation.aster-appearance');assert.deepEqual(argument,{location:context.extensionUri});calls++;await held;entry.metadata.isApplicationScoped=true;fs.writeFileSync(index,JSON.stringify([entry]));
  }}};
  try{
    const first=ensureAllProfiles(vscode,context);await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal((await ensureAllProfiles(vscode,context)).status,'busy');release();assert.equal((await first).status,'application-scoped');
    assert.equal((await ensureAllProfiles(vscode,context)).status,'application-scoped');assert.equal(calls,1);
  }finally{release();fs.rmSync(temp,{recursive:true,force:true});}
});
test('legacy cleanup requires actual prior ownership proof and retains changed/foreign colors and arrays',()=>{
  const {migrateAppearance}=require('../lib/appearance-migration'),legacy=require('../config/legacy-appearance.json');
  const current={'workbench.colorCustomizations':{...structuredClone(legacy['workbench.colorCustomizations']),'[Light+]':{'editor.background':'#fff'},'personal.customColor':'#123456'},'editor.tokenColorCustomizations':structuredClone(legacy['editor.tokenColorCustomizations'])};
  current['workbench.colorCustomizations']['[One Dark Pro]']['sideBar.background']='#112233';
  assert.deepEqual(migrateAppearance(current).settings,current);
  const profile={schema:1,setupVersion:'3.0.25',requestId:'previous-install',settings:legacy};
  const result=migrateAppearance(current,profile);
  assert.ok(result.removed.includes('workbench.colorCustomizations.editorCursor.foreground'));
  assert.deepEqual(result.settings['workbench.colorCustomizations']['[One Dark Pro]'],{'sideBar.background':'#112233'});
  assert.deepEqual(result.settings['workbench.colorCustomizations']['[Light+]'],{'editor.background':'#fff'});
  assert.equal(result.settings['workbench.colorCustomizations']['personal.customColor'],'#123456');
  assert.deepEqual(result.settings['editor.tokenColorCustomizations'],{});
  assert.deepEqual(migrateAppearance(result.settings,profile),{settings:result.settings,removed:[]});
  assert.ok(current['workbench.colorCustomizations']['editorCursor.foreground'],'input is untouched');
});
test('built VSIX is deterministic and all installed files verified; fresh/repeat/corruption repair retain foreign extensions',()=>{
  const {build}=require('../scripts/package-aster.cjs'),{installAppearance}=require('../lib/appearance-extension');
  const built=build();assert.equal(digest(built.bytes),digest(fs.readFileSync(built.file)),'the committed VSIX is the build output');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aster-install-'));
  try{
    const foreign={identifier:{id:'personal.extension'},version:'1.0.0',relativeLocation:'personal.extension-1.0.0'};
    fs.writeFileSync(path.join(dir,'extensions.json'),JSON.stringify([foreign]));
    const first=installAppearance(null,dir,source,{isolated:true});assert.equal(first.success,true);
    assert.equal(installAppearance(null,dir,source,{isolated:true}).unchanged,true);
    const list=JSON.parse(fs.readFileSync(path.join(dir,'extensions.json'))),own=list.find(e=>e.identifier.id==='workstation.aster-appearance');
    const packageFile=path.join(dir,own.relativeLocation,'package.json'),installedPackage=JSON.parse(fs.readFileSync(packageFile));
    installedPackage.__metadata={installedTimestamp:123,targetPlatform:'undefined'};
    fs.writeFileSync(packageFile,JSON.stringify(installedPackage));
    assert.equal(installAppearance(null,dir,source,{isolated:true}).unchanged,true,'Official CLI metadata does not count as corrupted extension source');
    own.identifier.uuid='fixture-local-id';own.metadata={isApplicationScoped:true,personalFlag:{keep:true}};
    fs.writeFileSync(path.join(dir,'extensions.json'),JSON.stringify(list));
    for(const content of ['{invalid','null','[]']){
      fs.writeFileSync(packageFile,content);
      const repaired=installAppearance(null,dir,source,{isolated:true});
      assert.equal(repaired.success,true,'Malformed installed manifest must be repairable');
      assert.equal(fs.readFileSync(path.join(repaired.backup,'package.json'),'utf8'),content,'Original corrupt manifest is retained for recovery');
      assert.deepEqual(JSON.parse(fs.readFileSync(packageFile)),pkg);
      const registration=JSON.parse(fs.readFileSync(path.join(dir,'extensions.json'))).find(item=>item.identifier.id===own.identifier.id);
      assert.deepEqual(registration.metadata,own.metadata,'Repair must retain existing all-profiles registration and unknown metadata');
      assert.deepEqual(registration.identifier,own.identifier);
    }
    const target=path.join(dir,own.relativeLocation,'panel.js');fs.writeFileSync(target,'corrupt');
    assert.equal(installAppearance(null,dir,source,{isolated:true}).success,true);
    assert.deepEqual(fs.readFileSync(target),fs.readFileSync(path.join(source,'panel.js')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'extensions.json')))[0],foreign);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('Malformed or linked appearance inventory refuses without changing any foreign bytes',t=>{
  const {installAppearance}=require('../lib/appearance-extension'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'aster-index-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const dir=path.join(temp,'extensions');fs.mkdirSync(dir);const index=path.join(dir,'extensions.json');
  for(const value of ['null','{}','[null]','[7]']){
    fs.writeFileSync(index,value);
    assert.throws(()=>installAppearance(null,dir,source,{isolated:true,dryRun:true}),/Invalid Aster Atelier extension index/);
    assert.throws(()=>installAppearance(null,dir,source,{isolated:true}),/Invalid Aster Atelier extension index/);
    assert.equal(fs.readFileSync(index,'utf8'),value);assert.deepEqual(fs.readdirSync(dir),['extensions.json']);
  }
  const personal=path.join(temp,'personal.json');fs.writeFileSync(personal,'[]');fs.unlinkSync(index);
  if(process.platform==='win32'){
    fs.renameSync(dir,path.join(temp,'original-extensions'));
    const outside=path.join(temp,'personal-extensions');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'extensions.json'),'[]');
    try {
      fs.symlinkSync(outside,dir,'junction');
    } catch (e) {
      if (e.code === 'EPERM') { t.skip('Windows environment restricted junction creation'); return; }
      throw e;
    }
  }else fs.symlinkSync(personal,index);
  assert.throws(()=>installAppearance(null,dir,source,{isolated:true}),/Linked setup path/);
  assert.equal(fs.readFileSync(personal,'utf8'),'[]');assert.equal(fs.lstatSync(process.platform==='win32'?dir:index).isSymbolicLink(),true);
});

test('the four starter themes resolve to the installed VS Code ids, including older Modern ids', () => {
  assert.ok(pkg.contributes.themes.every(theme => theme.id.startsWith('Aster ')), 'Aster contributes only its own palettes');
  const module = { exports: {} }, nativeRequire = createRequire(path.join(source, 'extension.cjs'));
  vm.runInNewContext(fs.readFileSync(path.join(source, 'extension.cjs'), 'utf8'), {
    module, exports: module.exports, require: name => name === 'vscode' ? {} : nativeRequire(name)
  });
  const options = ids => module.exports.nativeThemeOptions([{ packageJSON: { contributes: {
    themes: ids.map(id => ({ id, label: 'Localized label' }))
  } } }]);
  const starter = ['Dark Modern', 'Solarized Dark', 'Light Modern', 'Solarized Light'];
  for (const ids of [starter, ['Default Dark Modern', 'Solarized Dark', 'Default Light Modern', 'Solarized Light']]) {
    assert.deepEqual(Array.from(options(ids), item => item.value), ids,
      'The panel must write registered theme IDs, including the official IDE defaults');
    assert.deepEqual(Array.from(options(ids), item => item.label), starter);
    assert.ok(options(ids).every(item => item.featured));
  }
  assert.equal(options([]).length, 0, 'Unknown theme IDs must never be offered as working native themes');
  assert.deepEqual(Array.from(options(['Default Light Modern', 'Light Modern']), item => item.value), ['Light Modern']);
  assert.equal(options(pkg.contributes.themes.map(theme => theme.id)).length, 0, 'Aster theme ids are never offered twice as native themes');
  assert.ok(!Object.values(themes.LEGACY_BASE).some(base => starter.includes(base) || /^Default (Dark|Light) Modern$/.test(base)),
    'Legacy Aster overlays never replace a starter choice');
});
test('fifty theme and font switches do not alter personal settings or color rules', async () => {
  const personal = {
    'editor.fontFamily': 'My Mono',
    'editor.fontSize': 19,
    'editor.tokenColorCustomizations': { textMateRules: [{ name: 'Personal', scope: 'variable', settings: { foreground: '#123456' } }] },
    'editor.semanticTokenColorCustomizations': { rules: { 'variable.readonly': { bold: true } } },
    'workbench.settings.applyToAllProfiles': ['personal.setting'],
    'workbench.colorCustomizations': { '[Personal Theme]': { 'editor.background': '#abcdef' } }
  };
  const values = structuredClone(personal), original = structuredClone(personal);
  values['workbench.colorTheme'] = 'Dark Modern';
  const vscode = { ConfigurationTarget: { Global: 1 }, workspace: { getConfiguration: () => ({
    inspect: key => ({ globalValue: values[key] }), update: async (key, value) => { values[key] = structuredClone(value); }
  }) } };
  for (let i = 0; i < 50; i++) {
    await updateGlobal(vscode, { 'workbench.colorTheme': i % 2 ? 'Dark Modern' : 'Light Modern' });
    const font = fonts[i % fonts.length];
    await updateGlobal(vscode, { 'editor.fontFamily': `'${font.family}', monospace` });
    for (const key of Object.keys(original).filter(key => key !== 'editor.fontFamily')) assert.deepEqual(values[key], original[key]);
  }
  assert.equal(values['workbench.colorTheme'], 'Dark Modern');
});

test('repeat install archives older Aster folders instead of leaving them in the profile',()=>{
  const {installAppearance}=require('../lib/appearance-extension');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'aster-stale-')),dir=path.join(home,'.vscode','extensions');
  try{
    fs.mkdirSync(dir,{recursive:true});
    assert.equal(installAppearance(null,dir,source,{isolated:true,log(){}}).success,true);
    const old=path.join(dir,'workstation.aster-appearance-1.0.5');
    fs.mkdirSync(old);fs.writeFileSync(path.join(old,'package.json'),JSON.stringify({publisher:'workstation',name:'aster-appearance',version:'1.0.5'}));
    const result=installAppearance(null,dir,source,{isolated:true,log(){}});
    assert.equal(result.unchanged,true);
    assert.equal(result.archived.length,1);
    assert.equal(fs.existsSync(old),false,'old copy leaves the extensions folder');
    assert.ok(fs.readdirSync(path.join(home,'.vscode-workstation','backups')).some(name=>name.startsWith('extension-stale-')),'old copy is kept in backups');
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});
test('setup registers only the missing Aster families from the bundle, never the ones Windows already has',()=>{
  const {ensureAsterFonts}=require('../lib/font'),calls=[],staged=[];
  const run=(file,args)=>{
    calls.push(args);
    if(args.includes('-Command'))return {status:0,stdout:JSON.stringify(['JetBrains Mono','Fira Code','Segoe UI'])};
    const stage=args[args.indexOf('-Stage')+1];staged.push(fs.readdirSync(stage));return {status:0,stdout:''};
  };
  const result=ensureAsterFonts({platform:'win32',run,log(){}});
  assert.deepEqual(result.installed,fonts.filter(font=>!['JetBrains Mono','Fira Code'].includes(font.family)).map(font=>font.family));
  assert.ok(staged.length>=1&&staged.length<=2,`missing Aster font families are packed into <=2 PowerShell batches (got ${staged.length})`);
  assert.ok(staged.every(batch=>batch.length>=1&&batch.length<=20),'every batch stays within install-font.ps1 20-file limit');
  const allStaged=staged.flat();
  assert.ok(allStaged.length>=fonts.length-2&&allStaged.every(name=>/^Aster-[a-z]+-[0-9a-f]{12}\.ttf$/.test(name)));
  assert.equal(allStaged.some(name=>/Aster-(?:jetbrainsmono|firacode)-/.test(name)),false,'already-installed families must not be re-staged');
  assert.ok(calls.filter(args=>args.includes('-File')).every(args=>args.includes('Bypass')&&args[args.indexOf('-File')+1].endsWith('install-font.ps1')));
  assert.deepEqual(ensureAsterFonts({platform:'linux'}).skipped,true);
  assert.throws(()=>ensureAsterFonts({platform:'win32',run:()=>({status:1,stderr:'denied'}),log(){}}),/Could not list installed fonts/);
});
test('Aster preserves stock VS Code workbench files, even with a saved interface font preference',async()=>{
  const ui=require('../extensions/aster-appearance/ui-style.cjs');
  assert.equal(ui.css({uiFont:false,family:"'JetBrains Mono', monospace"}),ui.HEADER);
  const on=ui.css({uiFont:true,family:"'JetBrains Mono', monospace"});
  assert.match(on,/\.monaco-workbench[^{]*\{ font-family: 'JetBrains Mono', monospace !important; \}/);
  assert.match(on,/:not\(\.codicon\)/,'icon fonts keep their glyphs');assert.match(on,/:not\(\.monaco-editor \*\)/,'the editor keeps its own font settings');
  for(const family of ["x; } body { display:none","a{}",'url(evil)',''])assert.equal(ui.css({uiFont:true,family}),ui.HEADER,'unsafe family is never written: '+family);
  const appRoot=fs.mkdtempSync(path.join(os.tmpdir(),'aster-ui-'));
  try{
    assert.match(ui.write(appRoot,{uiFont:true,family:'Geist Mono'}).skipped,/workbench\.html/,'nothing is written outside a real IDE install');
    fs.mkdirSync(ui.directory(appRoot),{recursive:true});fs.writeFileSync(path.join(ui.directory(appRoot),'workbench.html'),'<html>');
    assert.equal(ui.write(appRoot,{uiFont:true,family:'Geist Mono'}).written,true);
    assert.equal(ui.write(appRoot,{uiFont:true,family:'Geist Mono'}).unchanged,true);
    assert.equal(ui.write(appRoot,{uiFont:false,family:'Geist Mono'}).written,true);
    assert.equal(fs.readFileSync(path.join(ui.directory(appRoot),ui.FILE),'utf8'),ui.HEADER);
    // The note says "within a second" only when the window really loads the addon.
    assert.equal(ui.addonReady(appRoot),false,'stock VS Code has no interface font addon');
    const directory=ui.directory(appRoot),file=path.join(directory,'workbench.html');
    fs.unlinkSync(path.join(directory,ui.FILE));
    const original=fs.readFileSync(file);
    const values={'asterAppearance.uiFont':true,'editor.fontFamily':'Geist Mono'},commands=new Map();
    const webview={asWebviewUri:uri=>uri,onDidReceiveMessage:()=>({dispose(){}})};
    const vscode={env:{appRoot},ConfigurationTarget:{Global:1},ViewColumn:{One:1},Uri:{file:value=>value},
      commands:{registerCommand:(name,fn)=>{commands.set(name,fn);return{dispose(){}};}},
      window:{createWebviewPanel:()=>({webview,onDidDispose:()=>({dispose(){}})}),showErrorMessage:message=>assert.fail(message)},
      workspace:{onDidChangeConfiguration:()=>({dispose(){}}),getConfiguration:()=>({get:key=>values[key],inspect:key=>({globalValue:values[key]}),update:async(key,value)=>{values[key]=value;}})}};
    const module={exports:{}},localRequire=createRequire(path.join(source,'extension.cjs'));
    const load=name=>name==='vscode'?vscode:name==='./profiles.cjs'?{ensureAllProfiles:async()=>({status:'application-scoped'})}
      :name==='./font-service.cjs'?{ensureBundled:async()=>({added:[],failed:[]})}:localRequire(name);
    vm.runInNewContext(fs.readFileSync(path.join(source,'extension.cjs'),'utf8'),{module,exports:module.exports,require:load,setTimeout,clearTimeout,console});
    await module.exports.activate({extensionPath:source,subscriptions:[],globalState:{update:async()=>{}},globalStorageUri:{fsPath:appRoot}});
    commands.get('asterAppearance.open')();
    assert.match(webview.html,/id="uiFont" type="checkbox" hidden/);
    assert.deepEqual(fs.readFileSync(file),original);
    assert.deepEqual(fs.readdirSync(directory),['workbench.html']);
    assert.equal(values['editor.fontFamily'],'Geist Mono');
  }finally{fs.rmSync(appRoot,{recursive:true,force:true});}
});
test('the four starter choices lead both views, and remaining themes retain their brightness order', async t => {
  const contributed = { 'Light Modern': '#ffffff', 'Dark Modern': '#1f1f1f', 'Dark+': '#1e1e1e', 'Light+': '#ffffff', 'Solarized Dark': '#002b36', 'Solarized Light': '#fdf6e3',
    'Quiet Light': '#f5f5f5', 'Visual Studio Dark': '#1e1e1e', 'Visual Studio Light': '#ffffff', Monokai: '#272822' };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-ide-themes-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const [id, background] of Object.entries(contributed)) fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify({ colors: { 'editor.background': background } }));
  const commands = new Map(); let picker;
  const vscode = { ConfigurationTarget: { Global: 1 }, extensions: { all: [{ extensionPath: folder, packageJSON: { contributes: { themes: Object.keys(contributed).map(id => ({ id, label: 'Localized', path: id + '.json' })) } } }] },
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return { dispose() {} }; } },
    window: { createQuickPick: () => picker = { items: [], selectedItems: [], onDidAccept() {}, show() {}, hide() {} }, showErrorMessage: message => assert.fail(message) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => ({ get: () => undefined, inspect: () => ({}), update: async () => {} }) } };
  const module = { exports: {} }, nativeRequire = createRequire(path.join(source, 'extension.cjs'));
  vm.runInNewContext(fs.readFileSync(path.join(source, 'extension.cjs'), 'utf8'), { module, exports: module.exports, console, setTimeout, clearTimeout,
    require: name => name === 'vscode' ? vscode : name === './profiles.cjs' ? { ensureAllProfiles: async () => ({ status: 'application-scoped' }) }
      : name === 'node:fs' ? { readFileSync: () => '{"onboardTheme":false}' }
      : name === './font-service.cjs' ? { installed: async () => ({}), recorded: () => [], ensureBundled: async () => ({ added: [], failed: [] }) } : nativeRequire(name) });
  const options = module.exports.vscodeThemeOptions(vscode.extensions.all);
  assert.deepEqual(Array.from(options, option => option.label), ['Dark+', 'Light+']);
  assert.deepEqual(Array.from(options, option => option.value), ['Dark+', 'Light+'], 'registered theme ids are written');
  assert.ok(options.every(option => option.builtin));
  assert.ok(!options.some(option => /^Visual Studio |^Quiet Light$/.test(option.value)), 'the Aster base themes and Quiet Light are never offered');
  assert.equal(module.exports.vscodeThemeOptions([]).length, 0, 'a theme the IDE does not ship is never offered');
  const swatches = require('../extensions/aster-appearance/swatches.cjs'), { toOklch } = require('../extensions/aster-appearance/color.cjs');
  const gallery = module.exports.themeGallery();
  assert.deepEqual([...new Set(gallery.map(option => option.section))], swatches.SECTIONS.map(item => item.name));
  const names = section => gallery.filter(option => option.section === section).map(option => option.label);
  const bright = value => toOklch(value)[0];
  assert.deepEqual(names(swatches.SECTIONS[0].name), ['Dark Modern', 'Solarized Dark', 'Light Modern', 'Solarized Light']);
  assert.deepEqual(names('Тёмные'), ['GitHub Dark', 'One Dark Obsidian', 'Tokyo Night', 'Dark+', 'Xcode Dark', 'Catppuccin Mocha', 'Noctis',
    'One Dark Carbon', 'Andromeda', 'Bluloco Dark', 'Dracula', 'Darcula', 'One Dark Pro']);
  assert.deepEqual(names('Светлые'), ['Tokyo Night Light', 'Latte Mist', 'Latte Cream', 'Catppuccin Latte', 'One Light', 'Bluloco Light', 'Xcode Light',
    'Flexoki Light', 'IntelliJ Light', 'Light+', 'GitHub Light']);
  for (const section of ['Тёмные', 'Светлые']) {
    const list = gallery.filter(option => option.section === section).map(option => bright(option.swatch.background));
    assert.deepEqual(list, [...list].sort((a, b) => a - b), section + ' goes from the darkest editor background to the brightest');
  }
  assert.ok(gallery.filter(option => !option.featured).every(option => (option.section === 'Светлые') === (option.kind === 'light')));
  await module.exports.activate({ extensionPath: source, subscriptions: [], globalStorageUri: { fsPath: os.tmpdir() }, globalState: { get() {}, update: async () => {} } });
  await commands.get('asterAppearance.selectTheme')();
  // Separators carry a kind; theme rows carry the option they apply.
  assert.deepEqual(picker.items.filter(item => item.kind !== undefined).map(item => item.label), swatches.SECTIONS.map(item => item.name),
    'the quick picker shows the studio sections in the same order');
  assert.deepEqual(picker.items.filter(item => item.option).map(item => item.label), gallery.map(option => option.label), 'in the studio order');
  assert.equal(picker.items.find(item => item.label === 'Dark+').description, 'тема IDE');
});

test('every theme card carries its real colours: Aster palettes and the IDE theme files, with includes and comments', t => {
  const swatches = require('../extensions/aster-appearance/swatches.cjs'), themes = require('../extensions/aster-appearance/themes.cjs');
  for (const theme of themes.THEMES) {
    const swatch = swatches.asterSwatch(theme);
    assert.deepEqual(Object.keys(swatch), [...swatches.KEYS, 'sidebar', 'sidebarText', 'tabs', 'border']);
    for (const [key, value] of Object.entries(swatch)) assert.match(value, /^#[0-9a-f]{6}$/, theme.name + ' ' + key);
    assert.equal(swatch.background, theme.colors['editor.background'].slice(0, 7).toLowerCase());
    assert.equal(swatch.keyword, theme.roles.keyword);
    assert.equal(swatch.function, theme.roles.functionCall);
    assert.equal(swatch.sidebar, theme.colors['sideBar.background'].slice(0, 7).toLowerCase());
    assert.equal(swatch.tabs, theme.colors['editorGroupHeader.tabsBackground'].slice(0, 7).toLowerCase());
  }
  for (const theme of themes.THEMES) {
    const code = swatches.asterCode(theme);
    assert.deepEqual(Object.keys(code), swatches.CODE_ROLES, theme.name + ' previews every code role');
    assert.equal(code.comment, theme.roles.comment);
    assert.equal(code.component, theme.roles.component);
    assert.equal(Object.hasOwn(theme, 'vivid'), false, 'the old calm/vivid grouping is gone');
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-swatch-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.mkdirSync(path.join(folder, 'themes'));
  fs.writeFileSync(path.join(folder, 'themes', 'base.json'), '{\n  // base theme\n  "colors": { "editor.background": "#101010", "editor.foreground": "#EEE", },\n  "tokenColors": [ { "scope": "comment", "settings": { "foreground": "#808080" } }, { "scope": ["keyword", "storage.type"], "settings": { "foreground": "#569CD6" } } ],\n}\n');
  fs.writeFileSync(path.join(folder, 'themes', 'plus.json'), '/* the theme the IDE lists */ { "include": "./base.json", "colors": { "editor.background": "#1e1e1e" },\n "tokenColors": [ { "scope": "entity.name.function, support.function", "settings": { "foreground": "#dcdcaa" } }, { "scope": "string", "settings": { "foreground": "url(evil)" } } ] }');
  const extensions = [{ extensionPath: folder, packageJSON: { contributes: { themes: [{ id: 'Plus', label: 'Plus', path: './themes/plus.json' }, { id: 'Broken', path: './themes/missing.json' }] } } }];
  assert.deepEqual(swatches.builtinSwatch({ value: 'Plus', kind: 'dark' }, extensions),
    { background: '#1e1e1e', foreground: '#eeeeee', keyword: '#569cd6', function: '#dcdcaa', string: '#eeeeee', type: '#eeeeee', comment: require('../extensions/aster-appearance/color.cjs').commentColor('#808080','#1e1e1e'), component: '#5e9ab9' },
    'the own file wins over its include; anything that is not a colour falls back to the text colour; #808080 (4.2:1) is lifted');
  assert.deepEqual(swatches.builtinSwatch({ value: 'Broken', kind: 'light' }, extensions).background, '#ffffff', 'a theme file that cannot be read gets a neutral card');
  // A card shows code colours as the editor draws them: below 4.6:1 they are lifted like the readable rules.
  fs.writeFileSync(path.join(folder, 'themes', 'dim.json'), '{ "colors": { "editor.background": "#002b36", "editor.foreground": "#839496" }, "tokenColors": [ { "scope": "comment", "settings": { "foreground": "#586e75" } } ] }');
  extensions[0].packageJSON.contributes.themes.push({ id: 'Dim', path: './themes/dim.json' });
  const dim = swatches.builtinSwatch({ value: 'Dim', kind: 'dark' }, extensions);
  assert.ok(require('../extensions/aster-appearance/color.cjs').contrast(dim.comment, '#002b36') >= 4.6, 'the card comment is the lifted one');
  assert.equal(dim.comment, swatches.readableRules(swatches.builtinTheme({ value: 'Dim' }, extensions), 'dark')[0].settings.foreground);
  assert.deepEqual(swatches.builtinSwatch({ value: 'Unknown', kind: 'dark' }, []).background, '#1f1f1f');
});

test('no code name stays in the plain text colour in any palette, and plain text reads at 7:1', () => {
  const themes = require('../extensions/aster-appearance/themes.cjs'), { toOklch, contrast } = require('../extensions/aster-appearance/color.cjs');
  for (const theme of themes.THEMES) {
    const fg = theme.colors['editor.foreground'], bg = theme.colors['editor.background'];
    assert.ok(contrast(fg, bg) >= 7, theme.name + ': plain text contrast ' + contrast(fg, bg).toFixed(2));
    for (const role of ['variable', 'variable.readonly', 'property', 'parameter', 'operator', 'function', 'type', 'keyword', 'string', 'number']) {
      const colour = theme.semanticTokenColors[role];
      assert.notEqual(colour.toLowerCase(), fg.toLowerCase(), theme.name + ': ' + role + ' is not plain text');
      assert.ok(toOklch(colour)[1] >= 0.035, theme.name + ': ' + role + ' ' + colour + ' carries a colour, not grey');
    }
    // TextMate rules for the same names follow the semantic colours.
    const rule = scope => theme.tokenColors.slice().reverse().find(item => [].concat(item.scope).includes(scope)).settings.foreground;
    assert.equal(rule('variable.other.readwrite'), theme.semanticTokenColors.variable, theme.name + ': let/var names');
    assert.equal(rule('variable.parameter'), theme.semanticTokenColors.parameter, theme.name + ': parameters');
  }
  // Each dark and light palette carries its own distinct non-grey variable tone (never identical plain text).
  const darkVars = new Set(themes.THEMES.filter(theme => theme.type === 'dark').map(theme => theme.semanticTokenColors.variable));
  const lightVars = new Set(themes.THEMES.filter(theme => theme.type === 'light').map(theme => theme.semanticTokenColors.variable));
  assert.ok(darkVars.size >= 5, 'dark palettes have distinct variable colours: ' + [...darkVars].join(', '));
  assert.ok(lightVars.size >= 4, 'light palettes have distinct variable colours: ' + [...lightVars].join(', '));
});

test('the IDE\'s own themes retain code colours while comments gain colour and readable contrast', t => {
  const swatches = require('../extensions/aster-appearance/swatches.cjs'), { contrast, toOklch } = require('../extensions/aster-appearance/color.cjs');
  // Solarized Dark's own values: background #002b36, comments #586e75 (2.8:1), functions #268bd2 (4.1:1), strings #2aa198 (fine).
  const theme = { colors: { 'editor.background': '#002B36' }, tokenColors: [
    { settings: { foreground: '#839496' } },
    { scope: 'comment', settings: { foreground: '#586E75', fontStyle: 'italic' } },
    { scope: ['entity.name.function', 'support.function'], settings: { foreground: '#268BD2' } },
    { scope: 'string', settings: { foreground: '#2AA198' } },
    { scope: 'storage', settings: { fontStyle: 'bold' } },
  ] };
  const rules = swatches.readableRules(theme, 'dark');
  assert.deepEqual(rules.slice(0,2).map(rule => rule.scope), ['comment', ['entity.name.function', 'support.function']], 'other code changes only for low contrast');
  assert.ok(rules.at(-1).scope.includes('comment.block.documentation'),'documentation comments receive the coloured comment rule');
  assert.ok(contrast(rules.at(-1).settings.foreground, '#002b36')>=5);assert.ok(toOklch(rules.at(-1).settings.foreground)[1]>=.08);
  for (const rule of rules) {
    assert.equal(rule.name, swatches.READABLE_RULE);
    assert.deepEqual(Object.keys(rule.settings), ['foreground'], 'the theme\'s own font style is left to the style rule');
    assert.ok(contrast(rule.settings.foreground, '#002b36') >= 4.6);
  }
  const hue = colour => toOklch(colour)[2];
  assert.ok(Math.abs(hue(rules[1].settings.foreground) - hue('#268bd2')) < 3, 'the lifted colour keeps the theme\'s hue');
  assert.deepEqual(swatches.readableRules(null, 'dark'), []);
});

test('role styles own only their rules: operators stay upright, bold declarations are removed only when Aster set them', () => {
  const { FONT_STYLES, NAME_SEMANTIC } = require('../extensions/aster-appearance/appearance.cjs');
  const roles = FONT_STYLES.filter(style => style.role).map(style => style.value);
  assert.deepEqual(roles, ['comments', 'keywords', 'accent', 'bold-keywords', 'bold-names']);
  const personal = { text: { textMateRules: [{ name: 'mine', scope: 'string', settings: { fontStyle: 'underline' } }] },
    semantic: { rules: { '*': '#abcdef', 'function.declaration': '#123456' } } };
  const owned = result => result.text.textMateRules.filter(rule => rule.name === STYLE_RULE);
  const styleOf = (result, scope) => owned(result).filter(rule => [].concat(rule.scope).includes(scope)).map(rule => rule.settings.fontStyle).at(-1);
  for (const style of roles) {
    const result = styleSettings(personal, style, 'normal');
    assert.deepEqual(result.text.textMateRules.filter(rule => rule.name === 'mine'), personal.text.textMateRules, style + ' keeps personal rules');
    assert.deepEqual(styleSettings(result, style, style), result, style + ' is idempotent');
    assert.equal(owned(result)[0].settings.fontStyle, '', style + ' starts upright, over the theme');
  }
  assert.equal(styleOf(styleSettings({}, 'comments'), 'comment'), 'italic');
  assert.equal(styleOf(styleSettings({}, 'comments'), 'storage.type'), '');
  for (const [style, look] of [['keywords', 'italic'], ['accent', 'italic'], ['bold-keywords', 'bold']]) {
    const result = styleSettings({}, style);
    for (const scope of ['keyword.control', 'storage.type', 'storage.modifier', 'keyword.operator.new']) assert.equal(styleOf(result, scope), look, style + ' ' + scope);
    for (const scope of ['storage.type.function.arrow', 'keyword.operator', 'keyword.operator.comparison', 'keyword.operator.logical'])
      assert.equal(styleOf(result, scope), '', style + ' leaves ' + scope + ' (=> === &&) upright');
  }
  const bold = styleSettings(personal, 'bold-names', 'normal');
  assert.equal(styleOf(bold, 'entity.name.type.class'), 'bold');
  assert.deepEqual(bold.semantic.rules['function.declaration'], { foreground: '#123456', bold: true });
  for (const selector of NAME_SEMANTIC.slice(1)) assert.deepEqual(bold.semantic.rules[selector], { bold: true });
  assert.deepEqual(styleSettings(bold, 'keywords', 'bold-names').semantic.rules, personal.semantic.rules, 'leaving bold-names removes exactly its flags');
  const mine = { semantic: { rules: { 'class.declaration': { bold: true } } } };
  assert.deepEqual(styleSettings(mine, 'normal', 'normal').semantic.rules, mine.semantic.rules, 'a bold flag Aster did not set stays');
  assert.deepEqual(styleSettings({}, true), styleSettings({}, 'italic'), 'the boolean form still means italic');
  assert.throws(() => styleSettings({}, 'oblique'));
});
