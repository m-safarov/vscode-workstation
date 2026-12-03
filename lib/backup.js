'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const owned = require('./owned-files');
const { languageCacheFile } = require('./profile-settings');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function managedFiles(env) {
  return [
    [languageCacheFile(env), 'languagepacks.json'],
    [path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json'), 'editor-profile.json'],
    [path.join(env.workstationConfigDir, 'workstation-setup/install-options.json'), 'install-options.json'],
    [path.join(env.workstationConfigDir, 'mansur-setup/.installation.json'), 'legacy-setup-installation.json'],
    [path.join(env.workstationConfigDir, 'mansur-setup/editor-profile.json'), 'legacy-editor-profile.json'],
    [path.join(env.workstationConfigDir, 'mansur-setup/install-options.json'), 'legacy-install-options.json'],
    [env.settingsJson, 'settings.json'], [env.keybindingsJson, 'keybindings.json'], [env.argvJson, 'argv.json'],
    [path.join(env.workstationDir, 'WORKSTATION.md'), 'WORKSTATION.md'],
    [env.mcpJson, 'mcp.json'],
    [path.join(env.workstationConfigDir, 'skill-inventory.json'), 'skill-inventory.json'],
    [owned.statePath(env), 'setup-installation.json'],
    ...['package.json', 'package-lock.json'].map(name => [path.join(env.workstationConfigDir, 'mcp-runtime', name), 'mcp-runtime/' + name]),
  ].map(([src, dest]) => ({ src, dest }));
}

function checkTree(directory) {
  owned.guard(path.dirname(directory), path.basename(directory));
  if (!fs.existsSync(directory)) return;
  if (!fs.statSync(directory).isDirectory()) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = owned.guard(directory, entry.name);
    if (entry.isDirectory()) checkTree(file);
  }
}

