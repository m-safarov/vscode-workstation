'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const { execSync, spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('node:util');
const { getEnvironmentPaths } = require('./paths');
const { isVsCodeRunning } = require('./install-paths');
const { readJsonFile } = require('./jsonc');
const { createBackup, restoreBackup, pruneBackups } = require('./backup');
const extensions = require('./extensions');
const payload = require('./owned-files');
const {
  expectedSettings, homeTemplate, ensureRussianLanguagePack, languageCacheFile,
  managedLanguageSettings, isRetiredManagedValue, isRetiredSetting, isPersonalSetting, mergeSettings, mergeKeybindings,
} = require('./profile-settings');
const appearance = require('./appearance-extension');
const appearanceMigrations = require('./appearance-migration');
const fonts = require('./font');
const extensionProfiles = require('./extension-profiles');
const extensionReset = require('./extension-reset');
const quiet = require('./quiet-completion');
const QUIET_MANAGED_KEYS = new Set(['editor.inlineSuggest.enabled', 'files.autoSave', 'files.autoSaveDelay']);
const browser = require('./browser-runtime');
const systemResources = require('./system-resources');
const profileInventory = require('./profile-inventory');

const sha256File = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verifyBundledFonts(repoRoot, { includeAster, hashSource }) {
  const fontManifest = readJsonFile(path.join(repoRoot, 'config/font.json'));
  const files = Array.isArray(fontManifest?.files) ? fontManifest.files : [];
  if (!files.length) throw new Error('Downloaded setup has an invalid config/font.json manifest; no setup changes made');
  for (const item of files) {
    const file = path.join(repoRoot, fontManifest.source, item.source);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error('Downloaded setup is missing required font file: ' + path.relative(repoRoot, file) + '; no setup changes made');
    }
    if (hashSource(file) !== item.sha256) {
      throw new Error('Downloaded setup font checksum mismatch: ' + path.relative(repoRoot, file) + '; no setup changes made');
    }
  }
  if (!includeAster) return;
  const asterRoot = path.join(repoRoot, 'extensions/aster-appearance');
  const asterFonts = readJsonFile(path.join(asterRoot, 'fonts.json'));
  if (!Array.isArray(asterFonts) || !asterFonts.length) {
    throw new Error('Downloaded setup has an invalid Aster fonts.json manifest; no setup changes made');
  }
  // The setup archive leaves most Aster fonts out (they ship inside the pinned Aster
  // VSIX); a font file that is present must match, an absent one must be pinned in the VSIX.
  const vsixPin = readJsonFile(path.join(asterRoot, 'manifest.json'));
  for (const family of asterFonts) {
    for (const item of family.files || []) {
      const file = payload.guard(asterRoot, item.file);
      if (!fs.existsSync(file)) {
        if (vsixPin?.files?.[item.file] === item.sha256) continue;
        throw new Error('Downloaded setup is missing required Aster font file: ' + item.file + '; no setup changes made');
      }
      if (!fs.statSync(file).isFile() || hashSource(file) !== item.sha256) {
        throw new Error('Downloaded setup Aster font checksum mismatch: ' + item.file + '; no setup changes made');
      }
    }
  }
}

function verifySourceIntegrity(repoRoot, envPaths, selectedExtensions, options = {}) {
  const { skipExtensions = false, skipFont = false, isolated = false, verifyFonts = false, log = () => {} } = options;
  const cache = options.cache || {
    hashes: new Map(),
    verifiedSources: new Set(),
    verifiedInstalled: new Set(),
    stabilityVsix: null,
  };
  function hashSource(file) {
    if (!cache.hashes.has(file)) cache.hashes.set(file, sha256File(file));
    return cache.hashes.get(file);
  }
  cache.hashSource = hashSource;
  if (!skipExtensions) {
    for (const name of ['git-branch-panel', 'workstation-stability', 'calm-typescript', 'aster-appearance']) {
      const manifest = path.join(repoRoot, 'extensions', name, 'package.json');
      if (!fs.existsSync(manifest)) {
        throw new Error('Downloaded setup is missing a required bundled extension: ' + name + '; no setup changes made');
      }
    }
    appearance.installAppearance(envPaths.cliPath, envPaths.extensionsDir,
      path.join(repoRoot, 'extensions/aster-appearance'), { dryRun: true, log, hashSource, cache });
    extensions.installCustomGithubPanel(envPaths.cliPath, envPaths.extensionsDir,
      path.join(repoRoot, 'extensions/git-branch-panel'), { dryRun: true, log: () => {}, hashSource, cache });
    extensions.installBundledCalmTypeScript(envPaths.cliPath, envPaths.extensionsDir,
      path.join(repoRoot, 'extensions/calm-typescript'), { dryRun: true, log: () => {}, hashSource, cache });
    const stabilityDir = path.join(repoRoot, 'extensions/workstation-stability');
    const stabilityPkg = readJsonFile(path.join(stabilityDir, 'package.json'));
    if (stabilityPkg?.publisher === 'workstation' && stabilityPkg?.name === 'stability-helper'
      && /^\d+\.\d+\.\d+$/.test(stabilityPkg.version || '')) {
      const artifact = path.join(stabilityDir, 'workstation-stability-' + stabilityPkg.version + '.vsix');
      if (!fs.existsSync(artifact)) {
        throw new Error('Downloaded setup is missing bundled stability VSIX: ' + path.basename(artifact) + '; no setup changes made');
      }
      const packager = require(path.join(repoRoot, 'scripts/package-stability.cjs'));
      const stabilityPayload = packager.payload(repoRoot);
      const expectedVsix = packager.buildVsix(repoRoot);
      if (!fs.readFileSync(artifact).equals(expectedVsix.bytes)) {
        throw new Error('Bundled stability VSIX checksum mismatch against source: ' + path.basename(artifact) + '; no setup changes made');
      }
      cache.stabilityVsix = { verified: true, payload: stabilityPayload, vsix: expectedVsix };
    }
  }
  if (!skipFont && (!isolated || verifyFonts)) {
    verifyBundledFonts(repoRoot, { includeAster: !skipExtensions, hashSource });
  }
  return cache;
}

function verifyInstalledCompleteness(envPaths, options = {}) {
  const report = profileInventory.verifyProfileInventory(envPaths, options);
  return report.issues;
}

const { verifyMcpRuntime } = profileInventory;

