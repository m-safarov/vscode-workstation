'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { guard } = require('./owned-files');
const extensions = require('./extensions');
const verifiedInstall = require('./verified-extension-install');
const { extractZip } = require('../scripts/vsix-zip.cjs');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Installs a SHA-pinned local VSIX (manifest.json pin of the package and every file)
// and verifies the IDE registration and installed bytes afterwards.
function installLocalVsix(cli, extensionsDir, source, expectedId, options = {}) {
  const pin = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json')));
  const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json')));
  const label = pkg.displayName || expectedId;
  if (pin.id !== expectedId || pkg.publisher + '.' + pkg.name !== pin.id
    || pkg.version !== pin.version || !/^\d+\.\d+\.\d+$/.test(pin.version)) {
    throw new Error('Unexpected ' + label + ' extension identity');
  }
  const cache = options.cache || null;
  const hashFile = file => {
    if (options.hashSource) return options.hashSource(file);
    if (cache?.hashes) {
      if (!cache.hashes.has(file)) cache.hashes.set(file, hash(file));
      return cache.hashes.get(file);
    }
    return hash(file);
  };
  const artifact = path.join(source, `${pkg.name}-${pin.version}.vsix`);
  const sourceKey = `${path.resolve(source)}@${pin.version}:${pin.vsixSha256}`;
  if (!cache?.verifiedSources?.has(sourceKey)) {
    if (hashFile(artifact) !== pin.vsixSha256) throw new Error(label + ' VSIX checksum mismatch');
    for (const [file, digest] of Object.entries(pin.files)) {
      const own = guard(source, file);
      const target = file === 'LICENSE.txt' && !fs.existsSync(own) ? path.resolve(source, '../../LICENSE') : own;
      // The setup archive leaves bundled fonts out; the pinned VSIX carries them.
      if (file.startsWith('fonts/') && !fs.existsSync(target)) continue;
      if (!fs.existsSync(target) || hashFile(target) !== digest) {
        throw new Error(label + ' source differs from the packaged VSIX: ' + file + '; rebuild before install');
      }
    }
    cache?.verifiedSources?.add(sourceKey);
  }

  function verifyFolder(folder, installed = false) {
    return Object.entries(pin.files).every(([file, digest]) => {
      const target = guard(folder, file);
      const stat = fs.statSync(target, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) return false;
      if (file === 'package.json' && installed) {
        let actual;
        try {
          actual = JSON.parse(fs.readFileSync(target, 'utf8'));
        } catch (error) {
          if (error instanceof SyntaxError) return false;
          throw error;
        }
        if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
        delete actual.__metadata;
        return isDeepStrictEqual(actual, pkg);
      }
      return hash(target) === digest;
    });
  }
  const index = guard(extensionsDir, 'extensions.json');
  function verify() {
    if (!fs.existsSync(index)) return false;
    const list = JSON.parse(fs.readFileSync(index));
    if (!Array.isArray(list) || list.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
      throw new Error('Invalid ' + label + ' extension index; existing inventory preserved');
    }
    return list.some(item => {
      const location = item.relativeLocation || path.basename(item.location?.path || '');
      if (item.identifier?.id?.toLowerCase() !== pin.id || item.version !== pin.version
        || !location.startsWith(pin.id + '-') || /[/\\]/.test(location)) return false;
      return verifyFolder(guard(extensionsDir, location), true);
    });
  }

  // Older folders the IDE marked obsolete are archived to backups, like the other bundled packages.
  const archiveOld = () => extensions.archiveStaleExtensionDirs(extensionsDir, pin.id, options.log, pin.version,
    undefined, undefined, { backupsDir: options.backupsDir, cache: options.dirCache });
  const installedKey = `${pin.id}@${pin.version}:${path.resolve(extensionsDir)}`;
  const verified = cache?.verifiedInstalled?.has(installedKey) ? true : verify();
  if (verified) cache?.verifiedInstalled?.add(installedKey);
  if (options.dryRun) return { success: true, dryRun: true };
  if (verified) return { success: true, unchanged: true, archived: archiveOld() };
  fs.mkdirSync(extensionsDir, { recursive: true });
  if (!options.isolated) {
    if (!cli || !fs.existsSync(cli)) return { success: false, reason: 'VS Code CLI unavailable' };
    verifiedInstall.installVerifiedExtension(cli, artifact, verify, options);
    cache?.verifiedInstalled?.add(installedKey);
    options.inventoryCache?.invalidate();
    options.dirCache?.invalidate();
    return { success: true, method: 'verified-vsix', archived: archiveOld() };
  }

  const stage = fs.mkdtempSync(path.join(extensionsDir, '.' + pkg.name + '-stage-'));
  let previous, writtenIndex;
  const location = pin.id + '-' + pin.version + '-universal';
  const target = guard(extensionsDir, location);
  const original = fs.existsSync(index) ? fs.readFileSync(index) : null;
  try {
    try {
      extractZip(artifact, stage);
    } catch (error) {
      throw new Error(label + ' VSIX extraction failed: ' + error.message);
    }
    if (!verifyFolder(path.join(stage, 'extension'))) throw new Error(label + ' extracted contents mismatch');
    const entries = original ? JSON.parse(original) : [];
    if (!Array.isArray(entries)) throw new Error('Invalid extension index');
    if (fs.existsSync(target)) {
      previous = path.join(extensionsDir, '.' + pkg.name + '-previous-' + crypto.randomUUID());
      fs.renameSync(target, previous);
    }
    try {
      fs.renameSync(path.join(stage, 'extension'), target);
      const indexChanged = original === null ? fs.existsSync(index) : !fs.readFileSync(index).equals(original);
      if (indexChanged) throw new Error('Extension index changed concurrently');
      const next = entries.filter(item => item.identifier?.id?.toLowerCase() !== pin.id);
      const registered = entries.find(item => item.identifier?.id?.toLowerCase() === pin.id);
      next.push({
        identifier: { ...registered?.identifier, id: pin.id },
        version: pin.version,
        relativeLocation: location,
        ...(registered?.metadata !== undefined ? { metadata: registered.metadata } : {}),
      });
      const temporary = path.join(stage, 'index.json');
      writtenIndex = Buffer.from(JSON.stringify(next, null, 2));
      fs.writeFileSync(temporary, writtenIndex);
      fs.renameSync(temporary, index);
      if (!verify()) throw new Error(label + ' extension verification failed');
      cache?.verifiedInstalled?.add(installedKey);
      options.dirCache?.invalidate();
      let finalBackup = previous || null;
      if (previous && options.backupsDir && fs.existsSync(previous)) {
        const dest = guard(options.backupsDir, pkg.name + '-install-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try {
          fs.renameSync(previous, dest);
        } catch (moveError) {
          if (moveError.code !== 'EXDEV') throw moveError;
          fs.cpSync(previous, dest, { recursive: true });
          fs.rmSync(previous, { recursive: true, force: true });
        }
        finalBackup = dest;
      }
      return { success: true, method: 'isolated-vsix', backup: finalBackup };
    } catch (error) {
      if (fs.existsSync(target)) fs.renameSync(target, path.join(stage, 'failed'));
      if (previous && fs.existsSync(previous)) fs.renameSync(previous, target);
      if (writtenIndex && fs.existsSync(index) && fs.readFileSync(index).equals(writtenIndex)) {
        if (original !== null) fs.writeFileSync(index, original);
        else fs.unlinkSync(index);
      }
      throw error;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const installAppearance = (cli, extensionsDir, source, options = {}) =>
  installLocalVsix(cli, extensionsDir, source, 'workstation.aster-appearance', options);
// The registered folder of the Aster Atelier version in `source` (its fonts live there).
// A registration whose folder is gone (an interrupted reinstall) is skipped.
function installedFolder(extensionsDir, source) {
  const version = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version;
  const list = JSON.parse(fs.readFileSync(guard(extensionsDir, 'extensions.json'), 'utf8'));
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry?.identifier?.id?.toLowerCase() !== 'workstation.aster-appearance' || entry.version !== version) continue;
    const location = entry.relativeLocation || path.basename(entry.location?.path || '');
    if (!location || /[/\\]/.test(location) || location === '..' || location === '.') continue;
    const folder = guard(extensionsDir, location);
    if (fs.existsSync(path.join(folder, 'package.json'))) return folder;
  }
  throw new Error('Aster Atelier ' + version + ' is not registered in ' + extensionsDir);
}
module.exports = { installAppearance, installLocalVsix, installedFolder };
