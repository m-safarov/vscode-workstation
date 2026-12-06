'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const STALE_LOCK_MS = 2 * 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function clearStaleProfileLock(lock) {
  try {
    const stat = await fs.promises.stat(lock);
    const expired = Date.now() - stat.mtimeMs >= STALE_LOCK_MS;
    if (expired) { await fs.promises.unlink(lock).catch(() => {}); return true; }
    const saved = JSON.parse(await fs.promises.readFile(lock, 'utf8'));
    if (Number.isInteger(saved?.pid) && saved.pid > 0) {
      try { process.kill(saved.pid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') { await fs.promises.unlink(lock).catch(() => {}); return true; } }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
  }
  return false;
}

async function ensureAllProfiles(vscode, context) {
  const index = path.join(path.dirname(context.extensionPath), 'extensions.json');
  async function scope() {
    let raw;
    try { raw = await fs.promises.readFile(index, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    const entries = JSON.parse(raw);
    const metadata = entries.find(item => item.identifier?.id?.toLowerCase() === 'workstation.aster-appearance')?.metadata;
    if (!metadata || typeof metadata !== 'object') return undefined;
    if (metadata.isApplicationScoped === true) return true;
    if (metadata.isApplicationScoped === false || metadata.isApplicationScoped === undefined) return false;
  }
  const initialScope = await scope();
  if (initialScope === true) return { status: 'application-scoped' };
  if (initialScope !== false) return { status: 'not-verified', reason: 'IDE не сообщает, общее ли расширение для всех профилей. Включите это в меню расширения: «Применить расширение ко всем профилям».' };
  const command = 'workbench.extensions.action.toggleApplyToAllProfiles';
  const registeredBy = Date.now() + 3000;
  while (!(await vscode.commands.getCommands(true)).includes(command)) {
    if (Date.now() >= registeredBy) return { status: 'not-verified', reason: 'VS Code не предоставляет команду для всех профилей. Включите этот режим в меню расширения.' };
    await sleep(100);
  }
  const key = crypto.createHash('sha256').update(context.extensionPath).digest('hex').slice(0, 24);
  const lock = path.join(os.tmpdir(), 'aster-application-scope-' + key + '.lock');
  let handle;
  try {
    handle = await fs.promises.open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST' && await clearStaleProfileLock(lock)) {
      try { handle = await fs.promises.open(lock, 'wx', 0o600); }
      catch (retryError) {
        if (retryError.code === 'EEXIST') return { status: 'busy', reason: 'Другое окно IDE уже включает расширение для всех профилей.' };
        throw retryError;
      }
    } else if (error.code === 'EEXIST') {
      return { status: 'busy', reason: 'Другое окно IDE уже включает расширение для всех профилей.' };
    } else {
      throw error;
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, source: context.extensionPath, createdAt: Date.now() }));
    if ((await scope()) === true) return { status: 'application-scoped' };
    // Never invoke the toggle a second time after it already succeeded: a slow
    // extensions.json flush would otherwise toggle isApplicationScoped back to false.
    let invoked = false;
    for (let attempt = 0; attempt < 2 && !invoked; attempt++) {
      if ((await scope()) === true) return { status: 'application-scoped' };
      try {
        await vscode.commands.executeCommand(command, 'workstation.aster-appearance', { location: context.extensionUri });
        invoked = true;
      } catch (error) {
        if (attempt === 1) throw error;
        await sleep(300);
      }
    }
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if ((await scope()) === true) return { status: 'application-scoped', changed: true };
      await sleep(100);
    }
    return { status: 'not-verified', reason: 'IDE не подтвердила общий для всех профилей режим. Включите его в меню расширения.' };
  } finally {
    await handle.close().catch(() => {});
    await fs.promises.unlink(lock).catch(() => {});
  }
}
module.exports = { ensureAllProfiles };