function ensureMcpRuntime(directory, options = {}) {
  const { dryRun = false, isolated = false, quiet = false, repoRoot = path.resolve(__dirname, '..'), log = console.log } = options;
  if (dryRun) { log('  [DRY-RUN] Would verify/install the pinned local MCP runtimes.'); return { dryRun: true }; }
  if (isolated) { log('  Isolated profile: MCP dependency manifests copied; network installation skipped.'); return { skipped: true }; }
  if (verifyMcpRuntime(directory, repoRoot)) { log('  Local MCP runtime versions and entrypoints verified.'); return { verified: true, unchanged: true }; }
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!fs.existsSync(npmCli)) throw new Error('npm CLI not found alongside Node.js for local MCP runtime installation');
  log('  Installing the local MCP runtimes from the pinned package lock...');
  const result = spawnSync(process.execPath, [npmCli, 'ci', '--prefix', directory, '--no-audit', '--no-fund'], { stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', windowsHide: true, timeout: 180000 });
  if (result.error || result.status !== 0) throw new Error('Local MCP runtime installation failed: ' + (result.error?.message || 'exit ' + result.status));
  if (!verifyMcpRuntime(directory, repoRoot)) throw new Error('Local MCP runtime versions/entrypoints were not verified after installation');
  return { verified: true };
}

const asBytes = content => Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

function fileNeedsWrite(file, content) {
  return !fs.existsSync(file) || !fs.readFileSync(file).equals(asBytes(content));
}

function writeIfChanged(filePath, content) {
  if (!fileNeedsWrite(filePath, content)) return false;
  const bytes = asBytes(content);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try { fs.writeFileSync(tempPath, bytes); fs.renameSync(tempPath, filePath); }
  finally { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); }
  return true;
}

function assertFileSnapshot(target, before) {
  payload.guard(path.dirname(target), path.basename(target));
  const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
  const changed = before === null ? current !== null : current === null || !before.equals(current);
  if (changed) throw new Error('Profile file changed during installation; existing changes preserved. Rerun setup: ' + target);
}

function profileNeedsBackup(current, next) {
  if (!current) return true;
  const { requestId: _previousRequest, ...previous } = current;
  const { requestId: _nextRequest, ...desired } = next;
  return !isDeepStrictEqual(previous, desired);
}

function updateMcpConfig(current, template) {
  function overlay(previous, managed) {
    if (!managed || typeof managed !== 'object' || Array.isArray(managed)) return structuredClone(managed);
    const merged = previous && typeof previous === 'object' && !Array.isArray(previous) ? structuredClone(previous) : {};
    for (const [key, value] of Object.entries(managed)) merged[key] = overlay(merged[key], value);
    return merged;
  }
  const result = structuredClone(current);
  result.servers ||= {};
  // Retire setup-owned legacy MCP servers only when they still point at the setup-owned runtime.
  const gsd = result.servers.gsd;
  if (Array.isArray(gsd?.args) && gsd.args.some(arg => /mcp-runtime[\\/]node_modules[\\/]@opengsd[\\/]gsd-core[\\/]/.test(String(arg)))) delete result.servers.gsd;
  const thinking = result.servers['sequential-thinking'];
  if (Array.isArray(thinking?.args) && thinking.args.some(arg => /mcp-runtime[\\/]node_modules[\\/]@modelcontextprotocol[\\/]server-sequential-thinking[\\/]/.test(String(arg)))) {
    delete result.servers['sequential-thinking'];
  }
  for (const [name, definition] of Object.entries(template.servers)) {
    if (['docker-mcp', 'github-mcp-server'].includes(name)) continue;
    const previous = current.servers?.[name];
    const server = overlay(previous, definition);
    if (previous && (Object.hasOwn(server, 'disabled') || typeof previous.disabled === 'boolean')) server.disabled = previous.disabled === true;
    for (const field of ['env', 'headers']) {
      const credentials = { ...server[field] };
      for (const [key, value] of Object.entries(previous?.[field] || {})) {
        if (/token|key|secret|password|authorization/i.test(key)) credentials[key] = value;
      }
      if (Object.keys(credentials).length) server[field] = credentials;
    }
    delete server.$typeName;
    result.servers[name] = server;
  }
  return result;
}

