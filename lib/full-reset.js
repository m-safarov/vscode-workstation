'use strict';
// Command 1 archives VS Code user data and extensions before installing.
const fs = require('node:fs');
const path = require('node:path');

// What Electron and VS Code rebuild by themselves in a user-data folder: caches,
// downloaded VSIX copies, crash dumps and old logs. They are deleted from the
// backup once the move is complete, so the backup keeps only what can matter
// again. User\History (local file history), User\workspaceStorage,
// User\globalStorage (sign-in), Backups (unsaved files), Local Storage,
// IndexedDB, Network and Local State are data and stay in the backup.
const CACHE_FOLDERS = ['Cache', 'CachedConfigurations', 'CachedData', 'CachedExtensionVSIXs', 'CachedProfilesData',
  'Code Cache', 'Crashpad', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUCache', 'GrShaderCache',
  'ShaderCache', 'Service Worker', 'blob_storage', 'logs'];
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

const exists = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const inside = (child, parent) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The folders to clear, each with its place inside the backup and, for an IDE
// profile, the user-data folder inside it that holds the caches.
function resetTargets(env) {
  const targets = [];
  const add = (from, area, name, userData) => {
    const stat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!stat) return;
    if (userData !== undefined && stat.isSymbolicLink()) {
      throw new Error('Full reset cannot archive a linked VS Code user data folder: ' + from + '. Nothing was changed.');
    }
    targets.push({ from, backup: area + '/' + name, userData });
  };
  if (env.portableData) {
    add(env.userDataDir, 'portable', 'user-data', '');
    add(env.extensionsDir, 'portable', 'extensions');
    add(env.argvJson, 'portable', 'argv.json');
  } else {
    add(env.userDataDir, 'appdata', 'Code', '');
    add(path.join(env.userProfile, '.vscode'), 'home', '.vscode');
  }
  if (exists(env.workstationDir) && fs.lstatSync(env.workstationDir).isDirectory()) {
    for (const name of fs.readdirSync(env.workstationDir).sort()) {
      if (name === 'backups') continue;
      add(path.join(env.workstationDir, name), 'workstation', name);
    }
  }
  return targets;
}

function defaultMove(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(from, to); return; } catch (error) {
      if (error.code === 'EXDEV') {
        // Another volume (for example a redirected AppData): copy, then remove the original.
        fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
        try { fs.rmSync(from, { recursive: true }); } catch (removeError) {
          fs.cpSync(to, from, { recursive: true, errorOnExist: false, force: false, verbatimSymlinks: true });
          fs.rmSync(to, { recursive: true, force: true });
          throw removeError;
        }
        return;
      }
      // Antivirus and search indexers hold files for a moment; a running program holds them longer.
      if (!BUSY.has(error.code) || attempt >= 5) throw error;
      pause(1000);
    }
  }
}

function writeManifest(file, manifest) {
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
}

function fullReset(env, options = {}) {
  const move = options.move || defaultMove;
  const targets = resetTargets(env);
  const protectedPaths = [['VS Code', env.ideRoot], ['this setup', options.repoRoot || path.resolve(__dirname, '..')]];
  for (const [label, protectedPath] of protectedPaths) {
    const holder = protectedPath && targets.find(target => inside(protectedPath, target.from));
    if (holder) throw new Error(label + ' is inside ' + holder.from + '; move it elsewhere before a full reset. Nothing was changed.');
  }
  const stamp = (options.now || new Date()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  let root = path.join(env.backupsDir, 'full-reset-' + stamp);
  if (!options.dryRun && exists(root)) {
    root = path.join(env.backupsDir, 'full-reset-' + stamp + '-' + require('node:crypto').randomUUID().slice(0, 8));
  }
  const items = targets.map(target => ({ from: target.from, to: path.join(root, ...target.backup.split('/')) }));
  const caches = targets.flatMap((target, index) => target.userData === undefined ? [] : CACHE_FOLDERS
    .map(name => path.join(target.userData, name))
    .filter(relative => exists(path.join(target.from, relative)))
    .map(relative => ({ from: path.join(target.from, relative), to: path.join(items[index].to, relative) })));
  if (options.dryRun) return { dryRun: true, backup: root, items, caches };
  if (exists(root)) throw new Error('Full reset backup already exists: ' + root + '; run the command again in a minute.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const manifestFile = path.join(root, 'manifest.json');
  const manifest = { format: 1, kind: 'full-reset', createdAt: new Date().toISOString(), state: 'moving', items };
  writeManifest(manifestFile, manifest);
  // Preserve private user AI .env, connected GitHub account profile, and default-repo.json across Command 1.
  const preservedPrivateFiles = [];
  for (const rel of ['config/workstation-setup/.env', 'config/workstation-setup/default-repo.json', 'config/workstation-setup/github-account.json']) {
    const src = path.join(env.workstationDir, ...rel.split('/'));
    if (exists(src) && fs.lstatSync(src).isFile()) {
      preservedPrivateFiles.push({ rel, target: src, bytes: fs.readFileSync(src) });
    }
  }
  const moved = [];
  try {
    for (const item of items) {
      fs.mkdirSync(path.dirname(item.to), { recursive: true });
      move(item.from, item.to);
      moved.push(item);
    }
  } catch (error) {
    const failures = [];
    for (const item of moved.reverse()) {
      try { move(item.to, item.from); } catch (rollback) { failures.push(item.from + ': ' + rollback.message); }
    }
    manifest.state = failures.length ? 'rollback-incomplete' : 'rolled-back';
    manifest.error = error.message;
    writeManifest(manifestFile, manifest);
    const failed = items[moved.length]?.from || 'a profile folder';
    const busy = BUSY.has(error.code) ? ' A program still uses it (for example another VS Code process).'
      + ' Close it or restart Windows, then run command 1 again.' : '';
    throw new Error('Full reset stopped at ' + failed + ': ' + error.message + '.' + busy
      + (failures.length ? ' Some folders are still in the backup ' + root + ': ' + failures.join('; ') : ' Nothing was removed: every moved folder is back in place.'));
  }
  // Only now, with everything in the backup, do the rebuildable caches leave it.
  // A cache that cannot be deleted stays in the backup and is listed.
  const deletedCaches = [], keptCaches = [];
  for (const cache of caches) {
    try { fs.rmSync(cache.to, { recursive: true, force: true, maxRetries: 2 }); deletedCaches.push(cache.from); }
    catch (error) { keptCaches.push(cache.to + ': ' + error.message); }
  }
  for (const saved of preservedPrivateFiles) {
    try {
      fs.mkdirSync(path.dirname(saved.target), { recursive: true });
      fs.writeFileSync(saved.target, saved.bytes, { mode: 0o600 });
    } catch { /* backup copy stays intact inside root */ }
  }
  Object.assign(manifest, { state: 'complete', completedAt: new Date().toISOString(), deletedCaches },
    keptCaches.length ? { keptCaches } : {},
    preservedPrivateFiles.length ? { preservedPrivateFiles: preservedPrivateFiles.map(item => item.rel) } : {});
  writeManifest(manifestFile, manifest);
  return { backup: root, items, deletedCaches, keptCaches };
}

module.exports = { CACHE_FOLDERS, resetTargets, fullReset };
