'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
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
const githubAuth = require('./github-auth');
const asterFonts = require('../extensions/aster-appearance/fonts.json');
const fontManifest = require('../config/font.json');

function readBundledNpmVersion() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = process.platform === 'win32'
    ? [path.join(nodeDir, 'node_modules', 'npm', 'package.json')]
    : [path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'package.json'), path.join(nodeDir, 'node_modules', 'npm', 'package.json')];
  const npmBin = path.join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (!fs.existsSync(npmBin)) return null;
  for (const pkgFile of candidates) {
    try {
      const version = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version;
      if (typeof version === 'string' && /^\d+\./.test(version)) return version;
    } catch { /* try next */ }
  }
  return null;
}

function readIsolatedAgentBrowserVersion(envPaths) {
  const runtimeRoot = path.join(envPaths.workstationConfigDir, 'agent-browser-runtime');
  const bin = path.join(runtimeRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'agent-browser.cmd' : 'agent-browser');
  if (!fs.existsSync(bin)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'node_modules', 'agent-browser', 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) {
      return `agent-browser ${pkg.version} (isolated IDE runtime)`;
    }
  } catch { /* fall back to spawning bin */ }
  return null;
}

function runDoctorCliProbes(envPaths) {
  const results = { npm: null, git: null, agentBrowser: null };
  const pending = [];

  const fastNpm = readBundledNpmVersion();
  if (fastNpm) results.npm = { ok: true, output: fastNpm };
  else pending.push({ key: 'npm', cmd: process.platform === 'win32' ? 'npm.cmd --version' : 'npm --version' });

  pending.push({ key: 'git', cmd: 'git --version' });

  const fastAb = readIsolatedAgentBrowserVersion(envPaths);
  if (fastAb) {
    results.agentBrowser = { ok: true, output: fastAb, isolated: true };
  } else {
    const isolatedBin = path.join(envPaths.workstationConfigDir, 'agent-browser-runtime', 'node_modules', '.bin', process.platform === 'win32' ? 'agent-browser.cmd' : 'agent-browser');
    if (fs.existsSync(isolatedBin)) {
      pending.push({ key: 'agentBrowser', cmd: `"${isolatedBin}" --version`, isolated: true });
    } else {
      pending.push({ key: 'agentBrowser', cmd: 'agent-browser --version', isolated: false });
    }
  }

  if (pending.length === 1) {
    const item = pending[0];
    try {
      const out = execSync(item.cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
      results[item.key] = { ok: true, output: out, isolated: item.isolated };
    } catch {
      results[item.key] = { ok: false, output: '', isolated: item.isolated };
    }
    return results;
  }

  // Run multiple CLI probes concurrently in one lightweight helper process.
  const workerScript = `
    const { exec } = require('node:child_process');
    const items = JSON.parse(process.argv[1]);
    Promise.all(items.map(item => new Promise(resolve => {
      exec(item.cmd, { encoding: 'utf8', windowsHide: true, timeout: 15000 }, (err, stdout) => {
        resolve([item.key, { ok: !err, output: err ? '' : String(stdout || '').trim(), isolated: Boolean(item.isolated) }]);
      });
    }))).then(entries => process.stdout.write(JSON.stringify(Object.fromEntries(entries))));
  `;
  try {
    const res = spawnSync(process.execPath, ['-e', workerScript, JSON.stringify(pending)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 20000,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      Object.assign(results, JSON.parse(res.stdout));
      return results;
    }
  } catch { /* fall back to direct execSync */ }

  for (const item of pending) {
    try {
      const out = execSync(item.cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 }).trim();
      results[item.key] = { ok: true, output: out, isolated: item.isolated };
    } catch {
      results[item.key] = { ok: false, output: '', isolated: item.isolated };
    }
  }
  return results;
}

function parseActiveGitHubLogin(statusOutput) {
  const match = /Logged in to github\.com\s+(?:account|as)\s+['"]?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)['"]?/i.exec(String(statusOutput || ''));
  return match ? match[1] : '';
}

function readActiveLoginFromHostsYml(env = process.env, existsSync = fs.existsSync, readFileSync = fs.readFileSync) {
  const candidates = [
    env.GH_CONFIG_DIR && path.join(env.GH_CONFIG_DIR, 'hosts.yml'),
    env.APPDATA && path.join(env.APPDATA, 'GitHub CLI', 'hosts.yml'),
    env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, 'gh', 'hosts.yml'),
    (env.USERPROFILE || env.HOME) && path.join(env.USERPROFILE || env.HOME, '.config', 'gh', 'hosts.yml'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const lines = String(readFileSync(file, 'utf8')).split(/\r?\n/);
      let inGitHub = false;
      for (const line of lines) {
        if (/^\S/.test(line)) {
          inGitHub = /^github\.com:\s*(?:#.*)?$/i.test(line.trim());
          continue;
        }
        if (!inGitHub) continue;
        const userMatch = /^\s{2,4}user:\s*['"]?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)['"]?(?:\s+#.*)?$/.exec(line);
        if (userMatch) return userMatch[1];
      }
    } catch { /* ignore unreadable hosts.yml */ }
  }
  return '';
}

function hasGitHubCredentialHelper(output) {
  return String(output || '').split(/\r?\n/).some(line => /(?:^|[\s"'\\/!])gh(?:\.exe)?(?:["'\s]|$)/i.test(line.trim()));
}

function emailMatchesGitHubLogin(email, login, savedAccount) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanLogin = String(login || '').trim().toLowerCase();
  if (!cleanEmail || !cleanLogin) return false;
  const noreply = /^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$/i.exec(cleanEmail);
  if (noreply) return noreply[1].toLowerCase() === cleanLogin;
  const at = cleanEmail.indexOf('@');
  if (at > 0 && cleanEmail.slice(0, at) === cleanLogin) return true;
  if (savedAccount && typeof savedAccount.login === 'string'
    && savedAccount.login.toLowerCase() === cleanLogin
    && typeof savedAccount.email === 'string'
    && savedAccount.email.trim().toLowerCase() === cleanEmail) {
    return true;
  }
  return false;
}

function checkGitHubDoctor(envPaths, options = {}) {
  const run = options.run || spawnSync;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const existsSync = options.existsSync || fs.existsSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const findGh = options.findGitHubCli || (opts => githubAuth.findGitHubCli(opts));
  const findGit = options.findGitExecutable || (opts => githubAuth.findGitExecutable(opts));
  const checks = [];
  const addCheck = (category, name, status, detail = '') => {
    checks.push({ category, name, status, detail });
    if (typeof options.addCheck === 'function') options.addCheck(category, name, status, detail);
  };

  const ghExe = findGh({ platform, env, existsSync });
  const gitExe = findGit({ platform, env, existsSync, gitBashPath: envPaths?.gitBashPath });
  const ghEnv = githubAuth.cleanGitHubEnv(env, gitExe);
  const probeOpts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10000, env: ghEnv };
  const gitOpts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10000, env };

  if (ghExe) {
    addCheck('GitHub', 'GitHub CLI (gh)', 'pass', ghExe);
  } else {
    addCheck('GitHub', 'GitHub CLI (gh)', 'warn', 'Not found. Install: winget install --id GitHub.cli');
  }

  let activeLogin = '';
  let scopesMissing = [];
  if (ghExe) {
    const statusRes = run(ghExe, ['auth', 'status', '--active', '--hostname', 'github.com'], probeOpts);
    const statusText = `${statusRes?.stdout || ''}\n${statusRes?.stderr || ''}`;
    if (!statusRes?.error && statusRes?.status === 0) {
      activeLogin = parseActiveGitHubLogin(statusText) || readActiveLoginFromHostsYml(env, existsSync, readFileSync);
      if (!activeLogin) {
        const apiRes = run(ghExe, ['api', '--hostname', 'github.com', 'user'], probeOpts);
        if (!apiRes?.error && apiRes?.status === 0) {
          activeLogin = githubAuth.parseGitHubIdentity(apiRes.stdout)?.login || '';
        }
      }
      const scopes = githubAuth.parseAuthScopes(statusText);
      scopesMissing = githubAuth.missingRequiredScopes(scopes);
      if (scopesMissing.length > 0) {
        addCheck('GitHub', 'GitHub CLI session', 'warn',
          `${activeLogin ? '@' + activeLogin + ': ' : ''}missing scopes (${scopesMissing.join(', ')}). Run: gh auth refresh --hostname github.com --scopes ${githubAuth.REQUIRED_SCOPES.join(',')}`);
      } else {
        const scopeDetail = scopes ? `scopes: ${githubAuth.REQUIRED_SCOPES.join(', ')}` : 'active session verified';
        addCheck('GitHub', 'GitHub CLI session', 'pass', activeLogin ? `@${activeLogin} (${scopeDetail})` : scopeDetail);
      }
    } else {
      addCheck('GitHub', 'GitHub CLI session', 'warn', 'Not signed in. Run: npm run github (or workstation-setup github)');
    }
  }

  let hasCredentialHelper = false;
  if (gitExe) {
    const ghHelperRes = run(gitExe, ['config', '--global', '--get-all', 'credential.https://github.com.helper'], gitOpts);
    hasCredentialHelper = !ghHelperRes?.error && ghHelperRes?.status === 0 && hasGitHubCredentialHelper(ghHelperRes.stdout);
    if (!hasCredentialHelper) {
      const globalHelperRes = run(gitExe, ['config', '--global', '--get-all', 'credential.helper'], gitOpts);
      hasCredentialHelper = !globalHelperRes?.error && globalHelperRes?.status === 0 && hasGitHubCredentialHelper(globalHelperRes.stdout);
    }
    if (hasCredentialHelper) {
      addCheck('GitHub', 'Git HTTPS credential helper', 'pass', 'Configured for github.com via gh');
    } else {
      addCheck('GitHub', 'Git HTTPS credential helper', 'warn', 'Not configured for github.com. Run: gh auth setup-git --hostname github.com');
    }
  } else {
    addCheck('GitHub', 'Git HTTPS credential helper', 'warn', 'Git CLI unavailable. Run: gh auth setup-git --hostname github.com');
  }

  let gitAuthor = { name: '', email: '' };
  const savedAccount = envPaths?.workstationConfigDir ? githubAuth.readSavedGitHubAccount(envPaths) : null;
  const expectedLogin = activeLogin || (savedAccount && typeof savedAccount.login === 'string' ? savedAccount.login : '');
  if (gitExe) {
    const nameRes = run(gitExe, ['config', '--global', '--get', 'user.name'], gitOpts);
    const emailRes = run(gitExe, ['config', '--global', '--get', 'user.email'], gitOpts);
    const gitName = (!nameRes?.error && nameRes?.status === 0) ? String(nameRes.stdout || '').trim() : '';
    const gitEmail = (!emailRes?.error && emailRes?.status === 0) ? String(emailRes.stdout || '').trim() : '';
    gitAuthor = { name: gitName, email: gitEmail };
    if (!gitName || !gitEmail) {
      const missingFields = [!gitName && 'user.name', !gitEmail && 'user.email'].filter(Boolean).join(', ');
      addCheck('GitHub', 'Global Git author', 'warn', `Missing ${missingFields}. Run: npm run github`);
    } else if (!expectedLogin || emailMatchesGitHubLogin(gitEmail, expectedLogin, savedAccount)) {
      addCheck('GitHub', 'Global Git author', 'pass', `${gitName} <${gitEmail}>`);
    } else {
      addCheck('GitHub', 'Global Git author', 'warn',
        `${gitName} <${gitEmail}> does not match active GitHub account @${expectedLogin}. Run: npm run github`);
    }
  } else {
    addCheck('GitHub', 'Global Git author', 'warn', 'Git CLI unavailable. Run: npm run github');
  }

  return { checks, activeLogin, scopesMissing, hasCredentialHelper, gitAuthor };
}

function runDoctor(options = {}) {
  const startedAt = Date.now();
  const repoRoot = path.resolve(__dirname, '..');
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

  const cliProbes = runDoctorCliProbes(envPaths);
  if (cliProbes.npm?.ok) {
    const npmVersion = cliProbes.npm.output;
    addCheck('npm', 'npm Version', /^\d+\./.test(npmVersion) && Number(npmVersion.split('.')[0]) >= 10 ? 'pass' : 'fail',
      npmVersion + ' (requires npm >= 10)');
  } else {
    addCheck('npm', 'npm Version', 'fail', 'npm not found in PATH');
  }

  if (cliProbes.git?.ok) {
    addCheck('Git', 'Git CLI', 'pass', cliProbes.git.output);
  } else {
    addCheck('Git', 'Git CLI', 'fail', 'Git not found in PATH');
  }

  if (envPaths.gitBashPath && fs.existsSync(envPaths.gitBashPath)) {
    addCheck('Git', 'Git Bash Path', 'pass', envPaths.gitBashPath);
  } else {
    addCheck('Git', 'Git Bash Path', 'warn', `Not found at ${envPaths.gitBashPath}`);
  }

  if (envPaths.cliPath && fs.existsSync(envPaths.cliPath)) {
    addCheck('VS Code', 'IDE CLI', 'pass', envPaths.cliPath);
  } else {
    addCheck('VS Code', 'IDE CLI', 'warn', 'CLI not found. Check installation in LocalAppData');
  }

  const prechecked = {};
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
      const expected = expectedSettings(envPaths, repoRoot);
      const profileFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/editor-profile.json');
      if (fs.existsSync(profileFile)) {
        const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
        if (profile.schema === 1 && profile.settings && !Array.isArray(profile.settings) && typeof profile.settings === 'object') {
          for (const key of Object.keys(expected)) if (Object.hasOwn(profile.settings, key)) expected[key] = profile.settings[key];
        }
      }
      const { changed: changedSettings, preserved } = profileInventory.compareManagedSettings(settings, expected);
      prechecked.settings = { exists: true, changed: changedSettings, preserved, expectedCount: Object.keys(expected).length };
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
        const fontCheck = profileInventory.checkJetBrainsMonoInstalled(envPaths, fontManifest);
        prechecked.fontCheck = fontCheck;
        const fontDetail = fontCheck.ok && fontCheck.kind === 'pinned'
          ? fontCheck.count + ' checksums match; registration is verified during install'
          : fontCheck.ok && fontCheck.kind === 'system'
            ? 'Existing JetBrains Mono font files kept (' + fontCheck.location + ')'
            : 'Run full install again to install/verify the font; --skip-font preserves an existing font setup';
        addCheck('Font', 'Pinned user TTF files verified', fontCheck.ok ? 'pass' : 'warn', fontDetail);
      } else addCheck('Font', 'Windows font registration', 'warn', 'Not checked on this platform / isolated profile');
    } catch (e) {
      prechecked.settings = { exists: true, error: e.message };
      addCheck('Settings', 'settings.json parsed', 'fail', e.message);
    }
  } else {
    prechecked.settings = { exists: false };
    addCheck('Settings', 'settings.json exists', 'fail', 'Not created yet');
  }

  const expectedKeybindings = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/keybindings.json'), 'utf8'));
  if (fs.existsSync(envPaths.keybindingsJson)) {
    try {
      const kb = parseJsonc(fs.readFileSync(envPaths.keybindingsJson, 'utf8'), []);
      if (!Array.isArray(kb)) throw new Error('keybindings.json must contain an array');
      prechecked.keybindings = { exists: true, actual: kb };
      const count = kb.length;
      addCheck('Settings', 'keybindings.json valid', 'pass', `${count} entries`);
      addCheck('Settings', 'Managed keybindings', expectedKeybindings.every(binding => kb.some(actual => isDeepStrictEqual(actual, binding))) ? 'pass' : 'fail');
    } catch (e) {
      prechecked.keybindings = { exists: true, error: e.message };
      addCheck('Settings', 'keybindings.json valid', 'fail', e.message);
    }
  } else {
    prechecked.keybindings = { exists: false };
    addCheck('Settings', 'keybindings.json valid', 'fail', 'Not created yet');
  }

  try {
    const argv = parseJsonc(fs.readFileSync(envPaths.argvJson, 'utf8'));
    prechecked.argv = { value: argv };
    addCheck('Settings', 'Display language preference', typeof argv.locale === 'string' && argv.locale.trim() ? 'pass' : 'fail',
      envPaths.argvJson + '; full IDE restart required; the editor helper checks the running language');
  } catch (e) {
    prechecked.argv = { error: e.message };
    addCheck('Settings', 'Russian display language selected', 'fail', 'Run full setup to write valid argv.json');
  }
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
    const expected = fs.readFileSync(path.join(repoRoot, 'rules/WORKSTATION.template.md'));
    const matches = current.equals(expected);
    prechecked.globalInstructions = { ok: matches };
    addCheck('Rules', 'Global WORKSTATION.md', matches ? 'pass' : 'fail', geminiMd);
  } else {
    prechecked.globalInstructions = { ok: false };
    addCheck('Rules', 'Global WORKSTATION.md', 'fail', 'Not found in ~/.vscode-workstation/WORKSTATION.md');
  }

  for (const name of ['workstation-unified-design', 'workstation-unified-full-stack']) {
    const current = path.join(envPaths.workstationRulesDir, name + '.md');
    const expected = path.join(repoRoot, 'rules', name + '.template.md');
    addCheck('Rules', name, fs.existsSync(current) && fs.readFileSync(current).equals(fs.readFileSync(expected)) ? 'pass' : 'warn');
  }
  for (const name of ['design.md', 'full-stack.md']) {
    const current = path.join(envPaths.workstationConfigDir, 'workstation-unified/guides', name);
    const expected = path.join(repoRoot, 'resources/guides', name);
    addCheck('Guides', name, fs.existsSync(current) && fs.readFileSync(current).equals(fs.readFileSync(expected)) ? 'pass' : 'warn');
  }

  let payloadPlan = null;
  try {
    payloadPlan = payload.planPayload(envPaths, repoRoot, 'Разработчик');
    prechecked.payloadPlan = payloadPlan;
    addCheck('Payload', 'All managed files', payloadPlan.writes.length || payloadPlan.removals.length ? 'fail' : 'pass',
      payloadPlan.expectedCount + ' expected; ' + payloadPlan.writes.length + ' missing/different; ' + payloadPlan.removals.length + ' obsolete');
  } catch (error) { addCheck('Payload', 'All managed files', 'fail', error.message); }
  const mentorSkill = path.join(envPaths.workstationSkillsDir, 'workstation-frontend-mentor', 'SKILL.md');
  const agentBrowserSkill = path.join(envPaths.workstationSkillsDir, 'agent-browser', 'SKILL.md');
  const practiceSkill = path.join(envPaths.workstationSkillsDir, 'workstation-practice', 'SKILL.md');
  addCheck('Skills', 'workstation-frontend-mentor skill', fs.existsSync(mentorSkill) ? 'pass' : 'warn');
  addCheck('Skills', 'agent-browser skill', fs.existsSync(agentBrowserSkill) ? 'pass' : 'warn');
  addCheck('Skills', 'workstation-practice skill', fs.existsSync(practiceSkill) ? 'pass' : 'warn');

  const engineScript = path.join(envPaths.workstationScriptsDir, 'practice-engine.mjs');
  addCheck('Scripts', 'practice-engine.mjs', fs.existsSync(engineScript) ? 'pass' : 'warn');
  const mcpRuntimeVerified = verifyMcpRuntime(path.join(envPaths.workstationConfigDir, 'mcp-runtime'), repoRoot);
  prechecked.mcpRuntimeVerified = mcpRuntimeVerified;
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
      : getInstalledExtensions(envPaths.cliPath, { strict: true, extensionsDir: envPaths.extensionsDir });
    if (!options.customRoots?.userProfile || envPaths.cliPath) installedExtensionsList = installed;
    addCheck('Extensions', 'Total registered extensions', 'pass', `${installed.length} found`);

    const installOptionsFile = path.join(envPaths.workstationConfigDir, 'workstation-setup/install-options.json');
    const savedOptions = fs.existsSync(installOptionsFile) ? JSON.parse(fs.readFileSync(installOptionsFile, 'utf8')) : {};
    const extensionProfile = options.extensionProfile || savedOptions.extensionProfile || 'full';
    resolvedExtensionProfile = extensionProfile;
    const extensionCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'extensions.json'), 'utf8'));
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
    const dirExists = fs.existsSync(envPaths.extensionsDir);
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
        const dirsById = new Map();
        for (const entry of fs.readdirSync(envPaths.extensionsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || obsolete?.[entry.name] === true) continue;
          const lower = entry.name.toLowerCase();
          for (const id of managedIds) {
            if (!lower.startsWith(id + '-')) continue;
            const tail = lower.slice(id.length + 1);
            if (!/^\d+\.\d+\.\d+/.test(tail)) continue;
            const list = dirsById.get(id) || [];
            list.push(entry.name);
            dirsById.set(id, list);
          }
        }
        for (const [id, names] of dirsById.entries()) {
          if (names.length > 1) duplicates.push(id + ' (' + names.length + ' active folders: ' + names.join(', ') + ')');
        }
        prechecked.extensionsIndex = {
          dirExists,
          entries: Array.isArray(index) ? index : null,
          error: Array.isArray(index) ? null : 'Extension index unreadable: extensions.json is not an array',
          activeDirsById: dirsById,
        };
        addCheck('Extensions', 'Single active version per managed extension', duplicates.length ? 'fail' : 'pass',
          duplicates.length ? duplicates.join('; ') : managedIds.size + ' managed extensions verified with no duplicates');
      } catch (error) {
        prechecked.extensionsIndex = { dirExists, entries: null, error: 'Extension index unreadable: ' + error.message };
        addCheck('Extensions', 'Single active version per managed extension', 'fail', error.message);
      }
    } else {
      prechecked.extensionsIndex = { dirExists, entries: null, error: 'Extension registration index missing: ' + indexPath };
    }
  } catch (error) {
    addCheck('Extensions', 'Extension inventory', 'fail', error.message);
  }

  for (const file of [envPaths.mcpJson]) {
    if (!fs.existsSync(file)) {
      prechecked.mcp = { error: 'Config absent' };
      addCheck('MCP', path.basename(path.dirname(file)), 'fail', 'Config absent');
      continue;
    }
    try {
      const servers = readJsonFile(file, { jsonc: true }).servers || {};
      const template = 'active.template.json';
      const expected = JSON.parse(homeTemplate(envPaths, 'config/mcp/' + template, repoRoot)).servers;
      prechecked.mcp = { servers, expected };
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
    } catch (e) {
      prechecked.mcp = { error: e.message };
      addCheck('MCP', 'Config JSON', 'fail', 'Invalid JSON; not showing contents');
    }
  }
  const inventoryPath = path.join(envPaths.workstationConfigDir, 'skill-inventory.json');
  if (fs.existsSync(inventoryPath)) {
    try {
      const names = JSON.parse(fs.readFileSync(inventoryPath, 'utf8')).skills;
      if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name))) {
        throw new Error('Invalid skill inventory');
      }
      const missing = names.filter(name => !fs.existsSync(path.join(envPaths.workstationSkillsDir, name, 'SKILL.md')));
      prechecked.skillInventory = { names, missingFiles: missing };
      addCheck('Skills', 'Complete catalog', missing.length ? 'fail' : 'pass', names.length + ' expected, ' + missing.length + ' missing');
    } catch (e) {
      prechecked.skillInventory = { error: e.message };
      addCheck('Skills', 'Complete catalog', 'fail', 'Invalid skill inventory; rerun install to rebuild it');
    }
  } else {
    prechecked.skillInventory = { error: 'Skill inventory missing' };
    addCheck('Skills', 'Complete catalog', 'warn', 'Run installer');
  }

  if (cliProbes.agentBrowser?.ok) {
    const detail = cliProbes.agentBrowser.isolated && !cliProbes.agentBrowser.output.includes('(isolated IDE runtime)')
      ? `${cliProbes.agentBrowser.output} (isolated IDE runtime)`
      : cliProbes.agentBrowser.output;
    addCheck('Browser Automation', 'agent-browser CLI', 'pass', detail);
  } else {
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

  if (!options.customRoots || options.checkGitHubLive === true) {
    try {
      checkGitHubDoctor(envPaths, {
        addCheck,
        run: options.run,
        findGitHubCli: options.findGitHubCli,
        findGitExecutable: options.findGitExecutable,
        env: options.env,
        platform: options.platform,
        existsSync: options.existsSync,
        readFileSync: options.readFileSync,
      });
    } catch (error) {
      addCheck('GitHub', 'GitHub CLI diagnostics', 'warn', error.message);
    }
  }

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
      repoRoot,
      extensionProfile: resolvedExtensionProfile || undefined,
      selectedExtensions: resolvedCriticalExts || undefined,
      installedExtensions: installedExtensionsList || undefined,
      expectedKeybindings,
      payloadItems: payloadPlan?.plans,
      fontManifest,
      prechecked,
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

module.exports = { runDoctor, checkGitHubDoctor };
