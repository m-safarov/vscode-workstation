'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const STALE_LOCK_MS = 2 * 60 * 1000;
function clearStaleProfileLock(lock) {
  try {
    const stat = fs.statSync(lock);
    const expired = Date.now() - stat.mtimeMs >= STALE_LOCK_MS;
    if (expired) { fs.unlinkSync(lock); return true; }
    const saved = JSON.parse(fs.readFileSync(lock, 'utf8'));
    if (Number.isInteger(saved?.pid) && saved.pid > 0) {
      try { process.kill(saved.pid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') { fs.unlinkSync(lock); return true; } }
    }
  } catch {}
  return false;
}
async function ensureAllProfiles(vscode,context){
  const index=path.join(path.dirname(context.extensionPath),'extensions.json');
  function scope(){
    if(!fs.existsSync(index))return undefined;
    const entries=JSON.parse(fs.readFileSync(index,'utf8'));
    const metadata=entries.find(item=>item.identifier?.id?.toLowerCase()==='workstation.aster-appearance')?.metadata;
    if(!metadata || typeof metadata!=='object')return undefined;
    if(metadata.isApplicationScoped===true)return true;
    if(metadata.isApplicationScoped===false||metadata.isApplicationScoped===undefined)return false;
  }
  if(scope()===true)return{status:'application-scoped'};
  if(scope()!==false)return{status:'not-verified',reason:'IDE не сообщает, общее ли расширение для всех профилей. Включите это в меню расширения: «Применить расширение ко всем профилям».'};
  const command='workbench.extensions.action.toggleApplyToAllProfiles';
  const registeredBy=Date.now()+3000;
  while(!(await vscode.commands.getCommands(true)).includes(command)){
    if(Date.now()>=registeredBy)return{status:'not-verified',reason:'VS Code не предоставляет команду для всех профилей. Включите этот режим в меню расширения.'};
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const key=crypto.createHash('sha256').update(context.extensionPath).digest('hex').slice(0,24),lock=path.join(os.tmpdir(),'aster-application-scope-'+key+'.lock');
  let descriptor;
  try {descriptor=fs.openSync(lock,'wx',0o600);}catch(error){
    if(error.code==='EEXIST'&&clearStaleProfileLock(lock)){
      try{descriptor=fs.openSync(lock,'wx',0o600);}catch(retryError){if(retryError.code==='EEXIST')return{status:'busy',reason:'Другое окно IDE уже включает расширение для всех профилей.'};throw retryError;}
    }else if(error.code==='EEXIST')return{status:'busy',reason:'Другое окно IDE уже включает расширение для всех профилей.'};
    else throw error;
  }
  try{
    fs.writeFileSync(descriptor,JSON.stringify({pid:process.pid,source:context.extensionPath,createdAt:Date.now()}));
    // The command can register before the workbench finishes loading the installed extensions.
    for(let attempt=0;attempt<2;attempt++){
      if(scope()===true)return{status:'application-scoped'};
      await vscode.commands.executeCommand(command,'workstation.aster-appearance',{location:context.extensionUri});
      const deadline=Date.now()+1500;
      while(Date.now()<deadline){if(scope()===true)return{status:'application-scoped',changed:true};await new Promise(resolve=>setTimeout(resolve,100));}
    }
    return{status:'not-verified',reason:'IDE не подтвердила общий для всех профилей режим. Включите его в меню расширения.'};
  }finally{fs.closeSync(descriptor);try{fs.unlinkSync(lock);}catch{}}
}
module.exports={ensureAllProfiles};