function createBackup(envPaths, label = 'installer') {
  checkTree(languageCacheFile(envPaths));
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(envPaths.backupsDir, `setup-backup-${label}-${timestamp}-${crypto.randomUUID()}`);
  owned.guard(envPaths.backupsDir, path.basename(backupDir));
  const targets = managedFiles(envPaths);
  for (const target of targets) checkTree(target.src);
  const sources = [
    ...targets.map(item => item.src), envPaths.workstationRulesDir, envPaths.workstationSkillsDir,
    envPaths.workstationScriptsDir, path.join(envPaths.workstationConfigDir, 'agents'),
    path.join(envPaths.workstationConfigDir, 'workstation-unified'),
    path.join(envPaths.workstationConfigDir, 'mansur-unified'), path.join(envPaths.workstationDir, 'skills'),
  ];
  for (const source of sources) checkTree(source);

  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  }

  const backedUp = [];

  for (const t of targets) {
    if (fs.existsSync(t.src)) {
      const destPath = path.join(backupDir, t.dest);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(t.src, destPath);
      backedUp.push(t.dest);
    }
  }

  if (fs.existsSync(envPaths.workstationRulesDir)) {
    const rulesBackup = path.join(backupDir, 'rules');
    fs.cpSync(envPaths.workstationRulesDir, rulesBackup, { recursive: true });
    backedUp.push('rules/');
  }

  for (const [source, name] of [
    [envPaths.workstationSkillsDir, 'skills'],
    [envPaths.workstationScriptsDir, 'scripts'],
    [path.join(envPaths.workstationConfigDir, 'agents'), 'agents'],
    [path.join(envPaths.workstationConfigDir, 'workstation-unified'), 'workstation-unified'],
    [path.join(envPaths.workstationConfigDir, 'mansur-unified'), 'legacy-unified'],
    [path.join(envPaths.workstationDir, 'skills'), 'global-skills'],
  ]) {
    checkTree(source);
    if (fs.existsSync(source)) {
      fs.cpSync(source, path.join(backupDir, name), { recursive: true });
      backedUp.push(name + '/');
    }
  }
  const manifest = {
    schemaVersion: 2,
    absent: targets.filter(target => !fs.existsSync(target.src)).map(target => target.dest),
    date: new Date().toISOString(),
    label,
    backedUp,
    envPaths: {
      settingsJson: envPaths.settingsJson,
      keybindingsJson: envPaths.keybindingsJson,
      argvJson: envPaths.argvJson,
      workstationDir: envPaths.workstationDir,
    }
  };
  const files = {};
  const walkBackup = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walkBackup(file);
      else if (entry.isFile()) files[path.relative(backupDir, file).split(path.sep).join('/')] = sha256(fs.readFileSync(file));
    }
  };
  walkBackup(backupDir);
  manifest.files = files;
  fs.writeFileSync(path.join(backupDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  return { backupDir, backedUp };
}

function restoreBackup(backupDir, envPaths, options = {}) {
  if (!fs.existsSync(backupDir)) {
    throw new Error(`Backup directory not found: ${backupDir}`);
  }

  const restored = [];
  checkTree(languageCacheFile(envPaths));
  checkTree(backupDir);
  const registryCopy = path.join(backupDir, 'setup-installation.json');
  const legacyBrand = (fs.existsSync(registryCopy) && JSON.parse(fs.readFileSync(registryCopy, 'utf8')).contract === 'mansur-setup-payload-v1')
    || fs.existsSync(path.join(backupDir, 'mansur-unified'));
  const legacyMetadata = {
    'editor-profile.json': 'editor-profile.json',
    'install-options.json': 'install-options.json',
    'setup-installation.json': '.installation.json',
  };
  const fileTargets = managedFiles(envPaths).map(target => legacyBrand && Object.hasOwn(legacyMetadata, target.dest)
    ? { ...target, src: owned.guard(envPaths.workstationConfigDir, 'mansur-setup/' + legacyMetadata[target.dest]) } : target);
  for (const target of fileTargets) checkTree(target.src);
  for (const target of fileTargets) {
    const source = path.join(backupDir, target.dest);
    if (fs.existsSync(source) && !fs.statSync(source).isFile()) throw new Error('Expected a backup configuration file: ' + source);
    if (fs.existsSync(target.src) && !fs.statSync(target.src).isFile()) throw new Error('Expected a configuration file: ' + target.src);
  }
  const manifestPath = path.join(backupDir, 'backup-manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('Backup manifest is missing; the backup is incomplete and nothing was restored: ' + backupDir);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest))throw new Error('Invalid backup manifest; nothing was restored');
  if(manifest.schemaVersion!==2&&((manifest.schemaVersion!==undefined&&manifest.schemaVersion!==1)
    ||typeof manifest.date!=='string'||!Array.isArray(manifest.backedUp)||manifest.backedUp.some(name=>typeof name!=='string')))
    throw new Error('Invalid or unsupported legacy backup manifest; nothing was restored');
  const corrupted = [];
  const hasChecksumInventory = manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files);
  if (manifest.schemaVersion === 2 && !hasChecksumInventory) {
    throw new Error('Invalid backup checksum inventory; nothing was restored');
  }
  if (hasChecksumInventory) {
    for (const [relative, hash] of Object.entries(manifest.files)) {
      if (typeof relative !== 'string' || !relative || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)
        || relative.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error('Invalid backup manifest file entry; nothing was restored');
      }
      const file = owned.guard(backupDir, relative);
      if (!fs.existsSync(file)) throw new Error(`Backup is incomplete: "${relative}" is listed in its manifest but missing; nothing was restored`);
      if (sha256(fs.readFileSync(file)) !== hash) corrupted.push(relative);
    }
  }
  if (corrupted.length) throw new Error('Backup checksum mismatch: ' + corrupted.join(', ') + '; nothing was restored');
  if(manifest.schemaVersion===2){
    const inspect=directory=>{
      for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
        const file=path.join(directory,entry.name),relative=path.relative(backupDir,file).split(path.sep).join('/');
        if(entry.isDirectory())inspect(file);
        else if(relative!=='backup-manifest.json'&&!Object.hasOwn(manifest.files,relative))throw new Error('Unlisted backup file: '+relative+'; nothing was restored');
      }
    };
    inspect(backupDir);
  }
  const absent = manifest.schemaVersion === 2 ? manifest.absent : [];
  if (!Array.isArray(absent) || new Set(absent).size !== absent.length
    || absent.some(name => !fileTargets.some(target => target.dest === name) || fs.existsSync(path.join(backupDir, name)))) {
    throw new Error('Invalid absent-file backup manifest; nothing restored');
  }
  const removeAbsent = fileTargets.filter(target => absent.includes(target.dest) && fs.existsSync(target.src));
  for (const target of removeAbsent) if (!fs.statSync(target.src).isFile()) throw new Error('Expected a configuration file: ' + target.src);
  for (const file of fileTargets) checkTree(file.src);
  const extras = owned.restorePayloadExtras(envPaths, backupDir, { dryRun: true });
  if (!options.dryRun) owned.restorePayloadExtras(envPaths, backupDir);
  for (const [name, target] of [
    ['skills', envPaths.workstationSkillsDir], ['scripts', envPaths.workstationScriptsDir],
    ['agents', path.join(envPaths.workstationConfigDir, 'agents')],
    ['workstation-unified', path.join(envPaths.workstationConfigDir, 'workstation-unified')],
    ['legacy-unified', path.join(envPaths.workstationConfigDir, 'mansur-unified')],
    ['mansur-unified', path.join(envPaths.workstationConfigDir, 'mansur-unified')],
    ['global-skills', path.join(envPaths.workstationDir, 'skills')],
  ]) {
    const source = path.join(backupDir, name);
    if (fs.existsSync(source)) {
      if (!options.dryRun) fs.cpSync(source, target, { recursive: true });
      restored.push(name + '/');
    }
  }

  const targets = fileTargets.map(target => ({ src: path.join(backupDir, target.dest), dest: target.src }));

  for (const t of targets) {
    if (fs.existsSync(t.src)) {
      const destDir = path.dirname(t.dest);
      if (!options.dryRun) {
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(t.src, t.dest);
      }
      restored.push(path.basename(t.dest));
    }
  }

  const rulesBackup = path.join(backupDir, 'rules');
  if (fs.existsSync(rulesBackup)) {
    if (!options.dryRun && !fs.existsSync(envPaths.workstationRulesDir)) {
      fs.mkdirSync(envPaths.workstationRulesDir, { recursive: true });
    }
    if (!options.dryRun) fs.cpSync(rulesBackup, envPaths.workstationRulesDir, { recursive: true });
    restored.push('rules/');
  }

  if (!options.dryRun) {
    if (legacyBrand) {
      for (const name of ['editor-profile.json', 'install-options.json', '.installation.json']) {
        const current = owned.guard(envPaths.workstationConfigDir, 'workstation-setup/' + name);
        if (fs.existsSync(current)) fs.unlinkSync(current);
      }
    }
    for (const target of removeAbsent) if (fs.existsSync(target.src)) fs.unlinkSync(target.src);
    const profileFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/editor-profile.json');
    if (manifest.schemaVersion!==2&&!fs.existsSync(path.join(backupDir, 'editor-profile.json')) && fs.existsSync(profileFile)) fs.unlinkSync(profileFile);
    if (manifest.schemaVersion!==2&&!fs.existsSync(path.join(backupDir, 'setup-installation.json')) && fs.existsSync(owned.statePath(envPaths))) fs.unlinkSync(owned.statePath(envPaths));
  }
  const removed = [...new Set([...extras.removed, ...removeAbsent.map(target => target.src)])];
  return { restored, removed, preserved: extras.preserved, corrupted, dryRun: !!options.dryRun };
}

