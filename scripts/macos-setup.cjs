#!/usr/bin/env node
'use strict';
// Applies the local VS Code Workstation profile on macOS. Extensions and npm dependencies are provisioned separately.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { readJsonFile } = require('../lib/jsonc');
const settingsRules = require('../lib/profile-settings');
const quiet = require('../lib/quiet-completion');
const { migrateAppearance } = require('../lib/appearance-migration');
const { updateMcpConfig, verifySourceIntegrity, acquireInstallLock } = require('../lib/installer');
const { createBackup, restoreBackup } = require('../lib/backup');
const owned = require('../lib/owned-files');
const { typeScriptMemoryLimit } = require('../lib/system-resources');
const { fullReset } = require('../lib/full-reset');
const { connectGitHubFirst } = require('../lib/github-auth');

const BASELINE_VERSION = '1.149.0';
const AUTO_SAVE_KEYS = new Set(['editor.inlineSuggest.enabled', 'files.autoSave', 'files.autoSaveDelay']);
const WINDOWS_SETTINGS = ['terminal.integrated.profiles.windows', 'terminal.integrated.defaultProfile.windows'];
const exists = fs.existsSync;
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2));

function readProfile(file, empty, source = false) {
  if (!source && !exists(file)) return empty;
  const result = readJsonFile(file, source ? {} : { jsonc: true, emptyValue: empty });
  if (!result || typeof result !== 'object' || Array.isArray(result) !== Array.isArray(empty)) {
    throw new Error('Invalid profile structure in ' + file + '; existing file preserved.');
  }
  return result;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], value = () => { if (!argv[i + 1]) throw new Error(arg + ' needs a value'); return argv[++i]; };
    if (arg === '--app') options.app = value();
    else if (arg === '--mode') options.mode = value();
    else if (arg === '--node') options.node = value();
    else if (arg === '--home') options.home = value();
    else if (arg === '--no-launch') continue; // The VS Code profile is always written with the application closed.
    else if (arg === '--allow-other-version') options.allowOtherVersion = true;
    else if (arg === '--strict-version') options.strictVersion = true;
    else if (arg === '--skip-github-connect') options.skipGitHubConnect = true;
    else throw new Error('Unknown option: ' + arg);
  }
  return options;
}