function runInstallerCore(options, envPaths) {
  const {
    displayName = 'Разработчик',
    dryRun = false,
    skipExtensions = false,
    cleanExtensions = false,
    skipAgentBrowser = false,
    skipFont = false,
    quietCompletion = false,
    applyProfile = false,
    resetProfile = false,
    rulesOnly = false,
    extensionProfile = 'full',
    customRoots = {},
    repoRoot = path.resolve(__dirname, '..'),
    log = console.log,
  } = options;
  if (resetProfile && rulesOnly) throw new Error('--reset-profile requires the full setup');

  if (rulesOnly) {
    const env = envPaths;
    const files = [
      ['rules/WORKSTATION.template.md', path.join(env.workstationDir, 'WORKSTATION.md')],
      ...['workstation-unified-design', 'workstation-unified-full-stack'].map(name =>
        ['rules/' + name + '.template.md', path.join(env.workstationRulesDir, name + '.md')]),
      ...['design.md', 'full-stack.md'].map(name =>
        ['resources/guides/' + name, path.join(env.workstationConfigDir, 'workstation-unified/guides', name)]),
    ];
    const changed = files.map(([source, target]) => {
      payload.guard(path.dirname(target), path.basename(target));
      return {target,before:fs.existsSync(target)?fs.readFileSync(target):null,content:fs.readFileSync(path.join(repoRoot,source))};
    }).filter(item=>item.before===null||!item.before.equals(item.content));
    if (dryRun) return { success: true, dryRun: true, changed: changed.map(item=>item.target), backup: null };
    for(const item of changed)assertFileSnapshot(item.target,item.before);
    const backup = changed.length ? createBackup(env, 'rules-only') : null;
    for(const item of changed)assertFileSnapshot(item.target,item.before);
    for(const item of changed){assertFileSnapshot(item.target,item.before);writeIfChanged(item.target,item.content);}
    return { success: true, dryRun: false, changed: changed.map(item=>item.target), backup: backup?.backupDir || null };
  }

  log('\n=== Workstation VS Code Setup Installer ===');
  log(`  User Display Name : ${displayName}`);
  log(`  Dry Run Mode      : ${dryRun ? 'YES (No changes will be written)' : 'NO'}`);
  log(`  Skip Extensions   : ${skipExtensions ? 'YES' : 'NO'}`);
  log(`  Source Repository : ${repoRoot}\n`);

  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Full setup requires Node.js >=24 (agent-browser and MCP runtime)');
  const invalidName = typeof displayName !== 'string' || !displayName.trim() || /[\r\n]/.test(displayName) || displayName.length > 80;
  if (invalidName) throw new Error('Name must be one nonempty line, at most 80 characters');
  const isolated = !!customRoots.userProfile;
  const extensionCatalog = readJsonFile(path.join(repoRoot, 'config/extensions.json'));
  const selectedExtensions = extensionProfiles.selectExtensions(extensionCatalog, extensionProfile);
  const extensionPolicy = cleanExtensions
    ? '; verified required packages are reused; other user extensions are archived.'
    : '; unrelated existing extensions are retained.';
  log('  Extension profile: ' + extensionProfile + extensionPolicy);
  if (!isolated && !dryRun && !envPaths.cliPath) throw new Error('VS Code not found. Open the installed IDE or set VSCODE_INSTALL_DIR to its folder, then rerun setup.');
  if (envPaths.ideRoot) log('  VS Code installation: ' + envPaths.ideRoot);
  const failures = [];
  log('[0/10] Validating existing profile JSON...');
  const mcpFile = envPaths.mcpJson;
  const editorProfile = path.join(envPaths.workstationConfigDir, 'workstation-setup/editor-profile.json');
  const installOptionsFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/install-options.json');
  const skillInventoryFile = path.join(envPaths.workstationConfigDir, 'skill-inventory.json');
  payload.guard(path.dirname(editorProfile), path.basename(editorProfile));
  payload.guard(path.dirname(installOptionsFile), path.basename(installOptionsFile));
  payload.guard(path.dirname(skillInventoryFile), path.basename(skillInventoryFile));
  const previousProfile = fs.existsSync(editorProfile) ? readJsonFile(editorProfile) : null;
  if (fs.existsSync(installOptionsFile)) readJsonFile(installOptionsFile);
  const localeCache = languageCacheFile(envPaths);
  if (fs.existsSync(localeCache)) readJsonFile(localeCache, { emptyValue: {} });
  const originalFiles = new Map([editorProfile, installOptionsFile, skillInventoryFile].map(target => [target, fs.existsSync(target) ? fs.readFileSync(target) : null]));
  const profileTargets = [
    envPaths.settingsJson, envPaths.keybindingsJson, envPaths.argvJson,
    path.join(envPaths.workstationDir, 'WORKSTATION.md'), mcpFile,
  ];
  for (const target of profileTargets) {
    payload.guard(path.dirname(target), path.basename(target));
    originalFiles.set(target, fs.existsSync(target) ? fs.readFileSync(target) : null);
  }
  for (const target of [mcpFile]) {
    if (fs.existsSync(target)) {
      const config = readJsonFile(target, { jsonc: true, emptyValue: {} });
      const invalidConfig = !config || typeof config !== 'object' || Array.isArray(config);
      const servers = config?.servers;
      const invalidServers = servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers));
      if (invalidConfig || invalidServers) throw new Error('Invalid MCP config shape in "' + target + '"; no changes made');
    }
  }
  for (const target of [envPaths.settingsJson, envPaths.keybindingsJson, envPaths.argvJson]) {
    if (fs.existsSync(target)) {
      const parsed = readJsonFile(target, { jsonc: true, emptyValue: target === envPaths.keybindingsJson ? [] : {} });
      const invalid = target === envPaths.keybindingsJson
        ? !Array.isArray(parsed) : !parsed || typeof parsed !== 'object' || Array.isArray(parsed);
      if (invalid) throw new Error('Invalid settings/keybindings JSON shape in "' + target + '"; no changes made');
    }
  }
  const setupSettings = expectedSettings(envPaths, repoRoot, { quietCompletion });
  const setupBindings = readJsonFile(path.join(repoRoot, 'config/keybindings.json'));
  if (!Array.isArray(setupBindings)) throw new Error('Source keybindings must contain an array');
  const setupArgv = readJsonFile(path.join(repoRoot, 'config/argv.json'));
  if (!setupArgv || typeof setupArgv !== 'object' || Array.isArray(setupArgv)) throw new Error('Source argv must contain an object');
  const globalInstructions = fs.readFileSync(path.join(repoRoot, 'rules/WORKSTATION.template.md'));
  const mcpTemplate = JSON.parse(homeTemplate(envPaths, 'config/mcp/active.template.json', repoRoot));
  const currentMcp = fs.existsSync(mcpFile) ? readJsonFile(mcpFile, { jsonc: true, emptyValue: {} }) : {};
  const mergedMcp = updateMcpConfig(currentMcp, mcpTemplate);
  const collectedPayload = payload.collectPayload(repoRoot, displayName);
  payload.validateSourcePayload(repoRoot, collectedPayload);
  const payloadPlan = payload.planPayload(envPaths, repoRoot, displayName, { plans: collectedPayload });
  const preflightCache = verifySourceIntegrity(repoRoot, envPaths, selectedExtensions, { skipExtensions, skipFont, isolated, verifyFonts: options.verifyFonts === true, log });

  // --reset-profile starts settings and shortcuts from an empty file: every earlier value
  // (theme, fonts and personal keys included) goes to the pre-install backup only.
  const currentSettings = resetProfile ? {} : fs.existsSync(envPaths.settingsJson) ? readJsonFile(envPaths.settingsJson, { jsonc: true, emptyValue: {} }) : {};
  const appearanceMigration = appearanceMigrations.migrateAppearance(currentSettings, previousProfile);
  Object.assign(setupSettings, managedLanguageSettings(currentSettings, setupSettings));
  // expectedSettings() already removed the mode-specific keys for ordinary installs.
  if (quietCompletion) Object.assign(setupSettings, quiet.mergeQuietSettings(setupSettings, quiet.quietSettings(currentSettings)));
  for (const key of Object.keys(setupSettings)) {
    if (!Object.hasOwn(currentSettings, key)) continue;
    // --apply-profile (README command 2) sets every managed value; only the user's own
    // appearance choices stay, and the editor profile carries them so the helper keeps them too.
    if (applyProfile && !isPersonalSetting(key, currentSettings[key])) continue;
    // The README modes always set AI suggestions off and the 1-second Auto Save, whatever an older profile holds.
    if (quietCompletion && (QUIET_MANAGED_KEYS.has(key) || key.startsWith('['))) continue;
    // Object-valued settings (color customizations, language blocks, sharing
    // lists) must reach mergeSettings as the managed value: replacing them
    // with the user's copy here would drop every managed addition on upgrade.
    if (currentSettings[key] && typeof currentSettings[key] === 'object') continue;
    if (isRetiredManagedValue(key, currentSettings[key])) continue;
    const previousValue = appearanceMigration.settings[key];
    setupSettings[key] = key === 'extensions.autoUpdate' && typeof previousValue === 'boolean'
      ? (previousValue ? 'on' : 'off') : structuredClone(previousValue);
  }
  const mergedSettings = mergeSettings(appearanceMigration.settings, setupSettings,
    { userLanguageOverrides: !applyProfile && !quietCompletion });
  for (const key of Object.keys(currentSettings)) {
    if (key === 'chat.tools.terminal.autoApprove' || Object.hasOwn(mergedSettings, key) || isRetiredSetting(key)) continue;
    mergedSettings[key] = structuredClone(currentSettings[key]);
  }
  // Preserve merged array-valued personal keys in editor-profile.json so workstation-stability
  // keeps user entries on restart instead of resetting them back to defaults.
  for (const arrayKey of ['workbench.settings.applyToAllProfiles', 'errorLens.enabledDiagnosticLevels']) {
    if (Object.hasOwn(setupSettings, arrayKey) && Object.hasOwn(currentSettings, arrayKey) && Array.isArray(mergedSettings[arrayKey])) {
      setupSettings[arrayKey] = structuredClone(mergedSettings[arrayKey]);
    }
  }
  const currentBindings = resetProfile ? [] : fs.existsSync(envPaths.keybindingsJson) ? readJsonFile(envPaths.keybindingsJson, { jsonc: true, emptyValue: [] }) : [];
  const mergedBindings = applyProfile ? mergeKeybindings(currentBindings, setupBindings) : mergeKeybindings(setupBindings, currentBindings);
  const currentArgv = fs.existsSync(envPaths.argvJson) ? readJsonFile(envPaths.argvJson, { jsonc: true, emptyValue: {} }) : {};
  const mergedArgv = { ...setupArgv, ...currentArgv };
  const setupVersion = readJsonFile(path.join(repoRoot, 'package.json')).version;
  const installedOptions = { schema: 1, extensionProfile, setupVersion };
  const starterMarker = path.join(envPaths.userSettingsDir, 'globalStorage', 'workstation.aster-appearance', 'starter-studio-shown');
  const starterAlreadyShown = fs.existsSync(starterMarker);
  const themeCustomized = typeof currentSettings['workbench.colorTheme'] === 'string'
    && previousProfile?.settings?.['workbench.colorTheme'] !== undefined
    && currentSettings['workbench.colorTheme'] !== previousProfile.settings['workbench.colorTheme'];
  const versionUpgraded = Boolean(previousProfile?.setupVersion && previousProfile.setupVersion !== setupVersion);
  const keepPendingOnboard = previousProfile?.onboardTheme === true && !starterAlreadyShown && !themeCustomized && !versionUpgraded;
  const profileRequest = {
    schema: 1, requestId: crypto.randomUUID(), setupVersion,
    locale: typeof mergedArgv.locale === 'string' ? mergedArgv.locale : 'ru',
    onboardTheme: resetProfile || originalFiles.get(envPaths.settingsJson) === null || keepPendingOnboard,
    preserveExisting: !applyProfile && !resetProfile && !quietCompletion, settings: setupSettings,
  };
  let preview;
  if (dryRun) {
    const before = resetProfile && fs.existsSync(envPaths.settingsJson)
      ? readJsonFile(envPaths.settingsJson, { jsonc: true, emptyValue: {} }) : currentSettings;
    const settings = [...new Set([...Object.keys(before), ...Object.keys(mergedSettings)])]
      .filter(key => !isDeepStrictEqual(before[key], mergedSettings[key])).sort();
    const packages = extensions.previewExtensionVersions(skipExtensions ? [] : selectedExtensions, envPaths,
      { checkMarketplace: options.previewUpdate && !isolated, log });
    preview = { settings, extensions: packages, retire: [] };
    log('  Settings that would change: ' + (settings.join(', ') || 'none'));
    for (const item of packages) log('  ' + item.action + ': ' + item.id + ' (' + (item.from || 'absent') + ' -> ' + (item.to || 'compatible Marketplace version') + ')');
  }
  const managedFilePlan = [
    [envPaths.settingsJson, JSON.stringify(mergedSettings, null, 2)],
    [envPaths.keybindingsJson, JSON.stringify(mergedBindings, null, 2)],
    [envPaths.argvJson, JSON.stringify(mergedArgv, null, 2)],
    [path.join(envPaths.workstationDir, 'WORKSTATION.md'), globalInstructions],
    [mcpFile, JSON.stringify(mergedMcp, null, 2)],
    [installOptionsFile, JSON.stringify(installedOptions, null, 2)],
  ];
  for (const [target] of managedFilePlan) if (!originalFiles.has(target)) throw new Error('Managed file is missing its preflight snapshot: ' + target);
  const assertUnchanged = target => assertFileSnapshot(target, originalFiles.get(target));
  for (const target of originalFiles.keys()) assertUnchanged(target);
  const writeManaged = (target, content) => {
    assertUnchanged(target);
    return writeIfChanged(target, content);
  };
  const writeManagedJson = (target, value) => writeManaged(target, JSON.stringify(value, null, 2));
  const profileRequestChanged = profileNeedsBackup(previousProfile, profileRequest)
    || !/^[a-f0-9-]{36}$/.test(previousProfile?.requestId || '');
  const skillInventoryMissing = !fs.existsSync(skillInventoryFile);
  const profileFilesChanged = managedFilePlan.some(([target, content]) => fileNeedsWrite(target, content))
    || profileRequestChanged || skillInventoryMissing;
  const needsBackup = profileFilesChanged || payloadPlan.writes.length > 0 || payloadPlan.removals.length > 0;
  let backupInfo = null;
  if (!dryRun && needsBackup) {
    log('[1/10] Creating pre-install backup...');
    try {
      backupInfo = createBackup(envPaths, 'pre-install');
      options.onBackup?.(backupInfo);
      log(`  Backup created at: ${backupInfo.backupDir}`);
    } catch (err) {
      throw new Error('Backup failed; installation stopped before changes: ' + err.message);
    }
  } else if (dryRun) {
    log('[1/10] [DRY-RUN] Skipping pre-install backup.');
  } else {
    log('[1/10] Managed configuration is unchanged; keeping existing backups without creating another copy.');
  }

  const inventoryCache = !skipExtensions && !isolated && !dryRun && envPaths.cliPath && fs.existsSync(envPaths.cliPath)
    ? extensions.createInventoryCache(envPaths.cliPath, envPaths.extensionsDir)
    : null;
  const dirCache = !skipExtensions ? extensions.createExtensionsDirCache(envPaths.extensionsDir) : null;

  log('\n[2/10] Installing Git Branch Panel and verifying fonts...');
  if (cleanExtensions) {
    options.prepareExtensionReset(selectedExtensions, { inventoryCache, dirCache });
    preflightCache.verifiedInstalled.clear();
    inventoryCache?.invalidate();
    dirCache?.invalidate();
  }
  const panelSourceDir = path.join(repoRoot, 'extensions', 'git-branch-panel');
  const quietOutput = Boolean(options.quiet);
  if (!skipExtensions && fs.existsSync(panelSourceDir)) {
    try {
      const panel = extensions.installCustomGithubPanel(envPaths.cliPath, envPaths.extensionsDir, panelSourceDir, {
        dryRun, log, isolated, quiet: quietOutput,
        backupsDir: envPaths.backupsDir, cache: preflightCache, hashSource: preflightCache.hashSource,
        inventoryCache, dirCache,
      });
      if (!panel.success) failures.push('Workstation GitHub Panel not registered' + (panel.error ? ': ' + panel.error : ''));
    } catch (err) {
      failures.push('Custom extension: ' + err.message);
    }
  }

  let font = null;
  if (skipFont || isolated) {
    font = { installed: false, skipped: true, reason: isolated ? 'Isolated test profile: no system font changes' : '--skip-font' };
    log('  Font skipped: ' + font.reason);
  } else {
    try {
      font = fonts.ensureJetBrainsMono({ dryRun, log, repoRoot, envPaths });
      if (font.skipped) { log('  ' + font.reason); failures.push(font.reason); }
    } catch (error) { font = { installed: false, error: error.message }; failures.push('Font: ' + error.message); log('  ✗ ' + error.message); }
    if (!skipExtensions) log('  Aster font families are registered from the installed Aster Atelier package (step 8).');
  }

  log('\n[3/10] Configuring Editor Settings (settings.json)...');

  if (dryRun) {
    log(`  [DRY-RUN] Would restore ${Object.keys(setupSettings).length} exact settings into ${envPaths.settingsJson}`);
  } else {
    const changed = writeManagedJson(envPaths.settingsJson, mergedSettings);
    if (appearanceMigration.removed.length) log('  Moved older appearance settings to the current profile: ' + appearanceMigration.removed.join(', '));
    log(changed ? `  Managed settings applied; personal settings and command denials preserved in ${envPaths.settingsJson}`
      : `  Managed settings already match; verified without rewriting ${envPaths.settingsJson}`);
  }

  log('\n[4/10] Configuring Keybindings (keybindings.json)...');
  const sourceKeybindingsPath = path.join(repoRoot, 'config', 'keybindings.json');
  if (fs.existsSync(sourceKeybindingsPath)) {
    if (dryRun) {
      log(`  [DRY-RUN] Would restore ${setupBindings.length} exact keybindings to ${envPaths.keybindingsJson}`);
    } else {
      const changed = writeManagedJson(envPaths.keybindingsJson, mergedBindings);
      log(changed ? '  Managed keybindings applied; unrelated shortcuts preserved.' : '  Managed keybindings already match; no file rewrite needed.');
    }
  }

  log('\n[5/10] Configuring IDE Locale (argv.json)...');
  const sourceArgvPath = path.join(repoRoot, 'config', 'argv.json');
  if (fs.existsSync(sourceArgvPath)) {
    if (dryRun) {
      log(`  [DRY-RUN] Would update ${envPaths.argvJson}`);
    } else {
      const changed = writeManagedJson(envPaths.argvJson, mergedArgv);
      log(changed ? '  IDE argv.json updated successfully.' : '  IDE locale settings already match; no file rewrite needed.');
    }
  }

  log('\n[6/10] Updating managed global instructions...');
  const globalFile = path.join(envPaths.workstationDir, 'WORKSTATION.md');
  const instructionsChanged = !dryRun && writeManaged(globalFile, globalInstructions);
  log('  Global instructions: ' + (dryRun ? 'preview' : instructionsChanged ? 'current VS Code snapshot applied' : 'already match; verified without copying'));
  log('\n[7/10] Updating skills, rules, agents and runtime files...');
  const payloadResult = payload.applyPayload(envPaths, payloadPlan, { dryRun });
  const skillsSourceDir = path.join(repoRoot, 'skills');
  const skillNames = fs.readdirSync(skillsSourceDir).filter(name => fs.existsSync(path.join(skillsSourceDir, name, 'SKILL.md'))).sort();
  if (payloadResult.changed.length) {
    for (const [index, name] of skillNames.entries()) {
      const progress = Math.round(100 * (index + 1) / skillNames.length);
      log('  Skill [' + (index + 1) + '/' + skillNames.length + '] ' + progress + '%: ' + name);
    }
  } else log('  All ' + skillNames.length + ' skills and ' + payloadPlan.expectedCount + ' managed payload files verified; 0 changed, no copies needed.');
  log('  Payload files changed: ' + payloadResult.changed.length + '; obsolete removed: ' + payloadResult.removed.length + '; edited obsolete preserved: ' + payloadResult.preserved.length);
  if (payloadResult.backup) log('  Private payload backup: ' + payloadResult.backup);
  for (const kept of payloadResult.preserved) log('  Preserved edited old file: ' + kept);
  if (!dryRun) {
    const installedSkills = fs.readdirSync(envPaths.workstationSkillsDir).filter(name => {
      return /^[a-z0-9][a-z0-9-]*$/.test(name) && fs.existsSync(path.join(envPaths.workstationSkillsDir, name, 'SKILL.md'));
    }).sort();
    writeManagedJson(skillInventoryFile, { skills: installedSkills });
  }
  try {
    ensureMcpRuntime(path.join(envPaths.workstationConfigDir, 'mcp-runtime'), { dryRun, isolated, quiet: Boolean(options.quiet), repoRoot, log });
  } catch (error) {
    failures.push('MCP runtime: ' + error.message);
    log('  Failed to provision local MCP runtimes: ' + error.message);
  }

  if (!dryRun) writeManagedJson(mcpFile, mergedMcp);

  log('\n[8/10] Installing editor extensions...');
  if (!skipExtensions && !isolated && envPaths.cliPath && fs.existsSync(envPaths.cliPath)) {
    const extListFile = path.join(repoRoot, 'config', 'extensions.json');
    if (fs.existsSync(extListFile)) {
      const galleryResult = extensions.installGalleryExtensions(envPaths.cliPath, selectedExtensions, {
        dryRun, log, quiet: quietOutput, extensionsDir: envPaths.extensionsDir, target: extensions.galleryTarget(envPaths),
        backupsDir: envPaths.backupsDir, inventoryCache, dirCache,
      });
      failures.push(...galleryResult.failures);
    }
  } else if (skipExtensions) {
    log('  Skipping all extension installation as requested.');
  } else if (isolated) {
    log('  Isolated profile: gallery CLI skipped; local helpers copied only to the fixture.');
  } else {
    log('  VS Code CLI not found. Extensions can be installed later via Extension Manager.');
    failures.push('VS Code CLI missing: extensions not installed');
  }

  const helperSourceDir = path.join(repoRoot, 'extensions/workstation-stability');
  if (!skipExtensions && fs.existsSync(helperSourceDir)) {
    try {
      const helper = extensions.installStabilityHelper(envPaths.cliPath, envPaths.extensionsDir, helperSourceDir, {
        dryRun, log, isolated,
        backupsDir: envPaths.backupsDir, preflightStabilityVsix: preflightCache.stabilityVsix,
        inventoryCache, dirCache,
      });
      if (!helper.success) failures.push('Stability helper not registered');
    } catch (error) { failures.push('Stability helper: ' + error.message); }
  }

  if (!skipExtensions) {
    try {
      const result = appearance.installAppearance(envPaths.cliPath, envPaths.extensionsDir,
        path.join(repoRoot, 'extensions/aster-appearance'), {
          dryRun, log, isolated,
          backupsDir: envPaths.backupsDir, cache: preflightCache, hashSource: preflightCache.hashSource,
          inventoryCache, dirCache,
        });
      if (!result.success) failures.push('Aster Atelier: ' + result.reason);
      else if (!skipFont && !isolated) {
        // The font files come from the installed, hash-verified package, not from the download.
        // A dry run installs nothing, so it reads only the font list of the download.
        try {
          fonts.ensureAsterFonts({
            dryRun, log, repoRoot, envPaths,
            asterRoot: dryRun ? undefined : appearance.installedFolder(envPaths.extensionsDir, path.join(repoRoot, 'extensions/aster-appearance')),
          });
        } catch (error) { failures.push('Aster fonts: ' + error.message); log('  ✗ ' + error.message); }
      }
    } catch (error) { failures.push('Aster Atelier: ' + error.message); }
    try {
      const calmTypeScript = extensions.installBundledCalmTypeScript(envPaths.cliPath, envPaths.extensionsDir,
        path.join(repoRoot, 'extensions/calm-typescript'), {
          dryRun, log, isolated,
          backupsDir: envPaths.backupsDir, cache: preflightCache, hashSource: preflightCache.hashSource,
          inventoryCache, dirCache,
        });
      if (!calmTypeScript.success) failures.push('Calm TypeScript: ' + calmTypeScript.reason);
    } catch (error) { failures.push('Calm TypeScript: ' + error.message); }
  }

  if (!skipExtensions && failures.length === 0) {
    try {
      const retirement = extensions.retireLegacyExtensions(envPaths, { dryRun, isolated, log, inventoryCache, dirCache });
      if (preview) preview.retire = retirement.wouldRetire || [];
    } catch (error) { failures.push('Retired extensions: ' + error.message); }
  }

  try {
    const language = ensureRussianLanguagePack(envPaths, { dryRun, allowMissing: isolated || skipExtensions });
    log('  Russian display language: ' + (language.verified ? 'installed translations and startup cache verified; full IDE restart required.'
      : language.dryRun ? '[DRY-RUN] Would verify installed translations and rebuild the startup language cache.' : language.reason));
  } catch (error) { failures.push('Russian language: ' + error.message); log('  ' + error.message); }

  log('\n[9/10] Browser CLI and runtime (live download output)...');
  if (!skipAgentBrowser && !isolated) {
    try {
      const browserMetadata = JSON.parse(fs.readFileSync(path.join(repoRoot, 'skills', 'agent-browser', 'metadata.json'), 'utf8'));
      ensureAgentBrowser({ dryRun, log, quiet: quietOutput, envPaths, version: browserMetadata.version });
    } catch (error) { failures.push('Browser: ' + error.message); log('  ✗ ' + error.message); }
  }

  log('\n[10/10] Verifying the VS Code profile...');
  let inventoryReport = null;
  if (!dryRun && failures.length === 0) {
    inventoryReport = profileInventory.verifyProfileInventory(envPaths, {
      repoRoot,
      displayName,
      extensionProfile,
      mergedSettings,
      mergedBindings,
      payloadItems: collectedPayload,
      installedExtensions: inventoryCache?.has() ? inventoryCache.peek() : undefined,
      requireLocalExtensions: !skipExtensions,
      mandatoryFiles: [
        envPaths.settingsJson,
        envPaths.keybindingsJson,
        envPaths.argvJson,
        path.join(envPaths.workstationDir, 'WORKSTATION.md'),
        mcpFile,
        skillInventoryFile,
      ],
      selectedExtensions,
      skipExtensions,
      skipFont,
      isolated,
    });
    failures.push(...inventoryReport.issues);
  }
  if (!dryRun && failures.length === 0) {
    writeManagedJson(installOptionsFile, installedOptions);
    if (profileRequestChanged) {
      writeManagedJson(editorProfile, profileRequest);
      log('  Editor profile queued: the bundled helper applies and verifies it in the active IDE profile after restart.');
    }
  }
  log('====================================================');
  log(failures.length ? 'Setup incomplete: ' + failures.join('; ') : dryRun ? '✓ Preview complete; no setup files changed.' : '✓ Setup files applied; runtime chat/auth require separate verification.');
  if (inventoryReport) {
    log(`  Profile inventory: expected=${inventoryReport.expected}, verified=${inventoryReport.verified}, excluded=${inventoryReport.intentionallyExcluded}, failed=${inventoryReport.failed}, unverified=${inventoryReport.unverified}`);
  }
  if (backupInfo) {
    log(`✓ Pre-install backup saved at: ${backupInfo.backupDir}`);
  }
  log('★ IMPORTANT NEXT STEPS:');
  log('  1. Save your work, fully close every VS Code window, then reopen the IDE. Russian display language requires a full restart.');
  log('  2. VS Code MCP launchers are registered; use the client’s approval dialog when starting a server.');
  log(font && font.installed ? '  3. Font: JetBrains Mono installed/verified; editor and terminal select it through settings.json.' : '  3. Font: ' + (font?.reason || font?.error || 'not installed'));
  log('====================================================\n');

  return { success: failures.length === 0, failures, ...(preview ? { preview } : {}), backupInfo, payload: payloadResult, dryRun, font, inventory: inventoryReport };
}

