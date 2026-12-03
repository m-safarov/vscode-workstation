'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');
const {installAsterFixture}=require('./aster-cli-install.cjs');
const {rendererConnection,waitFor,isolatedHomeEnvironment}=require('./calm-typescript-editor.cjs');
async function run(){
  const vscode=require('vscode'),source=path.resolve(__dirname,'../extensions/aster-appearance');
  const extension=vscode.extensions.getExtension('workstation.aster-appearance');assert.ok(extension);
  await waitFor(()=>extension.isActive,'Aster activates through onStartupFinished');
  await extension.activate();
  const config=vscode.workspace.getConfiguration(undefined,null),themes=require('../extensions/aster-appearance/themes.cjs'),palettes=themes.THEMES;
  const persistedKeys=['workbench.colorTheme','asterAppearance.theme','editor.fontFamily','editor.fontSize','editor.fontWeight','asterAppearance.fontStyle','workbench.settings.applyToAllProfiles','editor.tokenColorCustomizations','editor.semanticTokenColorCustomizations'];
  const previous=process.env.ASTER_EXPECTED_SETTINGS_FILE?JSON.parse(fs.readFileSync(process.env.ASTER_EXPECTED_SETTINGS_FILE)):null;
  if(previous)for(const key of persistedKeys.filter(key=>process.env.ASTER_NAMED_PROFILE!=='1'||(previous['workbench.settings.applyToAllProfiles']||[]).includes(key)))assert.deepEqual(config.inspect(key)?.globalValue,previous[key],'Persisted user setting after restart/project change: '+key);
  const connection=await rendererConnection();
  const picker=await require('./aster-renderer.cjs').connect();
  const result={host:{name:vscode.env.appName,version:vscode.version,platform:process.platform},installed:{id:extension.id,version:extension.packageJSON.version,path:extension.extensionPath},themes:[]};
  result.reopenedWithPriorSettings=!!previous;
  // Console output of the extension host is buffered and lost on a kill;
  // progress markers go to a file so a stalled phase stays diagnosable.
  const progress=(...args)=>{try{fs.appendFileSync(path.join(path.dirname(process.env.WORKSTATION_EDITOR_RESULT),'progress.log'),args.map(String).join(' ')+'\n');}catch{}console.log(...args);};
  const registration=JSON.parse(fs.readFileSync(path.join(path.dirname(extension.extensionPath),'extensions.json'))).find(e=>e.identifier.id==='workstation.aster-appearance');
  assert.equal(registration.metadata.isApplicationScoped,true,'Host officially applies the extension to all profiles');
  result.applicationScoped=true;
  // A theme switch right before a quick input opens can delay its focus;
  // every quick-input step below waits generously before typing into it.
  if(process.env.ASTER_UPGRADE_VERIFIED==='1')result.realCliVersionCycle={from:'0.9.0',to:extension.packageJSON.version,fixture:'0.9.0 is an explicitly synthetic prior-version package of the same code, not a historical product release. Actual CLI registration is checked before installing the current VSIX.'};
  try{
    if (previous) {
      assert.ok(!vscode.window.tabGroups.all.flatMap(group=>group.tabs).some(tab=>tab.label==='Aster Atelier'),'restart does not open the studio unasked');
      const statusClicked=await picker.evaluate("(()=>{const item=Array.from(document.querySelectorAll('.statusbar-item .statusbar-item-label')).find(node=>node.textContent.trim()==='Aster');if(!item)return false;item.click();return true})()");
      assert.equal(statusClicked,true,'the Aster status item opens the studio');
    }
    const studio=await require('./aster-renderer.cjs').connect();
    try {
      let target;
      await waitFor(async()=>{target=await studio.locate();return target;},'safe appearance studio opens');
      const evaluate=expression=>studio.evaluate(expression,target.sessionId,target.contextId);
      await waitFor(async()=>await evaluate('document.querySelectorAll("#gallery .card").length>='+(palettes.length+2)),'studio themes loaded');
      const before=config.get('workbench.colorTheme');
      if (!previous) {
        result.firstRunThemes=await evaluate("Array.from(document.querySelectorAll('#gallery .group:first-child .card .label'),node=>node.textContent)");
        assert.deepEqual(result.firstRunThemes,['Dark Modern','Solarized Dark','Light Modern','Solarized Light']);
        assert.ok(await evaluate("document.querySelector('#themeDemo').getBoundingClientRect().bottom <= document.querySelector('#gallery .card').getBoundingClientRect().top"),'the first screen shows a shared preview before the theme gallery');
        assert.equal(await evaluate("document.querySelectorAll('#themeDemo .sample-file').length"),3,'the preview shows the sample Explorer files');
        const original=await evaluate("getComputedStyle(document.getElementById('tunePreview')).backgroundColor");
        const sample=await evaluate("(()=>{const cards=Array.from(document.querySelectorAll('#gallery .group:first-child .card'));const card=cards.find(button=>getComputedStyle(button.querySelector('.sample')).backgroundColor!==getComputedStyle(document.getElementById('tunePreview')).backgroundColor);if(!card)return null;card.click();return {label:card.querySelector('.label').textContent,background:getComputedStyle(card.querySelector('.sample')).backgroundColor}})()");
        assert.ok(sample,'a starter previews another background');
        assert.equal(await evaluate("getComputedStyle(document.getElementById('tunePreview')).backgroundColor"),sample.background);
        assert.equal(config.get('workbench.colorTheme'),before,'preview has not written the editor theme');
        await studio.screenshot(path.join(path.dirname(process.env.WORKSTATION_EDITOR_RESULT),'aster-first-start.png'));
        await evaluate("document.getElementById('cancelTheme').click()");
        assert.equal(await evaluate("getComputedStyle(document.getElementById('tunePreview')).backgroundColor"),original,'Cancel restores the original preview');
        assert.equal(config.get('workbench.colorTheme'),before,'Cancel leaves the editor theme untouched');
        result.firstRunStudio={automatic:true,previewed:sample.label,cancelPreservedTheme:true};
      }
      result.gallery=await evaluate("({groups:Array.from(document.querySelectorAll('#gallery .group:not([hidden]) h3 .title'),e=>e.textContent),cards:document.querySelectorAll('#gallery .card').length,backgrounds:Array.from(document.querySelectorAll('#gallery .card .sample'),e=>getComputedStyle(e).backgroundColor)})");
      assert.deepEqual(result.gallery.groups,require('../extensions/aster-appearance/swatches.cjs').SECTIONS.map(item=>item.name),'starter and palette sections in order');
      assert.ok(new Set(result.gallery.backgrounds).size>=palettes.length,'every card shows its own background');
      await evaluate("document.querySelector('#gallery .group:not([hidden]) .card[data-value=\"Latte Mist\"]').scrollIntoView({block:'center'})");
      const scrolled=await evaluate('scrollY');
      const livePreview=await evaluate(`(() => {
        const demo = document.querySelector('#themeDemo').getBoundingClientRect();
        const swatch = document.querySelector('#gallery .card[data-value="Latte Mist"]');
        const preview = document.querySelector('#tunePreview');
        const before = getComputedStyle(preview).backgroundColor;
        const expected = getComputedStyle(swatch.querySelector('.sample')).backgroundColor;
        swatch.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        const hovered = getComputedStyle(preview).backgroundColor;
        const label = document.querySelector('#themePreviewLabel').textContent;
        swatch.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
        return { before, expected, hovered, label, after: getComputedStyle(preview).backgroundColor,
          visible: demo.top >= 0 && demo.bottom <= innerHeight };
      })()`);
      assert.ok(scrolled>0&&livePreview.visible,'the preview is still visible beside the scrolled light themes');
      assert.equal(livePreview.hovered,livePreview.expected,'hover renders the light theme on the shared preview');
      assert.match(livePreview.label,/Latte Mist/);
      assert.equal(livePreview.after,livePreview.before,'leaving the card restores the previous theme preview');
      assert.equal(config.get('workbench.colorTheme'),before,'hover leaves the editor setting untouched');
      result.lightThemeHoverPreview=livePreview;
      await evaluate("document.querySelector('#gallery .group:not([hidden]) .card[data-value=\"Latte Mist\"]').click()");
      assert.equal(config.get('workbench.colorTheme'),before,'selecting a card only updates its preview');
      await evaluate("document.getElementById('applyTheme').click()");
      await waitFor(()=>vscode.workspace.getConfiguration().get('asterAppearance.theme')==='Latte Mist','Apply saves the previewed theme');
      await waitFor(async()=>await evaluate("document.querySelector('#gallery .card.applied')?.dataset.value==='Latte Mist'"),'the applied card is marked');
      assert.equal(await evaluate('scrollY'),scrolled,'Applying a theme keeps the scroll position');
      result.themeClickKeepsScroll=true;
    } finally {studio.close();}
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    const fixture=vscode.workspace.workspaceFolders[0].uri;
    const source=vscode.Uri.joinPath(fixture,'theme-colors.tsx');
    fs.writeFileSync(vscode.Uri.joinPath(fixture,'tsconfig.json').fsPath, JSON.stringify({ compilerOptions:{ jsx:'preserve' } }));
    fs.writeFileSync(source.fsPath,'// Aster coloured comment\nexport interface Workspace {\n  name: string;\n  ready: boolean;\n}\nconst message: string = "Aster Atelier";\nfunction render(count: number) {\n  return count + 42;\n}\nfunction About() { return null; }\nconst page = <About />;\n');
    const editor=await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(source));
    progress('[aster-editor] studio flow ok');
    const rgbColor=hex=>'rgb('+[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)).join(', ')+')';
    const background=theme=>rgbColor(theme.colors['editor.background']);
    const {usesDiagnosticHue,toOklch}=require('../extensions/aster-appearance/color.cjs');
    const ordinaryNames=['Workspace','name','message','render','count','About'];
    const renderedNames=()=>connection.evaluate(`(() => [...document.querySelectorAll('.view-line span')]
      .filter(node => !node.children.length && ${JSON.stringify(ordinaryNames)}.includes(node.textContent.trim()))
      .map(node => ({ name: node.textContent.trim(), color: getComputedStyle(node).color })))()`);
    const checkRenderedNames=async theme=>{
      let names;
      await waitFor(async()=>{
        names=await renderedNames();
        return ordinaryNames.every(name=>names.some(item=>item.name===name))&&names.every(({color})=>{
          const hex='#'+(color.match(/\d+/g)||[]).slice(0,3).map(value=>Number(value).toString(16).padStart(2,'0')).join('');
          if(!/^#[0-9a-f]{6}$/.test(hex)||usesDiagnosticHue(hex))return false;
          const [lightness,chroma]=toOklch(hex);
          return chroma>=.045&&lightness<=.925;
        });
      },'ordinary identifiers have distinct colours from diagnostics in '+theme,10000);
      return names;
    };
    const renderedJsx=()=>connection.evaluate(`(() => {
      const line = [...document.querySelectorAll('.view-line')].find(item => item.textContent.replaceAll('\u00a0', ' ').includes('const page = <About'));
      const tag = [...(line?.querySelectorAll('span') || [])].find(node => !node.children.length && node.textContent === 'About');
      return tag ? getComputedStyle(tag).color : null;
    })()`);
    for(const item of palettes){
      const themeStarted=Date.now(),rgb=background(item);
      // Both real ways to switch (Aster 2.0 themes are real IDE themes): the IDE's own
      // theme picker writes workbench.colorTheme, and Aster Studio records the palette,
      // after which Aster selects the matching "Aster <name>" theme itself.
      if(palettes.indexOf(item)%2) await config.update('workbench.colorTheme',themes.themeId(item),vscode.ConfigurationTarget.Global);
      else await config.update('asterAppearance.theme',item.name,vscode.ConfigurationTarget.Global);
      let actual;
      await waitFor(async()=>{actual=await connection.evaluate("getComputedStyle(document.querySelector('.monaco-editor')).backgroundColor");return actual===rgb;},'real renderer theme '+item.name,10000);
      // Aster's debounced settings handler records both keys; the next switch must not race it.
      await waitFor(()=>vscode.workspace.getConfiguration().get('asterAppearance.theme')===item.name&&vscode.workspace.getConfiguration().get('workbench.colorTheme')===themes.themeId(item),'Aster records theme '+item.name,10000);
      const expectedComment='rgb('+[1,3,5].map(i=>parseInt(item.roles.comment.slice(i,i+2),16)).join(', ')+')';
      let comment;
      // Token colours follow the background; the first switch from a dark to a light base theme
      // re-tokenizes the document and took over 10 s once on a slow runner, so it gets 20 s.
      // On a timeout, report what the renderer drew and the scoped settings, not only the label.
      try { await waitFor(async()=>{comment=await connection.evaluate("(()=>{const node=Array.from(document.querySelectorAll('.view-line span')).find(e=>!e.children.length&&e.textContent.includes('Aster')&&e.closest('.view-line').textContent.replaceAll(String.fromCharCode(160),' ').includes('Aster coloured comment'));return node?getComputedStyle(node).color:null})()");return comment===expectedComment;},'real renderer coloured comment '+item.name,20000); }
      catch(error){ throw new Error(error.message+': rendered '+comment+', expected '+expectedComment+', colorTheme '+vscode.workspace.getConfiguration().get('workbench.colorTheme')+', active kind '+vscode.window.activeColorTheme.kind+', tokens '+JSON.stringify(vscode.workspace.getConfiguration().get('editor.tokenColorCustomizations'))); }
      const expectedJsx=rgbColor(item.roles.component);
      await waitFor(async()=>await renderedJsx()===expectedJsx,'real TSX component in '+item.name,10000);
      const ordinary=await checkRenderedNames(item.name);
      if(!previous&&['One Dark Pro','Latte Mist'].includes(item.name)){
        await connection.screenshot(path.join(path.dirname(process.env.WORKSTATION_EDITOR_RESULT),'jsx-'+item.name.toLowerCase().replaceAll(' ','-')+'.png'));
      }
      result.themes.push({name:item.name,expected:rgb,actual,comment,expectedComment,jsx:expectedJsx,ordinary,kind:vscode.window.activeColorTheme.kind,appliedThroughAster:true});
      progress('[aster-editor] theme',item.name,'took',Date.now()-themeStarted,'ms');
    }
    progress('[aster-editor] all',palettes.length,'palettes rendered from the real renderer');
    // The click-only shortcut runs in every host: its own QuickPick proved
    // stable in CI; the freeze came from the native picker, which this test
    // no longer drives.
    const navigationTheme=vscode.workspace.getConfiguration().get('asterAppearance.theme');
    const navigationBackground=await connection.evaluate("getComputedStyle(document.querySelector('.monaco-editor')).backgroundColor");
    const blackBackground=background(themes.find('GitHub Dark'));
    await vscode.commands.executeCommand('asterAppearance.selectTheme');
    await waitFor(async()=>await picker.evaluate("(()=>{const w=document.querySelector('.quick-input-widget');return !!w&&getComputedStyle(w).display!=='none'})()"),'click-only theme picker opens');
    for(const step of [1,2,3])await connection.pressKey('ArrowDown','ArrowDown',40,0);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal(vscode.workspace.getConfiguration().get('asterAppearance.theme'),navigationTheme,'Arrow navigation must not change the theme');
    assert.equal(await connection.evaluate("getComputedStyle(document.querySelector('.monaco-editor')).backgroundColor"),navigationBackground,'Navigation must not even preview another renderer theme');
    await connection.pressKey('Escape','Escape',27,0);
    await waitFor(async()=>await picker.evaluate("getComputedStyle(document.querySelector('.quick-input-widget')).display==='none'"),'Escape closes the theme picker');
    assert.equal(vscode.workspace.getConfiguration().get('asterAppearance.theme'),navigationTheme,'Escape keeps the current theme');
    result.clickOnlyThemePicker={navigationChangesNothing:true,escapeKeepsTheme:true};
    await vscode.commands.executeCommand('asterAppearance.selectTheme');
    await waitFor(async()=>await picker.evaluate("(()=>{const w=document.querySelector('.quick-input-widget'),i=w?.querySelector('input');return !!i&&getComputedStyle(w).display!=='none'&&document.activeElement===i})()"),'theme picker reopens for the click check');
    await connection.pressKey('a','KeyA',65,2);
    await connection.pressKey('Backspace','Backspace',8);
    await picker.call('Input.insertText',{text:'GitHub Dark'});
    let clickRow;
    await waitFor(async()=>{clickRow=await picker.evaluate(`(()=>{const row=Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).find(e=>Array.from(e.querySelectorAll('.label-name')).some(n=>n.textContent==='GitHub Dark'));if(!row)return null;const b=row.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`);return clickRow;},'filtered Aster row appears in the click-only picker');
    for(const type of ['mousePressed','mouseReleased'])await picker.call('Input.dispatchMouseEvent',{type,x:clickRow.x,y:clickRow.y,button:'left',clickCount:1});
    await waitFor(()=>vscode.workspace.getConfiguration().get('asterAppearance.theme')==='GitHub Dark','an actual click commits the picked theme');
    await waitFor(async()=>await connection.evaluate("getComputedStyle(document.querySelector('.monaco-editor')).backgroundColor")===blackBackground,'clicked theme renders in the real renderer',10000);
    await waitFor(async()=>await picker.evaluate("getComputedStyle(document.querySelector('.quick-input-widget')).display==='none'"),'click-only picker closes after the commit');
    await new Promise(resolve=>setTimeout(resolve,400));
    result.clickOnlyThemePicker.clickCommits=true;
    progress('[aster-editor] click-only picker ok');
    await config.update('editor.fontSize',19,vscode.ConfigurationTarget.Global);
    await config.update('editor.fontWeight','600',vscode.ConfigurationTarget.Global);
    let sized;
    await waitFor(async()=>{sized=await connection.evaluate("Array.from(document.querySelectorAll('.view-line span')).filter(e=>!e.children.length&&e.textContent.trim()).map(e=>({text:e.textContent,style:getComputedStyle(e).fontStyle,size:getComputedStyle(e).fontSize,weight:getComputedStyle(e).fontWeight}))");return sized.length&&sized.every(item=>item.size==='19px'&&item.weight==='600');},'real editor glyph size and weight',10000);
    result.normal=sized;
    await vscode.commands.executeCommand('asterAppearance.open');
    const ui=await require('./aster-renderer.cjs').connect();
    try{
      let target;
      await waitFor(async()=>{target=await ui.locate();return target;},'actual installed Aster panel DOM',15000);
      const evaluate=expression=>ui.evaluate(expression,target.sessionId,target.contextId);
      const applyThroughStudio=value=>evaluate(`document.querySelector(${JSON.stringify('#gallery .group:not([hidden]) .card[data-value='+JSON.stringify(value)+']')}).click();document.getElementById('applyTheme').click()`);
      // Apply is ignored while an earlier Apply is still being written.
      const settle=()=>waitFor(async()=>await evaluate("document.body.dataset.busy!=='1'"),'studio finished applying',15000);
      await waitFor(async()=>await evaluate('document.querySelectorAll("#gallery .card").length>='+(palettes.length+2)+' && document.getElementById("font").options.length>='+require('../extensions/aster-appearance/fonts.json').length),'panel state',15000);
      result.panel=await evaluate('({themes:document.querySelectorAll("#gallery .group:not([hidden]) .card").length,fonts:Array.from(document.getElementById("font").options).filter(o=>o.value).length,preview:document.getElementById("preview").textContent})');
      assert.ok(result.panel.themes>=palettes.length+2);assert.equal(result.panel.fonts,require('../extensions/aster-appearance/fonts.json').length);
      const installedStudio = require(path.join(extension.extensionPath, 'extension.cjs'));
      const nativeOptions = installedStudio.nativeThemeOptions();
      assert.deepEqual(nativeOptions.map(option => option.label), ['Dark Modern', 'Solarized Dark', 'Light Modern', 'Solarized Light']);
      for (const option of nativeOptions) assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify('#gallery .group:first-child .card[data-value='+JSON.stringify(option.value)+']:not([hidden])')}).length`), 1, option.value + ' has one starter card');
      for (const option of nativeOptions) {
        await applyThroughStudio(option.value);
        await waitFor(() => vscode.workspace.getConfiguration().get('workbench.colorTheme') === option.value && vscode.window.activeColorTheme.kind === (option.kind === 'light' ? vscode.ColorThemeKind.Light : vscode.ColorThemeKind.Dark), 'native theme actually renders ' + option.value);
        await settle();
      }
      result.nativeThemes = nativeOptions.map(option => option.value);
      const extra = installedStudio.vscodeThemeOptions().filter(option => ['Dark+', 'Light+'].includes(option.label));
      assert.equal(extra.length, 2, 'The extra Dark+ and Light+ themes are available');
      assert.equal(await evaluate("!document.querySelector('#gallery .card[data-value=\"Quiet Light\"]')"), true);
      for (const {value,kind} of extra) {
        await applyThroughStudio(value);
        await waitFor(() => vscode.workspace.getConfiguration().get('workbench.colorTheme') === value && vscode.window.activeColorTheme.kind === (kind === 'light' ? vscode.ColorThemeKind.Light : vscode.ColorThemeKind.Dark), 'VS Code theme actually renders ' + value);
        await settle();
      }
      result.vscodeThemes = extra.map(option => option.value);
      await waitFor(async()=>await evaluate('document.querySelector("header img").complete && document.querySelector("header img").naturalWidth===256'),'real packaged icon loads');
      result.panel.iconLoaded=true;result.panel.fontPreviews=[];
      if(process.env.ASTER_VERIFY_FONT_INSTALL==='1'){
        // Start from a system font so that choosing the first bundled family is a real change.
        await config.update('editor.fontFamily',"Consolas, 'Courier New', monospace",vscode.ConfigurationTarget.Global);
        await config.update('editor.fontWeight','bold',vscode.ConfigurationTarget.Global);
        await waitFor(async()=>await evaluate("document.getElementById('weightValue').textContent.startsWith('700')"),'native bold is shown as real weight 700 in the panel');
      }
      for(const font of require('../extensions/aster-appearance/fonts.json')) {
        await evaluate(`document.getElementById('font').value=${JSON.stringify(font.id)};document.getElementById('font').dispatchEvent(new Event('change',{bubbles:true}));`+(process.env.ASTER_VERIFY_FONT_INSTALL==='1'?"document.getElementById('applyFont').click();":''));
        await settle();
        let preview;
        await waitFor(async()=>{preview=await evaluate(`({family:getComputedStyle(document.getElementById('preview')).fontFamily,loaded:Array.from(document.fonts).filter(f=>f.family===${JSON.stringify('AsterPreview-'+font.id)}&&f.status==='loaded').length,status:document.getElementById('availability').textContent})`);return preview.family.includes(font.family)||(preview.family.includes('AsterPreview-'+font.id)&&preview.loaded>0);},'real font preview '+font.family,15000);
        result.panel.fontPreviews.push({font:font.family,...preview});
        if(process.env.ASTER_VERIFY_FONT_INSTALL==='1') {
          await waitFor(()=>vscode.workspace.getConfiguration().get('editor.fontLigatures')===(font.fontFeatures||true),'font selection enables the verified OpenType features');
          await waitFor(()=>vscode.workspace.getConfiguration().get('editor.fontFamily').includes(font.family),'real font selection applies '+font.family,15000);
          for(const key of require(path.join(extension.extensionPath,'extension.cjs')).FONT_FAMILY_KEYS){
            progress('[aster-editor] font surface',key,font.family);
            await waitFor(()=>String(vscode.workspace.getConfiguration().get(key)).includes(font.family),key+' follows the chosen font '+font.family,15000);
          }
          if(font.id==='jetbrainsmono')await waitFor(()=>vscode.workspace.getConfiguration().get('editor.fontWeight')==='700','font selection finishes writing native bold as weight 700',15000).catch(async error=>{
            throw new Error(error.message+' | fontWeight='+vscode.workspace.getConfiguration().get('editor.fontWeight')+' | panel='+await evaluate("document.getElementById('message').textContent+' applyDisabled='+document.getElementById('applyFont').disabled"));
          });
          await vscode.window.showTextDocument(editor.document,vscode.ViewColumn.Two);
          await ui.call('DOM.enable');await ui.call('CSS.enable');await ui.call('DOM.getDocument',{depth:-1,pierce:true});
          let platformFonts;
          await waitFor(async()=>{
            const node=await ui.call('Runtime.evaluate',{expression:"Array.from(document.querySelectorAll('.view-line span')).find(e=>!e.children.length&&e.textContent.includes('Aster'))"});
            if(!node.result.objectId)return false;
            const {nodeId}=await ui.call('DOM.requestNode',{objectId:node.result.objectId});
            if(!nodeId)return false;
            platformFonts=(await ui.call('CSS.getPlatformFontsForNode',{nodeId})).fonts;
            return platformFonts.some(face=>face.glyphCount>0&&face.familyName.toLowerCase().replace(/[^a-z0-9]/g,'').startsWith(font.family.toLowerCase().replace(/[^a-z0-9]/g,'')));
          },'actual rendered editor font glyphs '+font.family,15000);
          result.panel.fontPreviews.at(-1).actualEditorFonts=platformFonts;
          await vscode.commands.executeCommand('asterAppearance.open');
        }
      }
      await vscode.window.showTextDocument(editor.document,vscode.ViewColumn.Two);
      await vscode.commands.executeCommand('asterAppearance.open');
      result.panel.fontControls=[];
      // The italic check runs on the IDE's own dark theme: a VS Code theme such
      // as Quiet Light styles some scopes itself, which outranks a global rule.
      const darkModern = nativeOptions[0].value;
      await applyThroughStudio(darkModern);
      await waitFor(() => vscode.workspace.getConfiguration().get('workbench.colorTheme') === darkModern, 'Dark Modern is back for the italic check');
      await settle();
      // The weight and italic checks run on JetBrains Mono, which has 100 to 800.
      await evaluate("document.getElementById('font').value='jetbrainsmono';document.getElementById('font').dispatchEvent(new Event('change',{bubbles:true}))");
      // A style never changes the weight; the weight steps with − and +.
      // Every token is checked, so only whole-code styles run here; role styles
      // (bold keywords, italic comments) are covered by the rule tests.
      for(const values of [{size:17,weight:400,style:'italic'},{size:19,weight:600,style:'normal'},{size:18,weight:300,style:'normal'},{size:18,weight:700,style:'italic'}]) {
        const slant=require('../extensions/aster-appearance/appearance.cjs').FONT_STYLES.find(style=>style.value===values.style).italic?'italic':'normal';
        await evaluate(`(()=>{const values=${JSON.stringify(values)};for(const id of ['size','style']){const input=document.getElementById(id);input.value=values[id];input.dispatchEvent(new Event('input',{bubbles:true}));}
          for(let i=0;i<20;i++){const now=parseInt(document.getElementById('weightValue').textContent,10);if(now===values.weight)break;document.getElementById(now<values.weight?'weightUp':'weightDown').click();}
          document.getElementById('applyFont').click();})()`);
        await settle();
        await waitFor(()=>{const current=vscode.workspace.getConfiguration();return current.get('editor.fontSize')===values.size&&current.get('editor.fontWeight')===String(values.weight)&&current.get('asterAppearance.fontStyle')===values.style;},'panel controls update native settings');
        let actual;
        await waitFor(async()=>{actual=await connection.evaluate("Array.from(document.querySelectorAll('.view-line span')).filter(e=>!e.children.length&&e.textContent.trim()).map(e=>({style:getComputedStyle(e).fontStyle,size:getComputedStyle(e).fontSize,weight:getComputedStyle(e).fontWeight}))");return actual.length&&actual.every(token=>token.size===values.size+'px'&&token.weight===String(values.weight)&&token.style===slant);},'panel Apply changes actual rendered code, including italic');
        await waitFor(async()=>await evaluate(`getComputedStyle(document.getElementById('preview')).fontStyle===${JSON.stringify(slant)}`),'preview style matches selection');
        result.panel.fontControls.push({requested:values,actual});
      }
      const languageId=editor.document.languageId;
      const languageKey=`[${languageId}]`;
      const workspaceLanguage=vscode.workspace.getConfiguration().inspect(languageKey)?.workspaceValue;
      await vscode.workspace.getConfiguration().update(languageKey,{...workspaceLanguage,'editor.fontSize':23},vscode.ConfigurationTarget.Workspace);
      try{
        await evaluate("document.getElementById('size').value=21;document.getElementById('size').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('applyFont').click();");
        await settle();
        await waitFor(async()=>await evaluate("document.getElementById('message').textContent.includes('перекрывает: editor.fontSize')"),'language override is reported instead of false application');
        assert.equal(vscode.workspace.getConfiguration(undefined,{uri:editor.document.uri,languageId}).get('editor.fontSize'),23);
        assert.equal(vscode.workspace.getConfiguration().inspect('editor.fontSize').globalValue,21);
        result.panel.languageOverridePreservedAndReported=true;
      }finally{await vscode.workspace.getConfiguration().update(languageKey,workspaceLanguage,vscode.ConfigurationTarget.Workspace);}
      await evaluate("document.getElementById('size').value=19;document.getElementById('size').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('applyFont').click();");
      await settle();
      await waitFor(()=>vscode.workspace.getConfiguration().get('editor.fontSize')===19,'restored disposable fixture global size');
      const loadedAddon = await connection.evaluate("!!document.getElementById('workstation-ui-fixed')&&!!document.getElementById('workstation-ui-live')");
      if (loadedAddon) {
        const workbenchFont=()=>connection.evaluate("getComputedStyle(document.querySelector('.monaco-workbench')).fontFamily");
        const nativeFont=await workbenchFont();
        assert.ok(!/jetbrains mono/i.test(nativeFont),'the interface starts in the IDE font: '+nativeFont);
        const toggle=async on=>{await evaluate(`(()=>{const box=document.getElementById('uiFont');box.checked=${on};box.dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('applyFont').click();})()`);await settle();};
        let started=Date.now();
        await toggle(true);
        await waitFor(async()=>/jetbrains mono/i.test(await workbenchFont()),'the whole interface follows the font without a restart',8000);
        const appliedMs=Date.now()-started,note=await evaluate("document.getElementById('message').textContent");
        assert.match(note,/через секунду/,'the studio says the interface changes now: '+note);
        started=Date.now();
        await toggle(false);
        await waitFor(async()=>await workbenchFont()===nativeFont,'unchecking brings the IDE font back without a restart',8000);
        result.interfaceFont={addonLoaded:true,nativeFont,appliedMs,revertedMs:Date.now()-started,note};
        result.corruptInstallNotice=await connection.evaluate("/corrupt/i.test(document.querySelector('.notifications-toasts')?.textContent||'')");
        assert.equal(result.corruptInstallNotice,false,'the IDE accepts the patched workbench without a corrupt-installation notice');
        progress('[aster-editor] interface font applied live in',appliedMs,'ms');
      } else assert.equal(await evaluate("document.getElementById('uiFont').hidden"),true,'a stock VS Code window only offers the native font controls');
      await ui.call('Emulation.setDeviceMetricsOverride',{width:1920,height:1200,deviceScaleFactor:1,mobile:false});
      await vscode.commands.executeCommand('workbench.action.closeSidebar');
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
      await vscode.commands.executeCommand('workbench.action.evenEditorWidths');
      result.panel.captureStates=[];
      for(const [kind,theme] of [['light','GitHub Light'],['dark','One Dark Pro']]) {
        await applyThroughStudio(theme);
        await settle();
        await waitFor(()=>vscode.workspace.getConfiguration().get('asterAppearance.theme')===theme,'screenshot theme changes actual editor settings');
        await waitFor(async()=>await evaluate(`document.querySelector('#gallery .card.applied')?.dataset.value===${JSON.stringify(theme)}`),'screenshot selector reflects the actual applied theme');
        await evaluate("document.getElementById('preview').scrollIntoView({block:'center'})");
        await ui.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const state=await evaluate(`(()=>{const r=document.getElementById('preview').getBoundingClientRect();return{theme:document.querySelector('#gallery .card.applied')?.dataset.value,font:document.getElementById('font').value,size:document.getElementById('size').value,weight:parseInt(document.getElementById('weightValue').textContent,10),style:document.getElementById('style').value,previewVisible:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth}})()`);
        assert.equal(state.previewVisible,true,'Screenshot includes the entire real font preview');
        assert.equal(state.theme,theme);result.panel.captureStates.push({kind,...state});
        await ui.screenshot(path.join(path.dirname(process.env.WORKSTATION_EDITOR_RESULT),'aster-'+kind+'.png'));
      }
      result.panel.selectorChangesActualSettings=true;
    }finally{ui.close();}
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await vscode.window.showTextDocument(editor.document);
    const swatches=require('../extensions/aster-appearance/swatches.cjs');
    const options=require(path.join(extension.extensionPath,'extension.cjs')).nativeThemeOptions();
    result.nativeJsx=[];
    for(const option of options){
      await vscode.workspace.getConfiguration().update('workbench.colorTheme',option.value,vscode.ConfigurationTarget.Global);
      const expected=rgbColor(swatches.builtinSwatch(option,vscode.extensions.all).component);
      await waitFor(async()=>await renderedJsx()===expected,'native TSX component in '+option.value,10000);
      result.nativeJsx.push({theme:option.value,color:expected,ordinary:await checkRenderedNames(option.value)});
    }
    await vscode.workspace.getConfiguration().update('workbench.colorTheme','Aster One Dark Pro',vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('extension.open','workstation.aster-appearance');
    const details=await require('./aster-renderer.cjs').connect();
    try{
      await waitFor(async()=>await details.evaluate(`document.body.innerText.includes('Aster Atelier') && document.body.innerText.includes(${JSON.stringify(extension.packageJSON.description)}) && Array.from(document.images).some(image=>image.src.includes('workstation.aster-appearance')&&image.complete&&image.naturalWidth===256)`),'actual extension page name, description and packaged icon');
      let target;
      await waitFor(async()=>{target=await details.locate("document.body.innerText.includes('Источники палитр')");return target;},'actual installed extension Details markdown');
      const content=await details.evaluate('document.body.innerText',target.sessionId,target.contextId);
      for (const name of ['Dark Modern', 'Solarized Dark', 'Light Modern', 'Solarized Light']) assert.ok(content.includes(name), 'installed offline guide names ' + name);
      for(const item of palettes)assert.ok(content.includes(item.name),'Details theme '+item.name);
      for(const font of require('../extensions/aster-appearance/fonts.json'))assert.ok(content.includes(font.family.replace(/ Var$/,'')),'Details font '+font.family);
      result.extensionDetails={nameDescriptionIconVerified:true,themesListed:palettes.length,fontsListed:require('../extensions/aster-appearance/fonts.json').length,
        previewingThemeButton:await details.evaluate("!!document.querySelector('.extension-editor .action-label.theme:not(.disabled)')")};
      assert.equal(result.extensionDetails.previewingThemeButton,(extension.packageJSON.contributes.themes||[]).length>0,'Aster 2.0 themes are real IDE themes, so the IDE offers its Set Color Theme button');
      await details.screenshot(path.join(path.dirname(process.env.WORKSTATION_EDITOR_RESULT),'aster-details.png'));
    }finally{details.close();}
    result.scope='Real VS Code renderer and installed package. OS font installation and restart are separate acceptance checks.';
    fs.writeFileSync(process.env.WORKSTATION_EDITOR_RESULT,JSON.stringify(result,null,2));
  }finally{
    result.savedSettings=Object.fromEntries(persistedKeys.map(key=>[key,vscode.workspace.getConfiguration(undefined,null).inspect(key)?.globalValue]));
    fs.writeFileSync(process.env.WORKSTATION_EDITOR_RESULT,JSON.stringify(result,null,2));connection.close();picker.close();
  }
}
async function launch(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'aster-editor-')),user=path.join(base,'user'),extensions=path.join(base,'extensions'),workspace=path.join(base,'workspace');
  fs.mkdirSync(path.join(user,'User'),{recursive:true});fs.mkdirSync(workspace);fs.mkdirSync(extensions);
  fs.writeFileSync(path.join(user,'User/settings.json'),JSON.stringify({'workbench.startupEditor':'none','chat.disableAIFeatures':true,'update.mode':'none','extensions.autoUpdate':false,'telemetry.telemetryLevel':'off','security.workspace.trust.enabled':false}));
  const executable=process.env.WORKSTATION_VSCODE_PATH||'code',env={...process.env,...isolatedHomeEnvironment(base),WORKSTATION_EDITOR_RESULT:path.join(base,'result.json'),XDG_CACHE_HOME:path.join(base,'cache'),XDG_CONFIG_HOME:path.join(base,'config'),XDG_DATA_HOME:path.join(base,'data')};
  const workstationProfile=path.join(base,'profile','.vscode-workstation','config','workstation-setup','editor-profile.json');
  fs.mkdirSync(path.dirname(workstationProfile),{recursive:true});
  fs.writeFileSync(workstationProfile,JSON.stringify({onboardTheme:true}));
  if(process.platform==='win32') for(const directory of [env.APPDATA,env.LOCALAPPDATA]) fs.mkdirSync(directory,{recursive:true});
  if(process.env.ASTER_VERIFY_FONT_INSTALL==='1') {
    assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
    const service=require('../extensions/aster-appearance/font-service.cjs'),fonts=require('../extensions/aster-appearance/fonts.json'),fontReport=[];
    const before=await service.installed(fonts);
    const storage=path.join(base,'font-downloads');fs.mkdirSync(storage);
    let recoveredFont;
    const recoveryFont=fonts.find(font=>font.id==='jetbrainsmono');
    if(!before[recoveryFont.id]){
      const payload=recoveryFont.files.find(item=>item.file.endsWith('.ttf')&&!item.italic);
      const filename='Aster-'+recoveryFont.id+'-'+payload.sha256.slice(0,12)+'.ttf';
      const directory=path.join(process.env.LOCALAPPDATA,'Microsoft/Windows/Fonts');fs.mkdirSync(directory,{recursive:true});
      const cached=path.join(directory,filename);fs.copyFileSync(path.resolve(__dirname,'../extensions/aster-appearance',payload.file),cached,fs.constants.COPYFILE_EXCL);
      const stage=path.join(base,'failed-font-install');fs.mkdirSync(stage);fs.copyFileSync(cached,path.join(stage,filename));fs.writeFileSync(path.join(stage,'Aster-zz-invalid.ttf'),'not a font');
      const failure=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../extensions/aster-appearance/install-font.ps1'),'-Stage',stage],{encoding:'utf8',windowsHide:true,timeout:60000});
      assert.notEqual(failure.status,0,'Invalid second font must fail, never pretend success');
      assert.match(failure.stderr,/AddFontFile|Invalid font payload|not a valid|Parameter is not valid/i,'The failure must reach the invalid second font, not an unrelated installation error:\n'+failure.stdout+'\n'+failure.stderr);
      assert.deepEqual(fs.readFileSync(cached),fs.readFileSync(path.resolve(__dirname,'../extensions/aster-appearance',payload.file)),'Rollback retains the pre-existing verified font file');
      const registryCommand=String.raw`$ErrorActionPreference='Stop'; $p=(Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts').PSObject.Properties['${path.basename(filename,'.ttf')} (TrueType)']; if($null -ne $p){exit 1}`;
      const registry=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',registryCommand],{encoding:'utf8',windowsHide:true,timeout:60000});
      assert.equal(registry.status,0,'Rollback removes only its newly created font registration: '+registry.stderr);
      recoveredFont=recoveryFont.id;
    }
    try{
      for(const font of fonts){
        if(!before[font.id])await service.install(path.resolve(__dirname,'../extensions/aster-appearance'),font,storage);
        const available=(await service.installed([font]))[font.id];assert.equal(available,true,font.family+' not registered by Windows');
        fontReport.push({family:font.family,alreadyInstalled:before[font.id],downloadedAndInstalled:!before[font.id],osReportsInstalled:available,verifiedInterruptedRegistrationRecovery:font.id===recoveredFont});
      }
    }finally{
      fs.writeFileSync(path.join(base,'font-install.json'),JSON.stringify(fontReport,null,2));
      if(process.env.ASTER_ARTIFACT_DIRECTORY){fs.mkdirSync(process.env.ASTER_ARTIFACT_DIRECTORY,{recursive:true});fs.copyFileSync(path.join(base,'font-install.json'),path.join(process.env.ASTER_ARTIFACT_DIRECTORY,'font-install.json'));}
    }
  }
  const cliArgs=/\.exe$/i.test(executable)?[path.join(require('../lib/install-paths').productDirectory(path.dirname(executable)),'out','cli.js')]:[];
  const expectedPackage=require('../extensions/aster-appearance/package.json'),pin=require('../extensions/aster-appearance/manifest.json');
  const artifact=path.resolve(__dirname,'../extensions/aster-appearance/aster-appearance-'+expectedPackage.version+'.vsix');
  const install=(file,expectedPin,expected)=>installAsterFixture({executable,cliArgs,userDataDir:user,extensionsDir:extensions,artifact:file,pin:expectedPin,expectedPackage:expected,env,log:console.log});
  install(artifact,pin,expectedPackage);
  const driver=path.join(base,'driver');fs.mkdirSync(driver);fs.writeFileSync(path.join(driver,'package.json'),JSON.stringify({name:'aster-test-driver',publisher:'workstation',version:'1.0.0',engines:{vscode:'^1.107.0'}}));
  let display;
  try{
    if(process.platform==='linux'&&!env.DISPLAY){const n=400+process.pid%10000;env.DISPLAY=':'+n;display=spawn(process.env.WORKSTATION_XVFB_PATH||'Xvfb',[env.DISPLAY,'-screen','0','1440x1000x24','-nolisten','tcp','-ac'],{env,stdio:'ignore'});await waitFor(()=>fs.existsSync('/tmp/.X11-unix/X'+n),'Xvfb',5000);}
    for(const phase of ['fresh','restart-new-project','named-profile']) {
    // A closing Electron child can briefly retain its debugging socket.
    // Every launch needs a new port, never the prior renderer's connection.
    const server=require('node:net').createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));env.WORKSTATION_EDITOR_CDP_PORT=String(server.address().port);await new Promise(resolve=>server.close(resolve));
    let folder=workspace;
    if(phase!=='fresh') {
      const first=JSON.parse(fs.readFileSync(env.WORKSTATION_EDITOR_RESULT));
      const expected=path.join(base,'expected-settings.json');fs.writeFileSync(expected,JSON.stringify(first.savedSettings));env.ASTER_EXPECTED_SETTINGS_FILE=expected;
      folder=path.join(base,'Different project with spaces '+phase);fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'existing.ts'),'export const existingProject = true;\n');
      if(phase==='named-profile') fs.writeFileSync(workstationProfile,JSON.stringify({onboardTheme:false}));
      if(phase==='restart-new-project') {
        const older=require('../scripts/package-aster.cjs').build({version:'0.9.0'}),fixture=path.join(base,'aster-fixture-0.9.0.vsix');fs.writeFileSync(fixture,older.bytes);
        install(fixture,older.pin,{...expectedPackage,version:'0.9.0'});
        let registered;
        require('../lib/verified-extension-install').runVerifiedInstall(() => {
          registered=spawnSync(executable,[...cliArgs,'--no-sandbox','--user-data-dir='+user,'--extensions-dir='+extensions,'--list-extensions','--show-versions'],{env:{...env,...(cliArgs.length?{ELECTRON_RUN_AS_NODE:'1'}:{})},encoding:'utf8',timeout:60000});
          return registered;
        }, () => registered.stdout.split(/\r?\n/).some(line=>line.trim()==='workstation.aster-appearance@0.9.0'));
        env.ASTER_UPGRADE_VERIFIED='1';
      }
      install(artifact,pin,expectedPackage);
    }
    env.ASTER_NAMED_PROFILE=phase==='named-profile'?'1':'0';
    const child=spawn(executable,['--no-sandbox','--disable-gpu','--disable-workspace-trust','--skip-welcome','--skip-release-notes','--user-data-dir='+user,'--extensions-dir='+extensions,'--extensionDevelopmentPath='+driver,'--extensionTestsPath='+__filename,'--remote-debugging-port='+env.WORKSTATION_EDITOR_CDP_PORT,'--remote-debugging-address=127.0.0.1',...(phase==='named-profile'?['--profile','Aster Separate Profile']:[]),folder],{env,stdio:['ignore','pipe','pipe']});
    let log='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
    let code=0,phaseError;
    try{code=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(new Error('Editor timeout: '+log.slice(-8000)));},300000);child.on('exit',exitCode=>{clearTimeout(timer);resolve(exitCode);});child.on('error',reject);});}
    catch(error){phaseError=error;code=-1;}
    fs.writeFileSync(path.join(base,'editor.log'),log);
    // A frozen or crashed extension host explains itself only in its own log
    // under the user-data dir; stdout stops the moment the host stops.
    try{const logsRoot=path.join(user,'logs');for(const session of fs.readdirSync(logsRoot).sort().reverse().slice(0,2)){const windowDirs=fs.readdirSync(path.join(logsRoot,session)).filter(name=>name.startsWith('window'));for(const windowDir of windowDirs){const exthostLog=path.join(logsRoot,session,windowDir,'exthost','exthost.log');if(fs.existsSync(exthostLog))fs.copyFileSync(exthostLog,path.join(base,'exthost-'+session+'-'+windowDir+'.log'));}}}catch{}
    const phaseArtifacts=['result.json','editor.log','progress.log','aster-first-start.png','aster-light.png','aster-dark.png','aster-details.png',
      'jsx-one-dark-pro.png','jsx-latte-mist.png'];
    try{for(const name of fs.readdirSync(base))if(/^exthost-.*\.log$/.test(name))phaseArtifacts.push(name);}catch{}
    if(process.env.ASTER_ARTIFACT_DIRECTORY){fs.mkdirSync(process.env.ASTER_ARTIFACT_DIRECTORY,{recursive:true});for(const name of phaseArtifacts)if(fs.existsSync(path.join(base,name)))fs.copyFileSync(path.join(base,name),path.join(process.env.ASTER_ARTIFACT_DIRECTORY,name));}
    if(phaseError)throw phaseError;
    assert.equal(code,0,log.slice(-8000));assert.ok(fs.existsSync(env.WORKSTATION_EDITOR_RESULT),'No actual editor result');
    fs.copyFileSync(env.WORKSTATION_EDITOR_RESULT,path.join(base,'result-'+phase+'.json'));
    if(process.env.ASTER_ARTIFACT_DIRECTORY)fs.copyFileSync(env.WORKSTATION_EDITOR_RESULT,path.join(process.env.ASTER_ARTIFACT_DIRECTORY,'result-'+phase+'.json'));
    const result=JSON.parse(fs.readFileSync(env.WORKSTATION_EDITOR_RESULT,'utf8'));
    console.log(`${phase}: VS Code ${result.host.version}, ${result.themes.length} Aster palettes, ${result.nativeThemes.length} starter themes, ${result.panel.fontPreviews.length} font previews. Evidence: ${path.join(base,'result-'+phase+'.json')}`);
    }
  }finally{display?.kill();console.log('Artifacts retained: '+base);}
}
module.exports={run};
if(require.main===module)launch().catch(error=>{console.error(error);process.exitCode=1;});
