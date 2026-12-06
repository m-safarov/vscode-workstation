'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFile} = require('node:child_process');
const run = (file,args) => new Promise((resolve,reject)=>execFile(file,args,{windowsHide:true,timeout:60000,maxBuffer:2*1024*1024},
  (error,stdout,stderr)=>error?reject(new Error(error.killed?path.basename(file)+' не ответил за 60 секунд.':fontError(stderr||error.message))):resolve(stdout)));
let cachedPowerShell = null;
function windowsPowerShell() {
  if (cachedPowerShell !== null) return cachedPowerShell;
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  cachedPowerShell = fs.existsSync(full) ? full : 'powershell.exe';
  return cachedPowerShell;
}
// What Windows or the registration script reported, in plain Russian.
const ERRORS = [
  [/UnauthorizedAccess|PSSecurityException|Execution_Policies|cannot be loaded because running scripts is disabled/i, 'Windows запретил скрипт установки шрифта (политика выполнения скриптов).'],
  [/Existing font differs|Existing registry entry differs/, 'В Windows уже есть другой файл шрифта с тем же именем; он оставлен как есть.'],
  [/Windows font registration failed|Invalid font payload|Invalid staged font set/, 'Windows не смог зарегистрировать файл шрифта.'],
];
const fontError = message => ERRORS.find(([pattern])=>pattern.test(message))?.[1] || message;
const hash = bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
// Every family name the font files carry (name IDs 1 and 16), so a system that
// lists the legacy family name still counts as having the font.
const familyNames = font => [...new Set([font.family,...font.files.flatMap(file=>file.families||[])].map(name=>name.toLowerCase()))];
async function installed(fonts) {
  let names;
  if (process.platform==='win32') {
    names = await run(windowsPowerShell(),['-NoProfile','-NonInteractive','-Command',"[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; $f=New-Object System.Drawing.Text.InstalledFontCollection; $f.Families.Name | ConvertTo-Json -Compress"]);
    names = [].concat(JSON.parse(names.replace(/^﻿/,'')));
  } else if (process.platform==='linux') names = (await run('fc-list',['--format','%{family}\n'])).split(/[\n,]/);
  else if (process.platform==='darwin') {
    const report=JSON.parse(await run('/usr/sbin/system_profiler',['SPFontsDataType','-json']));
    names=(report.SPFontsDataType||[]).flatMap(group=>[group.family,group._name,group.full_name,group.typefaces].flatMap(value=>typeof value==='string'?[value]:Array.isArray(value)?value.flatMap(item=>[item.family,item.full_name,item._name]):[])).filter(Boolean);
  }
  else throw new Error('Проверка шрифтов недоступна в этой операционной системе.');
  const found = new Set(names.map(name=>String(name).trim().toLowerCase()));
  return Object.fromEntries(fonts.map(font=>[font.id,familyNames(font).some(name=>found.has(name))]));
}
// Fonts ship inside the extension; installation copies the pinned bundled
// files for the current OS user, so nothing is downloaded.
function stageBundled(root,font,stage) {
  const staged=[];
  for (const item of font.files.filter(item=>item.file.endsWith('.ttf'))) {
    const bytes=fs.readFileSync(path.join(root,item.file));
    if (hash(bytes)!==item.sha256) throw new Error('Файл шрифта в расширении повреждён (SHA-256 не совпадает): '+item.file);
    const file=path.join(stage,'Aster-'+font.id+'-'+item.sha256.slice(0,12)+'.ttf');
    fs.writeFileSync(file,bytes,{flag:'wx'}); staged.push(file);
  }
  return staged;
}
async function stageBundledAsync(root,font,stage) {
  const ttfFiles = font.files.filter(item=>item.file.endsWith('.ttf'));
  const staged = await Promise.all(ttfFiles.map(async item => {
    const bytes = await fs.promises.readFile(path.join(root, item.file));
    if (hash(bytes) !== item.sha256) throw new Error('Файл шрифта в расширении повреждён (SHA-256 не совпадает): ' + item.file);
    const file = path.join(stage, 'Aster-' + font.id + '-' + item.sha256.slice(0, 12) + '.ttf');
    await fs.promises.writeFile(file, bytes, { flag: 'wx' });
    return file;
  }));
  return staged;
}
async function copyForUser(staged) {
  const target=process.platform==='linux'?path.join(os.homedir(),'.local/share/fonts'):path.join(os.homedir(),'Library/Fonts');
  await fs.promises.mkdir(target,{recursive:true});
  const created=[];
  try {
    for (const file of staged) {
      const destination=path.join(target,path.basename(file));
      try {
        await fs.promises.copyFile(file,destination,fs.constants.COPYFILE_EXCL);
        created.push(destination);
      } catch (copyError) {
        if (copyError.code !== 'EEXIST') throw copyError;
        const [srcBytes, dstBytes] = await Promise.all([fs.promises.readFile(file), fs.promises.readFile(destination)]);
        if (hash(srcBytes) !== hash(dstBytes)) throw new Error('В системе уже есть другой файл шрифта с тем же именем; он оставлен как есть: '+destination);
      }
    }
    if(process.platform==='linux') await run('fc-cache',['-f',target]);
  } catch(error) { for(const file of created) await fs.promises.unlink(file).catch(()=>{}); throw error; }
}
// Registers one family for the current OS user. The registration script's exit
// code is the proof; `visible` says whether font detection already lists it.
async function register(root,font,storage) {
  await fs.promises.mkdir(storage,{recursive:true});
  const stage = await fs.promises.mkdtemp(path.join(storage,'aster-font-'));
  try {
    const staged = await stageBundledAsync(root,font,stage);
    if (process.platform==='win32') await run(windowsPowerShell(),['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(root,'install-font.ps1'),'-Stage',stage]);
    else if (process.platform==='linux' || process.platform==='darwin') await copyForUser(staged);
    else throw new Error('Установка шрифтов недоступна в этой операционной системе.');
    await record(storage,[font]);
  } finally { await fs.promises.rm(stage,{recursive:true,force:true}); }
}
async function install(root,font,storage) {
  await register(root,font,storage);
  const visible = await installed([font]).then(result=>result[font.id],()=>false);
  return {installed:true,visible};
}

// What was installed is remembered per font version (the hashes of its files),
// so a restart or another window never installs or announces it again.
const RECORD='installed-fonts.json', LOCK='installing-fonts.lock', STALE_LOCK_MS=10*60*1000;
const version = font => hash(font.files.filter(item=>item.file.endsWith('.ttf')).map(item=>item.sha256).join('\n'));
function parseRecord(raw) {
  const value = JSON.parse(raw);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function readRecord(storage) {
  try { return parseRecord(fs.readFileSync(path.join(storage,RECORD),'utf8')); }
  catch { return {}; }
}
async function readRecordAsync(storage) {
  try { return parseRecord(await fs.promises.readFile(path.join(storage,RECORD),'utf8')); }
  catch { return {}; }
}
async function record(storage,fonts) {
  if (!fonts.length) return;
  const next={...(await readRecordAsync(storage)),...Object.fromEntries(fonts.map(font=>[font.id,version(font)]))};
  const temporary=path.join(storage,RECORD+'.'+process.pid+'.tmp');
  await fs.promises.writeFile(temporary,JSON.stringify(next,null,2));
  await fs.promises.rename(temporary,path.join(storage,RECORD));
}
const recorded = (storage,fonts) => { const done=readRecord(storage); return fonts.filter(font=>done[font.id]===version(font)).map(font=>font.id); };

// Only one window installs at a time; a lock left by a crashed window expires.
async function acquireLockAsync(storage) {
  const file=path.join(storage,LOCK);
  for (let attempt=0; attempt<2; attempt++) {
    try {
      const handle = await fs.promises.open(file,'wx');
      await handle.close();
      return ()=>fs.promises.rm(file,{force:true}).catch(()=>{});
    } catch (error) {
      if (error.code!=='EEXIST') throw error;
      let stat;
      try { stat = await fs.promises.stat(file); }
      catch (statError) { if (statError.code==='ENOENT') continue; throw statError; }
      if (Date.now()-stat.mtimeMs<STALE_LOCK_MS) return null;
      await fs.promises.rm(file,{force:true}).catch(()=>{});
    }
  }
  return null;
}

// Installs every bundled family that is neither recorded nor listed by the OS.
// Returns the ids installed now; failures are reported and retried next start.
async function ensureBundled(root,fonts,storage) {
  const quickDone = await readRecordAsync(storage);
  if (fonts.every(font => quickDone[font.id] === version(font))) return {added:[],failed:[]};
  await fs.promises.mkdir(storage,{recursive:true});
  const release = await acquireLockAsync(storage);
  if (!release) return {added:[],failed:[],busy:true};
  try {
    const done = await readRecordAsync(storage);
    const pending = fonts.filter(font => done[font.id] !== version(font));
    if (!pending.length) return {added:[],failed:[]};
    const present=await installed(pending).catch(()=>({}));
    await record(storage,pending.filter(font=>present[font.id]));
    const added=[], failed=[];
    for (const font of pending.filter(font=>!present[font.id])) {
      try { await register(root,font,storage); added.push(font.id); }
      catch (error) { failed.push(font.id+': '+error.message); }
    }
    return {added,failed};
  } finally { await release(); }
}
module.exports={installed,install,ensureBundled,stageBundled,stageBundledAsync,recorded,version,RECORD};