function compactWindowsPathEnv(env, nodeExe = process.execPath) {
  if (process.platform !== 'win32') return env;
  const result = { ...env };
  const pathKeys = Object.keys(result).filter(key => key.toLowerCase() === 'path');
  const raw = pathKeys.map(key => result[key]).filter(Boolean).join(';');
  const seen = new Set();
  const entries = [];
  for (const item of [nodeExe ? path.dirname(nodeExe) : '', ...raw.split(';')]) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(trimmed);
  }
  for (const key of pathKeys) delete result[key];
  result.Path = entries.join(';');
  return result;
}

function isolatedAgentBrowserBin(envPaths) {
  const base = envPaths?.workstationConfigDir || (envPaths?.userProfile ? path.join(envPaths.userProfile, '.vscode-workstation', 'config') : null);
  return base ? path.join(base, 'agent-browser-runtime', 'node_modules', '.bin') : null;
}

function ensureAgentBrowser(options = {}) {
  const { dryRun = false, log = console.log, version = '0.38.1', run = execSync,
    env = process.env, envPaths = getEnvironmentPaths(), force = false } = options;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid agent-browser version');
  log('\nVerifying agent-browser CLI and browser runtime...');
  if (dryRun) {
    log('  [DRY-RUN] Would verify the CLI, reuse configured/cached Chrome or Edge, and download Chrome only when no runtime exists.');
    return { dryRun: true };
  }
  const hasExplicitPrefix = Boolean(env.npm_config_prefix || env.NPM_CONFIG_PREFIX);
  const isolatedBin = !hasExplicitPrefix ? isolatedAgentBrowserBin(envPaths) : null;
  const isolatedPrefix = isolatedBin ? path.resolve(isolatedBin, '..', '..') : null;
  const rawEnv = isolatedBin
    ? { ...env, Path: isolatedBin + path.delimiter + (env.Path || env.PATH || ''), PATH: isolatedBin + path.delimiter + (env.PATH || env.Path || '') }
    : env;
  const commandEnv = compactWindowsPathEnv(rawEnv, envPaths?.nodeExe || process.execPath);

  let cliInstalled = false;
  let abVersion = '';
  try {
    abVersion = run('agent-browser --version', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: commandEnv,
    }).trim();
    cliInstalled = abVersion === 'agent-browser ' + version;
    log(`  agent-browser CLI reports ${abVersion}.`);
  } catch {
    cliInstalled = false;
  }

  if (!cliInstalled) {
    if (isolatedPrefix) {
      if (/["%\r\n]/.test(isolatedPrefix)) throw new Error('Unsupported isolated runtime path characters');
      log(`  Installing pinned agent-browser@${version} in isolated VS Code runtime (${isolatedPrefix})...`);
      try {
        fs.mkdirSync(isolatedPrefix, { recursive: true });
        run(`npm install --prefix "${isolatedPrefix}" --no-audit --no-fund agent-browser@${version}`, {
          encoding: 'utf8',
          stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
          env: commandEnv,
        });
        const verified = run('agent-browser --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: commandEnv }).trim();
        if (verified !== 'agent-browser ' + version) throw new Error('CLI version mismatch after isolated installation');
        log('  agent-browser CLI installed in isolated VS Code runtime and version verified.');
      } catch (error) {
        throw new Error(`Failed to install isolated agent-browser CLI: ${error.message}.`);
      }
    } else {
      log('  Installing the pinned agent-browser CLI via npm...');
      try {
        run('npm install -g agent-browser@' + version, { encoding: 'utf8', stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: commandEnv });
        const verified = run('agent-browser --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: commandEnv }).trim();
        if (verified !== 'agent-browser ' + version) throw new Error('CLI version mismatch after installation');
        log('  agent-browser CLI installed and version verified.');
      } catch (error) {
        throw new Error(`Failed to install agent-browser CLI: ${error.message}. Please install manually using: npm install -g agent-browser@${version}`);
      }
    }
  }

  let runtime = browser.findBrowserRuntime({ env: commandEnv, envPaths });
  if (!runtime) {
    log('  No usable browser executable found; downloading Chrome via agent-browser install...');
    try { run('agent-browser install', { stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: commandEnv }); }
    catch (error) { throw new Error('Browser download failed: ' + error.message + '. Existing settings remain installed; retry with Chrome or Edge installed.'); }
    runtime = browser.findBrowserRuntime({ env: commandEnv, envPaths });
    if (!runtime) throw new Error('Browser installer finished without a usable executable');
  }
  log(`  Using ${runtime.source}: ${runtime.executable}`);
  if (!force && browser.matchesVerifiedStamp(envPaths, version, runtime.executable)) {
    browser.configureBrowserRuntime(runtime, envPaths, log);
    log('  Browser runtime matches verified fingerprint; skipping headless Chromium relaunch.');
    return { verified: true, cached: true, executable: runtime.executable, source: runtime.source };
  }
  const verified = browser.verifyBrowserRuntime(runtime, { run, env: commandEnv });
  browser.configureBrowserRuntime(runtime, envPaths, log);
  browser.saveVerifiedStamp(envPaths, version, runtime.executable);
  log('  Browser opened and closed an isolated test page successfully.');
  return verified;
}

const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function acquireInstallLock(lock) {
  const dir = path.dirname(lock);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = JSON.stringify({ pid: process.pid, started: new Date().toISOString() });
  const temp = path.join(dir, `.${path.basename(lock)}-${crypto.randomUUID()}.tmp`);

  const linkAtomic = () => {
    fs.writeFileSync(temp, token, { mode: 0o600 });
    try {
      try {
        fs.linkSync(temp, lock);
        return true;
      } catch (err) {
        if (err.code === 'EEXIST') return false;
        if (['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(err.code)) {
          let fd;
          try {
            fd = fs.openSync(lock, 'wx', 0o600);
            fs.writeFileSync(fd, token);
            return true;
          } catch (openErr) {
            if (openErr.code === 'EEXIST') return false;
            throw openErr;
          } finally {
            if (fd !== undefined) fs.closeSync(fd);
          }
        }
        throw err;
      }
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (linkAtomic()) {
      return {
        release() {
          try {
            if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
          } catch {}
        },
      };
    }
    let oldBytes = '';
    for (let waitAttempt = 0; waitAttempt < 4; waitAttempt++) {
      try { oldBytes = fs.readFileSync(lock, 'utf8'); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
      if (oldBytes.length > 0) break;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (!stat || Date.now() - stat.mtimeMs > 2000) break;
      sleepMs(50);
    }
    if (!fs.existsSync(lock)) continue;
    let old;
    try { old = JSON.parse(oldBytes); } catch { throw new Error('Invalid interrupted setup lock; inspect ' + lock); }
    if (!Number.isSafeInteger(old.pid) || old.pid < 1) throw new Error('Invalid setup lock PID');
    try {
      process.kill(old.pid, 0);
      throw new Error('Another setup is running: ' + lock);
    } catch (aliveError) {
      if (aliveError.code !== 'ESRCH') throw aliveError;
    }
    if (!fs.existsSync(lock)) continue;
    if (fs.readFileSync(lock, 'utf8') !== oldBytes) throw new Error('Setup lock changed; retry later');
    const stale = path.join(dir, `.${path.basename(lock)}-stale-${crypto.randomUUID()}`);
    try {
      fs.renameSync(lock, stale);
      fs.unlinkSync(stale);
    } catch (renameErr) {
      if (renameErr.code !== 'ENOENT') throw renameErr;
    }
  }
  throw new Error('Another setup is running: ' + lock);
}

function runInstaller(options = {}) {
  const roots = { ...options.customRoots };
  if (options.rulesOnly && options.home) roots.userProfile = options.home;
  const env = getEnvironmentPaths(roots);
  if (options.cleanExtensions && (options.skipExtensions || options.rulesOnly || (options.extensionProfile && options.extensionProfile !== 'full'))) {
    throw new Error('--clean-extensions requires a full extension installation');
  }
  if (options.cleanExtensions && !options.customRoots?.userProfile && isVsCodeRunning()) {
    throw new Error('Clean extensions requires every VS Code window to be closed normally. Run this mode from a separate PowerShell window; no setup changes made.');
  }
  function execute() {
    let reset = null;
    let createdBackup = null;
    const isolatedProfile = !!options.customRoots?.userProfile;
    const rollbackExtensions = () => {
      if (!reset || options.dryRun) return null;
      const restored = reset.restore();
      (options.log || console.log)('  Previous extension packages and registration restored after setup failure. Backup: ' + reset.backup);
      return restored;
    };
    const rollbackProfile = () => {
      if (!createdBackup || options.dryRun) return null;
      const restored = restoreBackup(createdBackup.backupDir, env);
      if (restored && restored.success === false) {
        throw new Error(restored.reason || 'Profile backup restore returned failure');
      }
      (options.log || console.log)('  Previous profile settings and files restored after setup failure. Backup: ' + createdBackup.backupDir);
      return { ...restored, restoredFiles: restored?.restored || [], restored: true, backup: createdBackup.backupDir };
    };
    try {
      const result = runInstallerCore({ ...options,
        onBackup(info) { createdBackup = info; },
        prepareExtensionReset(selectedExtensions, caches = {}) {
          const reusable = extensions.selectCleanExtensionPackages(env, selectedExtensions,
            { isolated: isolatedProfile, inventoryCache: caches.inventoryCache, dirCache: caches.dirCache });
          reset = extensionReset.beginExtensionReset(env, { dryRun: options.dryRun,
            isolated: isolatedProfile, log: options.log || console.log, ...reusable });
        } }, env);
      if (reset && !options.dryRun) result.extensionReset = result.success ? reset.commit() : rollbackExtensions();
      if (result.success && !options.dryRun) {
        try {
          result.prunedBackups = pruneBackups(env, { protect: [createdBackup?.backupDir] });
          if (result.prunedBackups.removed.length) (options.log || console.log)('  Old setup backups removed (newest ' + result.prunedBackups.keep + ' of each kind kept): ' + result.prunedBackups.removed.length);
        } catch (error) { (options.log || console.log)('  [NOTE] Old backups were not pruned: ' + error.message); }
      }
      if (!result.success && !options.dryRun && createdBackup) {
        try {
          result.backupRestored = rollbackProfile();
        } catch (restoreError) {
          result.failures.push('Rollback failed: ' + restoreError.message);
        }
      }
      return result;
    } catch (error) {
      const rollbackErrors = [];
      try { rollbackExtensions(); } catch (restoreError) { rollbackErrors.push('extensions: ' + restoreError.message); }
      try { rollbackProfile(); } catch (restoreError) { rollbackErrors.push('profile: ' + restoreError.message); }
      if (rollbackErrors.length) throw new Error(error.message + '; rollback failed: ' + rollbackErrors.join('; '));
      throw error;
    }
  }
  if (!options.rulesOnly && !options.customRoots?.userProfile) {
    systemResources.preflightResources(env, { log: options.log });
  }
  if (options.dryRun) return execute();
  const lock = payload.guard(env.workstationConfigDir, 'workstation-setup/install.lock');
  const lease = acquireInstallLock(lock);
  try { return execute(); }
  finally { lease.release(); }
}

module.exports = { runInstaller, ensureAgentBrowser, ensureMcpRuntime, verifyMcpRuntime, updateMcpConfig, verifySourceIntegrity, verifyInstalledCompleteness, acquireInstallLock };