function macPaths(home, app) {
  const appRoot = path.join(app, 'Contents', 'Resources', 'app');
  const productFile = path.join(appRoot, 'product.json');
  if (!exists(productFile)) throw new Error('Not a VS Code app bundle (no product.json): ' + app);
  const product = readJsonFile(productFile);
  if (product?.nameShort !== 'Code' || product?.applicationName !== 'code' || product?.dataFolderName !== '.vscode' || product?.quality !== 'stable') {
    throw new Error('Select Microsoft Visual Studio Code Stable. No profile files were changed.');
  }
  const version = readJsonFile(path.join(appRoot, 'package.json')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('VS Code package.json has no Stable version.');
  const cliPath = path.join(appRoot, 'bin', 'code');
  if (!fs.statSync(cliPath, { throwIfNoEntry: false })?.isFile()) throw new Error('VS Code command-line launcher not found: ' + cliPath);
  const portableRoot = path.join(path.dirname(app), 'code-portable-data');
  const portableData = fs.statSync(portableRoot, { throwIfNoEntry: false })?.isDirectory() ? portableRoot : null;
  const appData = path.join(home, 'Library', 'Application Support');
  const userDataDir = portableData ? path.join(portableData, 'user-data') : path.join(appData, product.nameShort);
  const userSettingsDir = path.join(userDataDir, 'User');
  const cliData = portableData || path.join(home, product.dataFolderName);
  const workstationDir = path.join(home, '.vscode-workstation');
  const workstationConfigDir = path.join(workstationDir, 'config');
  return {
    version, appRoot, ideRoot: app, cliPath, userProfile: home, appData, userDataDir, userSettingsDir, portableData,
    workstationDir, workstationConfigDir, workstationRulesDir: path.join(workstationConfigDir, 'rules'),
    workstationSkillsDir: path.join(workstationConfigDir, 'skills'), workstationScriptsDir: path.join(workstationDir, 'scripts'),
    settingsJson: path.join(userSettingsDir, 'settings.json'), keybindingsJson: path.join(userSettingsDir, 'keybindings.json'),
    mcpJson: path.join(userSettingsDir, 'mcp.json'), argvJson: path.join(cliData, 'argv.json'), extensionsDir: path.join(cliData, 'extensions'),
    backupsDir: path.join(workstationDir, 'backups'),
  };
}

function checkClosed(app) {
  const escaped = path.join(app, 'Contents').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = spawnSync('pgrep', ['-f', '^' + escaped + '/'], { stdio: 'ignore', timeout: 3000 });
  if (result.status === 0) throw new Error('Quit VS Code with Cmd+Q before configuring the profile. No changes made.');
  if (result.status !== 1) throw new Error('Could not verify that VS Code is closed. No changes made.');
}

function changed(file, desired) {
  return !exists(file) || !fs.readFileSync(file).equals(desired);
}

function writeIfChanged(file, desired) {
  if (!changed(file, desired)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, desired, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { if (exists(temporary)) fs.unlinkSync(temporary); }
  return true;
}

function run(options = {}) {
  const log = options.log || console.error;
  const systemHome = path.resolve(os.homedir());
  const home = path.resolve(options.home || systemHome);
  const isolated = home !== systemHome;
  if (process.platform !== 'darwin' && !isolated) throw new Error('This script is for macOS; Windows uses scripts/bootstrap.ps1');
  const app = options.app && path.resolve(options.app);
  const mode = String(options.mode || '');
  if (!app) throw new Error('--app is required (the VS Code .app bundle)');
  if (!['1', '2'].includes(mode)) throw new Error('--mode must be 1 (full reset) or 2 (install or update)');
  const env = macPaths(home, app);
  const { version, workstationDir, workstationConfigDir } = env;
  const tier = version === BASELINE_VERSION ? 'baseline' : 'unverified';
  if (tier === 'unverified' && options.strictVersion && !options.allowOtherVersion) {
    throw new Error('The requested baseline is VS Code ' + BASELINE_VERSION + '; bundle version is ' + version + '. No changes made.');
  }
  if (tier === 'unverified') log('Configuring Stable VS Code ' + version + ' using the profile baseline for ' + BASELINE_VERSION + '.');
  if (!isolated) checkClosed(app);

  if (!isolated && !options.skipGitHubConnect && !/^(?:1|true)$/i.test(process.env.CI || '')
    && !/^(?:1|true)$/i.test(process.env.WORKSTATION_SKIP_GITHUB_CONNECT || '')) {
    connectGitHubFirst(env, { log });
  }

  const repo = options.repoRoot || path.resolve(__dirname, '..');
  const collectedPlans = owned.collectPayload(repo, 'Разработчик');
  owned.validateSourcePayload(repo, collectedPlans);
  verifySourceIntegrity(repo, env, [], { isolated: true, skipFont: true });
  const setupVersion = readJsonFile(path.join(repo, 'package.json')).version;
  const settingsPath = path.join(repo, 'config', 'settings.json');
  const setupSettings = readProfile(settingsPath, {}, true);
  for (const key of [...WINDOWS_SETTINGS, 'chat.tools.terminal.autoApprove', 'security.workspace.trust.untrustedFiles']) delete setupSettings[key];
  setupSettings['typescript.tsserver.maxTsServerMemory'] = typeScriptMemoryLimit(options.totalMemoryBytes ?? os.totalmem());
  const setupBindings = readProfile(path.join(repo, 'config/keybindings.json'), [], true);
  const setupArgv = readProfile(path.join(repo, 'config/argv.json'), {}, true);
  const instructions = fs.readFileSync(path.join(repo, 'rules/WORKSTATION.template.md'));
  const mcpTemplate = JSON.parse(settingsRules.homeTemplate({ userProfile: home, nodeExe: options.node || process.execPath }, 'config/mcp/active.template.json', repo));
  const editorProfile = path.join(workstationConfigDir, 'workstation-setup', 'editor-profile.json');
  const optionsFile = path.join(workstationConfigDir, 'workstation-setup', 'install-options.json');
  const skillInventory = path.join(workstationConfigDir, 'skill-inventory.json');
  const globalFile = path.join(workstationDir, 'WORKSTATION.md');
  for (const target of [env.settingsJson, env.keybindingsJson, env.argvJson, env.mcpJson, editorProfile, optionsFile, skillInventory, globalFile]) {
    owned.guard(path.dirname(target), path.basename(target));
  }
  const before = mode === '2' && exists(env.settingsJson);
  const previousProfile = mode === '2' ? readProfile(editorProfile, {}) : {};
  const currentSettings = mode === '2' ? readProfile(env.settingsJson, {}) : {};
  const currentBindings = mode === '2' ? readProfile(env.keybindingsJson, []) : [];
  const currentArgv = mode === '2' ? readProfile(env.argvJson, {}) : {};
  const currentMcp = mode === '2' ? readProfile(env.mcpJson, {}) : {};
  if (currentMcp.servers !== undefined && (!currentMcp.servers || typeof currentMcp.servers !== 'object' || Array.isArray(currentMcp.servers))) {
    throw new Error('Invalid MCP servers in ' + env.mcpJson + '; existing file preserved.');
  }

  const migration = migrateAppearance(currentSettings, previousProfile);
  Object.assign(setupSettings, settingsRules.managedLanguageSettings(currentSettings, setupSettings));
  Object.assign(setupSettings, quiet.mergeQuietSettings(setupSettings, quiet.quietSettings(currentSettings)));
  for (const key of Object.keys(setupSettings)) {
    if (!Object.hasOwn(currentSettings, key) || !settingsRules.isPersonalSetting(key, currentSettings[key])) continue;
    if (AUTO_SAVE_KEYS.has(key) || key.startsWith('[')) continue;
    if ((currentSettings[key] && typeof currentSettings[key] === 'object') || settingsRules.isRetiredManagedValue(key, currentSettings[key])) continue;
    setupSettings[key] = structuredClone(migration.settings[key]);
  }
  const settings = settingsRules.mergeSettings(migration.settings, setupSettings, { userLanguageOverrides: false });
  for (const arrayKey of ['workbench.settings.applyToAllProfiles', 'errorLens.enabledDiagnosticLevels']) {
    if (Object.hasOwn(setupSettings, arrayKey) && Object.hasOwn(currentSettings, arrayKey) && Array.isArray(settings[arrayKey])) {
      setupSettings[arrayKey] = structuredClone(settings[arrayKey]);
    }
  }
  const keybindings = settingsRules.mergeKeybindings(currentBindings, setupBindings);
  const argv = { ...setupArgv, ...currentArgv };
  const mcp = updateMcpConfig(currentMcp, mcpTemplate);
  const starterMarker = path.join(env.userSettingsDir, 'globalStorage', 'workstation.aster-appearance', 'starter-studio-shown');
  const starterAlreadyShown = exists(starterMarker);
  const themeCustomized = typeof currentSettings['workbench.colorTheme'] === 'string'
    && previousProfile?.settings?.['workbench.colorTheme'] !== undefined
    && currentSettings['workbench.colorTheme'] !== previousProfile.settings['workbench.colorTheme'];
  const versionUpgraded = Boolean(previousProfile?.setupVersion && previousProfile.setupVersion !== setupVersion);
  const keepPendingOnboard = mode === '2' && previousProfile.onboardTheme === true
    && !starterAlreadyShown && !themeCustomized && !versionUpgraded;
  const profile = { schema: 1, setupVersion, locale: typeof argv.locale === 'string' ? argv.locale : 'ru',
    onboardTheme: mode === '1' || !before || keepPendingOnboard, preserveExisting: false, settings: setupSettings };
  const { requestId, ...previousRequest } = previousProfile;
  const writes = [[env.settingsJson, jsonBytes(settings)], [env.keybindingsJson, jsonBytes(keybindings)], [env.argvJson, jsonBytes(argv)],
    [env.mcpJson, jsonBytes(mcp)], [globalFile, instructions], [optionsFile, jsonBytes({ schema: 1, extensionProfile: 'full', setupVersion })]];
  if (!requestId || !isDeepStrictEqual(previousRequest, profile)) {
    writes.push([editorProfile, jsonBytes({ ...profile, requestId: crypto.randomUUID() })]);
  }

  let resetBackup = null;
  let backup = null;
  const lock = owned.guard(env.backupsDir, '.macos-setup.lock');
  const lease = acquireInstallLock(lock);
  try {
    if (mode === '1') {
      resetBackup = fullReset(env, { repoRoot: repo }).backup;
      log('Full reset backup: ' + resetBackup);
    }
    const plan = owned.planPayload(env, repo, 'Разработчик', { plans: collectedPlans });
    if (mode === '2' && (plan.writes.length || plan.removals.length || writes.some(([file, content]) => changed(file, content)) || !exists(skillInventory))) {
      backup = createBackup(env, 'macos').backupDir;
    }
    const written = writes.filter(([file, content]) => writeIfChanged(file, content)).map(([file]) => file);
    const payload = owned.applyPayload(env, plan);
    const skills = fs.readdirSync(env.workstationSkillsDir).filter(name => /^[a-z0-9][a-z0-9-]*$/.test(name)
      && exists(path.join(env.workstationSkillsDir, name, 'SKILL.md'))).sort();
    if (writeIfChanged(skillInventory, jsonBytes({ skills }))) written.push(skillInventory);
    return { ideVersion: version, ideVersionTier: tier, mode, app, cli: env.cliPath, userDir: env.userSettingsDir,
      extensionsDir: env.extensionsDir, resetBackup, backup, written,
      payload: { changed: payload.changed.length, removed: payload.removed, preserved: payload.preserved, backup: payload.backup } };
  } catch (error) {
    if (backup) {
      try { restoreBackup(backup, env); }
      catch (rollbackError) { throw new Error(error.message + ' Rollback failed: ' + rollbackError.message); }
    }
    if (resetBackup) throw new Error(error.message + ' The earlier profile is archived at ' + resetBackup);
    throw error;
  } finally {
    lease.release();
  }
}

if (require.main === module) {
  try { console.log(JSON.stringify(run(parseArgs(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error('macOS setup stopped: ' + error.message); process.exit(1); }
}

module.exports = { run, parseArgs, macPaths };
