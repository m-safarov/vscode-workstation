'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const { zipEntries: zip, zipEntriesAsync } = require('./vsix-zip.cjs');
const root=path.resolve(__dirname,'../extensions/aster-appearance');
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function collectEntries(options={}) {
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json')));
  if(options.version!==undefined){if(!/^\d+\.\d+\.\d+$/.test(options.version))throw new Error('Invalid fixture package version');pkg.version=options.version;}
  const files=['package.json','package.nls.json','package.nls.ru.json','extension.cjs','studio.cjs','appearance.cjs','themes.cjs','palettes.cjs','color.cjs','ui-style.cjs','swatches.cjs','font-service.cjs','profiles.cjs','fonts.json','install-font.ps1','THEMES.md','panel.css','panel.js','icon.png','icon.svg','README.md',...fs.readdirSync(path.join(root,'themes')).map(f=>'themes/'+f),...JSON.parse(fs.readFileSync(path.join(root,'fonts.json'))).flatMap(font=>font.files.map(f=>f.file))];
  const nls=JSON.parse(fs.readFileSync(path.join(root,'package.nls.json'),'utf8')),text=value=>String(value).replace(/^%(.+)%$/,(match,key)=>nls[key]??match);
  const contentTypes='<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+[['json','application/json'],['png','image/png'],['svg','image/svg+xml'],['cjs','application/javascript'],['js','application/javascript'],['css','text/css'],['md','text/markdown'],['txt','text/plain'],['ttf','font/ttf'],['ps1','text/plain'],['pb','text/plain'],['vsixmanifest','text/xml']].map(([ext,type])=>`<Default Extension="${ext}" ContentType="${type}"/>`).join('')+'</Types>';
  const xml=`<?xml version="1.0"?><PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}"/><DisplayName>Aster Atelier</DisplayName><Description xml:space="preserve">${text(pkg.description).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</Description><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}"/></Properties></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true"/></Assets></PackageManifest>`;
  const entries=[['[Content_Types].xml',Buffer.from(contentTypes)],['extension.vsixmanifest',Buffer.from(xml)],...files.map(file=>['extension/'+file,file==='package.json'&&options.version!==undefined?Buffer.from(JSON.stringify(pkg,null,2)+'\n'):fs.readFileSync(path.join(root,file))]),['extension/LICENSE.txt',fs.readFileSync(path.resolve(root,'../../LICENSE'))]];
  return { pkg, entries, file: path.join(root,`aster-appearance-${pkg.version}.vsix`) };
}
function finalize(pkg,entries,file,bytes) {
  const pin={id:pkg.publisher+'.'+pkg.name,version:pkg.version,vsixSha256:digest(bytes),files:Object.fromEntries(entries.filter(([name])=>name.startsWith('extension/')).map(([name,content])=>[name.slice(10),digest(content)]))};
  return{file,bytes,pin};
}
function build(options={}) {
  const { pkg, entries, file } = collectEntries(options);
  return finalize(pkg, entries, file, zip(entries));
}
async function buildAsync(options={}) {
  const { pkg, entries, file } = collectEntries(options);
  return finalize(pkg, entries, file, await zipEntriesAsync(entries));
}
if(require.main===module){buildAsync().then(result=>{fs.writeFileSync(result.file,result.bytes);fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(result.pin,null,2)+'\n');console.log(result.file);}).catch(error=>{console.error(error);process.exitCode=1;});}
module.exports={build,buildAsync,zip};
