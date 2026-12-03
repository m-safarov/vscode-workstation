'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const { execSync } = require('child_process');
const { isDeepStrictEqual } = require('node:util');
const { getEnvironmentPaths } = require('./paths');
const { parseJsonc, readJsonFile } = require('./jsonc');
const { getInstalledExtensions } = require('./extensions');
const { expectedSettings, homeTemplate, languageCacheFile } = require('./profile-settings');
const { verifyMcpRuntime } = require('./profile-inventory');
const profileInventory = require('./profile-inventory');
const memory = require('./system-resources');
const payload = require('./owned-files');
const extensionProfiles = require('./extension-profiles');
const browser = require('./browser-runtime');
const asterFonts = require('../extensions/aster-appearance/fonts.json');
const fontManifest = require('../config/font.json');

function runDoctor(options = {}) {
  const startedAt = Date.now();
  const envPaths = getEnvironmentPaths(options.customRoots);
  const log = options.log || console.log;

  const checks = [];
  let lastCategory = '';
  function addCheck(category, name, status, detail = '') {
    checks.push({ category, name, status, detail });
    if (category !== lastCategory) {
      log(`  -- ${category} --`);
      lastCategory = category;
    }
    const icon = status === 'pass' ? '✓' : status === 'info' ? 'i' : status === 'warn' ? '⚠' : '✗';
    log(`  [${icon}] ${category} -> ${name}${detail ? ` (${detail})` : ''}`);
  }

  log('\n=== VS CODE WORKSTATION · Setup Doctor ===\n');
  addCheck('System', 'TypeScript memory budget', 'pass', memory.typeScriptMemoryLimit(envPaths.totalMemoryBytes) + ' MiB heap limit, selected from this computer RAM');

  addCheck('System', 'Windows OS', process.platform === 'win32' ? 'pass' : 'fail', process.platform);

  const nodeVersion = process.version;
  const major = parseInt(nodeVersion.slice(1).split('.')[0], 10);
  if (major >= 24) {
    addCheck('Node.js', 'Node Version', 'pass', nodeVersion);
  } else {
    addCheck('Node.js', 'Node Version', 'fail', `${nodeVersion} (requires Node >= 24)`);
  }

  try {
    const npmCommand = process.platform === 'win32' ? 'npm.cmd --version' : 'npm --version';
    const npmVersion = execSync(npmCommand,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
    addCheck('npm', 'npm Version', /^\d+\./.test(npmVersion) && Number(npmVersion.split('.')[0]) >= 10 ? 'pass' : 'fail',
      npmVersion + ' (requires npm >= 10)');
  } catch { addCheck('npm', 'npm Version', 'fail', 'npm not found in PATH'); }

  try {
    const gitVer = execSync('git --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
    addCheck('Git', 'Git CLI', 'pass', gitVer);
  } catch {
    addCheck('Git', 'Git CLI', 'fail', 'Git not found in PATH');
  }

  if (fs.existsSync(envPaths.gitBashPath)) {
    addCheck('Git', 'Git Bash Path', 'pass', envPaths.gitBashPath);
  } else {
    addCheck('Git', 'Git Bash Path', 'warn', `Not found at ${envPaths.gitBashPath}`);
  }

  if (envPaths.cliPath && fs.existsSync(envPaths.cliPath)) {
    addCheck('VS Code', 'IDE CLI', 'pass', envPaths.cliPath);
  } else {
    addCheck('VS Code', 'IDE CLI', 'warn', 'CLI not found. Check installation in LocalAppData');
  }

  if (fs.existsSync(envPaths.settingsJson)) {
    try {
      const content = fs.readFileSync(envPaths.settingsJson, 'utf8');
      const settings = parseJsonc(content);

      const hasPrettier = settings['editor.defaultFormatter'] === 'esbenp.prettier-vscode';
      const hasCursor = settings['editor.cursorSmoothCaretAnimation'] === 'on';
      const hasFormatOnSave = settings['editor.formatOnSave'] === true;

      addCheck('Settings', 'settings.json exists', 'pass', envPaths.settingsJson);
      addCheck('Settings', 'Prettier Formatter Default', hasPrettier ? 'pass' : 'warn');
      addCheck('Settings', 'Native Smooth Cursor', hasCursor ? 'pass' : 'warn');
      addCheck('Settings', 'Format On Save', hasFormatOnSave ? 'pass' : 'warn');
      const expected = expectedSettings(envPaths);
      const profileFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/editor-profile.json');
      if (fs.existsSync(profileFile)) {
        const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
        if (profile.schema === 1 && profile.settings && !Array.isArray(profile.settings) && typeof profile.settings === 'object') {
          for (const key of Object.keys(expected)) if (Object.hasOwn(profile.settings, key)) expected[key] = profile.settings[key];
        }
      }
      const { changed: changedSettings } = profileInventory.compareManagedSettings(settings, expected);
      addCheck('Settings', 'Managed editor settings', changedSettings.length ? 'fail' : 'pass',
        `${Object.keys(expected).length} expected; ${changedSettings.length} missing/different`
        + (changedSettings.length ? ': ' + changedSettings.slice(0, 8).join(', ') : ''));
      // A family chosen in Aster Atelier is as valid as the JetBrains Mono default.
      const families = new Set(['JetBrains Mono', ...asterFonts.map(font => font.family)]);
      const primary = key => String(settings[key] || '').split(',')[0].trim().replace(/^(['"])(.*)\1$/, '$2');
      const chosen = primary('editor.fontFamily');
      addCheck('Font', 'Bundled font selected for editor and terminal',
        families.has(chosen) && primary('terminal.integrated.fontFamily') === chosen ? 'pass' : 'warn', chosen || 'not set');
      if (!options.customRoots?.userProfile) {
        const fontDir = path.join(envPaths.localAppData, 'Microsoft', 'Windows', 'Fonts');
        // The Aster variable TTFs (setup 3.11+) or the 16 static TTFs older setups installed.
        const pinned = files => files.every(file => {
          const target = path.join(fontDir, file.name);
          return fs.existsSync(target) && crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') === file.sha256;
        });
        const set = [fontManifest.files, fontManifest.legacyFiles || []].find(files => files.length && pinned(files));
        const valid = Boolean(set);
        const fontDetail = valid ? set.length + ' checksums match; registration is verified during install'
          : 'Run full install again to install/verify the font; --skip-font preserves an existing font setup';
        addCheck('Font', 'Pinned user TTF files verified', valid ? 'pass' : 'warn', fontDetail);
      } else addCheck('Font', 'Windows font registration', 'warn', 'Not checked on this platform / isolated profile');
    } catch (e) {
      addCheck('Settings', 'settings.json parsed', 'fail', e.message);
    }
  } else {
    addCheck('Settings', 'settings.json exists', 'fail', 'Not created yet');
  }

  if (fs.existsSync(envPaths.keybindingsJson)) {
    try {
      const kb = parseJsonc(fs.readFileSync(envPaths.keybindingsJson, 'utf8'), []);
      if (!Array.isArray(kb)) throw new Error('keybindings.json must contain an array');
      const count = kb.length;
      addCheck('Settings', 'keybindings.json valid', 'pass', `${count} entries`);
      const expected = JSON.parse(fs.readFileSync(path.join(__dirname, '../config/keybindings.json'), 'utf8'));
      addCheck('Settings', 'Managed keybindings', expected.every(binding => kb.some(actual => isDeepStrictEqual(actual, binding))) ? 'pass' : 'fail');
    } catch (e) {
      addCheck('Settings', 'keybindings.json valid', 'fail', e.message);
    }
  } else {
    addCheck('Settings', 'keybindings.json valid', 'fail', 'Not created yet');
  }

  try {
    const argv = parseJsonc(fs.readFileSync(envPaths.argvJson, 'utf8'));
    addCheck('Settings', 'Display language preference', typeof argv.locale === 'string' && argv.locale.trim() ? 'pass' : 'fail',
      envPaths.argvJson + '; full IDE restart required; the editor helper checks the running language');
  } catch { addCheck('Settings', 'Russian display language selected', 'fail', 'Run full setup to write valid argv.json'); }
  try {
    const cache = JSON.parse(fs.readFileSync(languageCacheFile(envPaths), 'utf8'));
    const ready = typeof cache.ru?.translations?.vscode === 'string' && fs.existsSync(cache.ru.translations.vscode);
    const cacheDetail = ready ? 'Core translation file exists; running language is checked by the editor helper'
      : 'Rerun setup to rebuild the language cache';
    addCheck('Settings', 'Russian startup translation cache', ready ? 'pass' : 'fail', cacheDetail);
  } catch { addCheck('Settings', 'Russian startup translation cache', options.customRoots?.userProfile ? 'warn' : 'fail', 'Language cache absent/invalid; rerun full setup'); }

  const geminiMd = path.join(envPaths.workstationDir, 'WORKSTATION.md');
  if (fs.existsSync(geminiMd)) {
    const current = fs.readFileSync(geminiMd);
    const expected = fs.readFileSync(path.join(__dirname, '../rules/WORKSTATION.template.md'));
    addCheck('Rules', 'Global WORKSTATION.md', current.equals(expected) ? 'pass' : 'fail', geminiMd);
  } else {
    addCheck('Rules', 'Global WORKSTATION.md', 'fail', 'Not found in ~/.vscode-workstation/WORKSTATION.md');
  }

  for (const name of ['workstation-unified-design', 'workstation-unified-full-stack']) {
    const current = path.join(envPaths.workstationRulesDir, name + '.md');
    const expected = path.join(__dirname, '../rules', name + '.template.md');
    addCheck('Rules', name, fs.existsSync(current) && fs.readFileSync(current).equals(fs.readFileSync(expected)) ? 'pass' : 'warn');
  }
  for (const name of ['design.md', 'full-stack.md']) {
    const current = path.join(envPaths.workstationConfigDir, 'workstation-unified/guides', name);
    const expected = path.join(__dirname, '../resources/guides', name);
    addCheck('Guides', name, fs.existsSync(current) && fs.readFileSync(current).equals(fs.readFileSync(expected)) ? 'pass' : 'warn');
  }

  try {
    const plan = payload.planPayload(envPaths, path.resolve(__dirname, '..'), 'Разработчик');
    addCheck('Payload', 'All managed files', plan.writes.length || plan.removals.length ? 'fail' : 'pass',
      plan.expectedCount + ' expected; ' + plan.writes.length + ' missing/different; ' + plan.removals.length + ' obsolete');
  } catch (error) { addCheck('Payload', 'All managed files', 'fail', error.message); }
  const mentorSkill = path.join(envPaths.workstationSkillsDir, 'workstation-frontend-mentor', 'SKILL.md');
  const agentBrowserSkill = path.join(envPaths.workstationSkillsDir, 'agent-browser', 'SKILL.md');
  const practiceSkill = path.join(envPaths.workstationSkillsDir, 'workstation-practice', 'SKILL.md');
  addCheck('Skills', 'workstation-frontend-mentor skill', fs.existsSync(mentorSkill) ? 'pass' : 'warn');
  addCheck('Skills', 'agent-browser skill', fs.existsSync(agentBrowserSkill) ? 'pass' : 'warn');
  addCheck('Skills', 'workstation-practice skill', fs.existsSync(practiceSkill) ? 'pass' : 'warn');

  const engineScript = path.join(envPaths.workstationScriptsDir, 'practice-engine.mjs');
  addCheck('Scripts', 'practice-engine.mjs', fs.existsSync(engineScript) ? 'pass' : 'warn');
  const mcpRuntimeVerified = verifyMcpRuntime(path.join(envPaths.workstationConfigDir, 'mcp-runtime'));
  addCheck('MCP', 'Pinned local runtimes', options.customRoots?.userProfile ? 'warn' : mcpRuntimeVerified ? 'pass' : 'fail',
    options.customRoots?.userProfile ? 'Dependency installation skipped for isolated profile' : 'Versions and entrypoints checked; tool calls verified separately');

  let installedExtensionsList = null;
  let resolvedExtensionProfile = options.extensionProfile || null;
  let resolvedCriticalExts = null;
  if (options.skipExtensions) {
    addCheck('Extensions', 'Extension inventory', 'info', 'Skipped explicitly by --skip-extensions');
  } else try {
    const installed = options.customRoots?.userProfile && !envPaths.cliPath
      ? readJsonFile(path.join(envPaths.extensionsDir, 'extensions.json')).map(entry => ({
        id: entry.identifier.id.toLowerCase(), version: entry.version,
      }))
      : getInstalledExtensions(envPaths.cliPath, { strict: true });
    if (!options.customRoots?.userProfile || envPaths.cliPath) installedExtensionsList = installed;
    addCheck('Extensions', 'Total registered extensions', 'pass', `${installed.length} found`);

    const installOptionsFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/install-options.json');
    const savedOptions = fs.existsSync(installOptionsFile) ? JSON.parse(fs.readFileSync(installOptionsFile, 'utf8')) : {};
    const extensionProfile = options.extensionProfile || savedOptions.extensionProfile || 'full';
    resolvedExtensionProfile = extensionProfile;
    const extensionCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'extensions.json'), 'utf8'));
    const criticalExts = extensionProfiles.selectExtensions(extensionCatalog, extensionProfile);
    resolvedCriticalExts = criticalExts;
    addCheck('Extensions', 'Selected installation profile', 'pass', extensionProfile + '; additional installed extensions are retained');
    for (const ext of criticalExts) {
      const actual = installed.find(i => i.id === ext.id.toLowerCase());
      const unpinned = ext.trackLatest === true;
      const label = ext.id + (ext.version ? '@' + ext.version : ' (latest)');
      const exact = !!actual && typeof ext.version === 'string' && actual.version === ext.version;
      const isolatedGallery = options.customRoots?.userProfile && !envPaths.cliPath && ext.source === 'gallery';
      const status = !actual && isolatedGallery ? 'info'
        : exact ? 'pass'
        : !actual ? 'fail'
        : unpinned ? 'pass'
        : ext.allowCompatibleVersion ? 'warn' : 'fail';
      const detail = !actual
        ? (isolatedGallery ? 'Gallery packages are outside this offline profile' : '')
        : unpinned ? `registered ${actual.version}; compatible installed packages are reused; Doctor checks local registration only`
        : exact ? ''
        : `registered ${actual.version}${ext.allowCompatibleVersion ? '; compatible fallback, preferred version unavailable' : '; snapshot version differs'}`;
      addCheck('Extensions', label, status, detail);
    }
    const indexPath = path.join(envPaths.extensionsDir, 'extensions.json');
    if (fs.existsSync(indexPath)) {
      try {
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        const obsoleteFile = path.join(envPaths.extensionsDir, '.obsolete');
        const obsolete = fs.existsSync(obsoleteFile) ? readJsonFile(obsoleteFile, { emptyValue: {} }) : {};
        const managedIds = new Set(criticalExts.map(ext => ext.id.toLowerCase()));
        const duplicates = [];
        if (Array.isArray(index)) {
          for (const id of managedIds) {
            const matches = index.filter(entry => entry?.identifier?.id?.toLowerCase() === id);
            if (matches.length > 1) duplicates.push(id + ' (' + matches.length + ' registrations)');
          }
        }
        const staleDirs = [];
        for (const entry of fs.readdirSync(envPaths.extensionsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || obsolete?.[entry.name] === true) continue;
          const lower = entry.name.toLowerCase();
          for (const id of managedIds) {
            if (!lower.startsWith(id + '-')) continue;
            const tail = lower.slice(id.length + 1);
            if (!/^\d+\.\d+\.\d+/.test(tail)) continue;
            staleDirs.push({ id, name: entry.name });
          }
        }
        const dirsById = new Map();
        for (const item of staleDirs) {
          const list = dirsById.get(item.id) || [];
          list.push(item.name);
          dirsById.set(item.id, list);
        }
        for (const [id, names] of dirsById.entries()) {
          if (names.length > 1) duplicates.push(id + ' (' + names.length + ' active folders: ' + names.join(', ') + ')');
        }
        addCheck('Extensions', 'Single active version per managed extension', duplicates.length ? 'fail' : 'pass',
          duplicates.length ? duplicates.join('; ') : managedIds.size + ' managed extensions verified with no duplicates');
      } catch (error) {
        addCheck('Extensions', 'Single active version per managed extension', 'fail', error.message);
      }
    }
  } catch (error) {
    addCheck('Extensions', 'Extension inventory', 'fail', error.message);
  }

  for (const file of [envPaths.mcpJson]) {
    if (!fs.existsSync(file)) { addCheck('MCP', path.basename(path.dirname(file)), 'fail', 'Config absent'); continue; }
    try {
      const servers = readJsonFile(file, { jsonc: true }).servers || {};
      const template = 'active.template.json';
      const expected = JSON.parse(homeTemplate(envPaths, 'config/mcp/' + template)).servers;
      for (const [name, definition] of Object.entries(expected)) {
        const actual = servers[name];
        const matches = actual?.command === definition.command && isDeepStrictEqual(actual?.args, definition.args);
        addCheck('MCP', name + ' launcher: ' + path.basename(path.dirname(file)), matches ? 'pass' : 'fail',
          matches ? 'Matches pinned local runtime' : 'Missing or incorrect command/arguments; rerun setup');
      }
      const retired = ['docker-mcp', 'github-mcp-server'].filter(name => Object.hasOwn(servers, name));
      addCheck('MCP', 'Unmanaged legacy-name launchers: ' + path.basename(path.dirname(file)), retired.length ? 'warn' : 'pass',
        retired.length ? 'Preserved without ownership proof: ' + retired.join(', ') + '; review manually' : 'No Docker dependency in the managed MCP catalog');
      for (const [name, server] of Object.entries(servers)) {
        const placeholder = /YOUR_[A-Z_]+/.test(JSON.stringify(server));
        const needsConfiguration = server.disabled || placeholder;
        addCheck('MCP', name + ' configuration', needsConfiguration ? 'warn' : 'pass',
          needsConfiguration ? 'Needs local credentials/enablement' : 'Configured; live tools not proven');
        if (server.command === 'docker' && !server.disabled) {
          try { execSync('docker --version', { stdio: 'ignore' }); addCheck('MCP', 'Docker launcher', 'pass'); }
          catch { addCheck('MCP', 'Docker launcher', 'warn', 'Required by this entry; hosted alternative in docs/MCP_SETUP.md'); }
        }
      }
    } catch { addCheck('MCP', 'Config JSON', 'fail', 'Invalid JSON; not showing contents'); }
  }
  const inventoryPath = path.join(envPaths.workstationConfigDir, 'skill-inventory.json');
  if (fs.existsSync(inventoryPath)) {
    try {
      const names = JSON.parse(fs.readFileSync(inventoryPath, 'utf8')).skills;
      if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name))) {
        throw new Error('Invalid skill inventory');
      }
      const missing = names.filter(name => !fs.existsSync(path.join(envPaths.workstationSkillsDir, name, 'SKILL.md')));
      addCheck('Skills', 'Complete catalog', missing.length ? 'fail' : 'pass', names.length + ' expected, ' + missing.length + ' missing');
    } catch { addCheck('Skills', 'Complete catalog', 'fail', 'Invalid skill inventory; rerun install to rebuild it'); }
  } else addCheck('Skills', 'Complete catalog', 'warn', 'Run installer');

  try {
    const isolatedBin = path.join(envPaths.workstationConfigDir, 'agent-browser-runtime', 'node_modules', '.bin', process.platform === 'win32' ? 'agent-browser.cmd' : 'agent-browser');
    if (fs.existsSync(isolatedBin)) {
      const abVer = execSync(`"${isolatedBin}" --version`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
      addCheck('Browser Automation', 'agent-browser CLI', 'pass', `${abVer} (isolated IDE runtime)`);
    } else {
      const abVer = execSync('agent-browser --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
      addCheck('Browser Automation', 'agent-browser CLI', 'pass', abVer);
    }
  } catch {
    addCheck('Browser Automation', 'agent-browser CLI', 'warn', 'Not found in isolated IDE runtime or PATH (run setup install)');
  }

  try {
    const githubAccountFile = path.join(envPaths.workstationConfigDir, 'workstation-setup', 'github-account.json');
    if (fs.existsSync(githubAccountFile)) {
      const savedAcc = JSON.parse(fs.readFileSync(githubAccountFile, 'utf8'));
      if (typeof savedAcc?.login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(savedAcc.login)) {
        addCheck('GitHub', 'Last account confirmed by setup', 'info', savedAcc.login + '; Git Branch Panel rechecks the active GitHub CLI session');
      }
    }
  } catch { /* optional metadata */ }

  try {
    const defaultRepoFile = path.join(envPaths.workstationConfigDir, 'workstation-setup', 'default-repo.json');
    if (fs.existsSync(defaultRepoFile)) {
      const saved = JSON.parse(fs.readFileSync(defaultRepoFile, 'utf8'));
      if (saved && typeof saved.slug === 'string' && saved.slug) {
        addCheck('GitHub', 'Saved default repository', 'info', `${saved.slug} (available for 1-click connect in GitHub Panel)`);
      }
    }
  } catch { /* optional metadata */ }

  try {
    const runtime = browser.findBrowserRuntime({ envPaths });
    addCheck('Browser Automation', 'Chromium browser executable', runtime ? 'pass' : 'warn',
      runtime ? runtime.source + ': ' + runtime.executable + '; live launch is verified during install' : 'Not found; run full setup with Chrome or Edge available');
  } catch (error) { addCheck('Browser Automation', 'Chromium browser executable', 'fail', error.message); }

  let inventory = null;
  try {
    inventory = profileInventory.verifyProfileInventory(envPaths, {
      repoRoot: path.resolve(__dirname, '..'),
      extensionProfile: resolvedExtensionProfile || undefined,
      selectedExtensions: resolvedCriticalExts || undefined,
      installedExtensions: installedExtensionsList || undefined,
      isolated: Boolean(options.customRoots?.userProfile),
      skipFont: Boolean(options.customRoots?.userProfile),
      skipExtensions: options.skipExtensions === true,
    });
    const invSummary = `expected=${inventory.expected}, verified=${inventory.verified}, excluded=${inventory.intentionallyExcluded}, failed=${inventory.failed}, unverified=${inventory.unverified}`;
    addCheck('Inventory', 'Complete profile inventory', inventory.failed === 0 ? 'pass' : 'fail',
      inventory.failed === 0 ? invSummary : invSummary + ' (' + inventory.issues.slice(0, 4).join('; ') + ')');
  } catch (error) {
    addCheck('Inventory', 'Complete profile inventory', 'fail', error.message);
  }
  const failures = checks.filter(c => c.status === 'fail');
  const warnings = checks.filter(c => c.status === 'warn');
  const optional = checks.filter(c => c.status === 'info').length;

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  log(`\nDoctor Summary: ${checks.length - failures.length - warnings.length - optional} Passed, ${warnings.length} Warnings, ${failures.length} Failures. (${elapsedSec}s)`
    + (optional ? ` ${optional} optional preferences are left as you set them.` : '') + '\n');

  return {
    ok: failures.length === 0,
    elapsedMs: Date.now() - startedAt,
    checks,
    failures,
    warnings,
    inventory,
  };
}

module.exports = { runDoctor };