function listBackups(envPaths) {
  if (!fs.existsSync(envPaths.backupsDir)) return [];
  const entries = fs.readdirSync(envPaths.backupsDir, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && (e.name.startsWith('setup-backup-') || e.name.startsWith('quiet-completion-')))
    .map(e => {
      const dirPath = path.join(envPaths.backupsDir, e.name);
      let manifest = null;
      try {
        const manifestName = e.name.startsWith('quiet-completion-') ? 'manifest.json' : 'backup-manifest.json';
        manifest = JSON.parse(fs.readFileSync(path.join(dirPath, manifestName), 'utf8'));
      } catch {}
      return {
        name: e.name,
        path: dirPath,
        date: typeof manifest?.date === 'string' ? manifest.date : fs.statSync(dirPath).mtime.toISOString(),
        manifest,
        incomplete: manifest === null,
      };
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

function validateBackup(backupDir, envPaths) {
  return restoreBackup(backupDir, envPaths, { dryRun: true });
}

// Setup makes a dated copy on every run that changes something; without a limit
// ~/.vscode-workstation/backups grows by hundreds of MiB a month (extension updates keep old
// packages). After a successful run only the newest `keep` copies of each kind of
// automatic copy stay (WORKSTATION_KEEP_BACKUPS, default 3). Never pruned: the
// user's own `workstation-setup backup` copies (setup-backup-manual-), the old
// profile that command 1 moved away (full-reset-: the only copy of its chats and
// sign-in) and the small agent and MCP permission snapshots kept for rollback.
const PRUNED_KINDS = ['setup-backup-pre-install-', 'setup-backup-rules-only-', 'setup-payload-', 'extension-stale-',
  'calm-typescript-stale-', 'calm-typescript-install-', 'stability-helper-', 'retired-extensions-', 'extension-reset-'];
const RETIRED_BACKUP_FOLDERS = [];
function pruneBackups(envPaths, options = {}) {
  const requested = Number(options.keep ?? process.env.WORKSTATION_KEEP_BACKUPS ?? 3);
  const keep = Number.isInteger(requested) && requested >= 1 ? requested : 3;
  const root = envPaths.backupsDir, removed = [];
  if (!root || !fs.existsSync(root)) return { keep, removed };
  const protectedPaths = new Set((options.protect || []).filter(Boolean).map(item => path.resolve(item)));
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink());
  const drop = name => {
    const target = owned.guard(root, name);
    if (protectedPaths.has(path.resolve(target))) return;
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 2 });
    removed.push(name);
  };
  for (const kind of PRUNED_KINDS) {
    const list = entries.filter(entry => entry.name.startsWith(kind))
      .map(entry => ({ name: entry.name, time: fs.statSync(path.join(root, entry.name)).mtimeMs }))
      .sort((a, b) => b.time - a.time || (a.name < b.name ? 1 : -1));
    for (const item of list.slice(keep)) {
      try { drop(item.name); } catch { /* a copy in use stays until the next run */ }
    }
  }
  for (const name of RETIRED_BACKUP_FOLDERS) if (entries.some(entry => entry.name === name)) { try { drop(name); } catch { } }
  return { keep, removed };
}

module.exports = { createBackup, restoreBackup, validateBackup, listBackups, pruneBackups, PRUNED_KINDS };
