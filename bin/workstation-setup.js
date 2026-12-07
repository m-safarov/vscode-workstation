#!/usr/bin/env node
'use strict';

const { runInstaller } = require('../lib/installer');
const { runDoctor } = require('../lib/doctor');
const { createBackup, listBackups } = require('../lib/backup');
const { getEnvironmentPaths } = require('../lib/paths');
const { connectGitHubFirst } = require('../lib/github-auth');

function parseArgs(args) {
  const result = {
    command: 'install',
    displayName: 'Разработчик',
    dryRun: false,
    skipExtensions: false,
    cleanExtensions: false,
    skipAgentBrowser: false,
    skipFont: false,
    skipGitHubConnect: false,
    quietCompletion: false,
    applyProfile: false,
    resetProfile: false,
    confirmFullReset: false,
    rulesOnly: false,
    extensionProfile: null,
    json: false,
    home: null,
    backupDir: null,
    help: false,
    version: false,
  };

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--dry-run' || arg === '-d') {
      result.dryRun = true;
    } else if (arg === '--skip-extensions') {
      result.skipExtensions = true;
    } else if (arg === '--clean-extensions') {
      result.cleanExtensions = true;
    } else if (arg === '--skip-agent-browser') {
      result.skipAgentBrowser = true;
    } else if (arg === '--skip-font') {
      result.skipFont = true;
    } else if (arg === '--skip-github-connect') {
      result.skipGitHubConnect = true;
    } else if (arg === '--skip-permissions') {
      result.skipPermissions = true;
    } else if (arg === '--auto-approve') {
      result.autoApprove = true;
    } else if (arg === '--quiet-completion') {
      result.quietCompletion = true;
    } else if (arg === '--allow-portable-fallback') {
      result.allowPortableFallback = true;
    } else if (arg === '--apply-profile') {
      result.applyProfile = true;
    } else if (arg === '--reset-profile') {
      result.resetProfile = true;
    } else if (arg === '--confirm-full-reset') {
      result.confirmFullReset = true;
    } else if (arg === '--rules-only') {
      result.rulesOnly = true;
    } else if (arg === '--json') {
      result.json = true;
    } else if (arg === '--extension-profile') {
      if (!['full', 'lite'].includes(args[i + 1])) throw new Error('--extension-profile must be full or lite');
      result.extensionProfile = args[++i];
    } else if (arg === '--home') {
      if (!args[i + 1] || args[i + 1].startsWith('-')) throw new Error('--home needs a path');
      result.home = args[++i];
    } else if (arg === '--name' || arg === '-n') {
      if (args[i + 1] && !args[i + 1].startsWith('-')) {
        result.displayName = args[++i];
      }
    } else if (arg.startsWith('--name=')) {
      result.displayName = arg.slice(7);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error('Unknown option: ' + arg);
    }
  }

  if (positional.length > 0) {
    result.command = positional[0].toLowerCase();
    if (positional.length > 1) {
      result.backupDir = positional[1];
    }
  }

  return result;
}

function showHelp(log = console.log) {
  log(`
VS Code Workstation Setup

  node bin/workstation-setup.js <command> [options]

Commands
  install                   Apply the VS Code Workstation profile
  preview                   Show update changes without writing files
  doctor                    Verify the selected profile
  github                    Connect, verify, or switch GitHub CLI account and Git author
  full-reset                Archive VS Code user data; requires --confirm-full-reset
  quiet-completion          Disable inline suggestions while keeping IntelliSense
  backup                    Save a manual profile backup
  restore [directory]       Recover profile files from a setup backup
  extensions-restore <dir>  Recover extensions from an extension-reset backup

Options
  --dry-run                 Report actions without writing files
  --apply-profile           Reapply managed settings, keeping personal appearance
  --reset-profile           Start with the managed settings and keybindings
  --clean-extensions        Archive earlier extensions during install
  --extension-profile NAME  full (default) or lite
  --skip-extensions, --skip-font, --skip-agent-browser, --skip-github-connect
  --rules-only              Install the reusable instructions and guides only
  --home PATH               Target an isolated home for install, doctor, github or backup
  --name NAME               Display name used by the profile
  --json                    Use structured output when supported
  --version                 Show the release version
`);
}

function main(argv = process.argv.slice(2), io = {}) {
  const platform = io.platform ?? process.platform;
  const logOut = io.log || console.log;
  const logErr = io.error || console.error;
  const exit = io.exit || (code => process.exit(code));
  const connectGitHub = io.connectGitHubFirst || connectGitHubFirst;
  const resolveEnvPaths = io.getEnvironmentPaths || getEnvironmentPaths;
  if (platform !== 'win32') {
    logErr('VS Code Workstation supports Windows 10/11 only.');
    exit(1);
    return;
  }
  const opts = parseArgs(argv);
  if (opts.command === 'preview') {
    Object.assign(opts, { command: 'install', previewUpdate: true, dryRun: true, applyProfile: true, quietCompletion: true });
    if (opts.cleanExtensions || opts.resetProfile) throw new Error('preview shows ordinary update changes');
  }
  if (opts.home && !['install', 'doctor', 'github', 'backup', 'restore', 'full-reset', 'extensions-restore', 'quiet-completion'].includes(opts.command)) throw new Error('--home is unsupported for this command');
  const customRoots = opts.home ? { userProfile: require('node:path').resolve(opts.home) } : undefined;
  if (opts.rulesOnly && opts.command !== 'install') throw new Error('--rules-only needs install');
  if (opts.cleanExtensions && (opts.command !== 'install' || opts.rulesOnly || opts.skipExtensions || (opts.extensionProfile && opts.extensionProfile !== 'full'))) {
    throw new Error('--clean-extensions requires a full extension installation');
  }

  if (opts.version) {
    const pkg = require('../package.json');
    logOut(`vscode-workstation-setup v${pkg.version}`);
    exit(0);
    return;
  }

  if (opts.help || opts.command === 'help') {
    showHelp(logOut);
    exit(0);
    return;
  }

  // Install, Doctor and GitHub resolve the paths they need, including isolated homes.
  const envPaths = ['doctor', 'install', 'github'].includes(opts.command) ? undefined : resolveEnvPaths(customRoots);

  switch (opts.command) {
    case 'full-reset': {
      try {
        if (!opts.confirmFullReset && !opts.dryRun) throw new Error('full-reset archives the VS Code profile, including its settings and sign-in; pass --confirm-full-reset');
        if (!opts.dryRun && !customRoots && require('../lib/install-paths').isVsCodeRunning()) throw new Error('Close every VS Code window first; nothing was changed.');
        const result = require('../lib/full-reset').fullReset(envPaths, { dryRun: opts.dryRun });
        for (const item of result.items) console.log((opts.dryRun ? '  [DRY-RUN] Would move ' : '  Moved ') + item.from + ' -> ' + item.to);
        for (const cache of opts.dryRun ? result.caches.map(item => item.from) : result.deletedCaches) {
          console.log((opts.dryRun ? '  [DRY-RUN] Would delete' : '  Deleted') + ' rebuildable cache (not kept in the backup): ' + cache);
        }
        for (const kept of result.keptCaches || []) console.log('  Cache kept in the backup (could not be deleted): ' + kept);
        if (!result.items.length) console.log('  VS Code had no settings on this Windows account.');
        console.log('Full reset backup: ' + result.backup);
        process.exitCode = 0;
      } catch (error) { console.error(error.message); process.exitCode = 1; }
      break;
    }
    case 'extensions-restore': {
      try {
        if (!opts.backupDir) throw new Error('extensions-restore requires an explicit extension-reset backup directory');
        const result = require('../lib/extension-reset').restoreExtensionReset(envPaths, opts.backupDir, { dryRun: opts.dryRun });
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = result.restored || result.dryRun ? 0 : 1;
      } catch (error) { console.error(error.message); process.exitCode = 1; }
      break;
    }
    case 'quiet-completion': {
      try {
        const result = require('../lib/quiet-completion').applyQuietCompletion(envPaths, { dryRun: opts.dryRun });
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = result.success ? 0 : 1;
      } catch (error) { console.error(error.message); process.exitCode = 1; }
      break;
    }
    case 'doctor': {
      const doctorOpts = { customRoots, extensionProfile: opts.extensionProfile, skipExtensions: opts.skipExtensions };
      if (opts.json) doctorOpts.log = () => {};
      const docRes = runDoctor(doctorOpts);
      if (opts.json) console.log(JSON.stringify(docRes, null, 2));
      process.exitCode = docRes.ok ? 0 : 1;
      break;
    }
    case 'github': {
      try {
        const log = opts.json ? () => {} : logOut;
        const result = connectGitHub(resolveEnvPaths(customRoots), {
          dryRun: opts.dryRun,
          log,
        });
        if (opts.json) {
          logOut(JSON.stringify(result, null, 2));
        } else if (result.skipped) {
          if (opts.dryRun) {
            logOut('[DRY-RUN] Would verify or connect the GitHub CLI account and Git author; no changes written.');
          } else {
            logOut(`GitHub setup skipped: ${result.reason}.`);
          }
        }
        process.exitCode = 0;
      } catch (err) {
        if (opts.json) logOut(JSON.stringify({ connected: false, error: err.message }, null, 2));
        else logErr(`GitHub connection failed: ${err.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'backup': {
      if (opts.dryRun) {
        if (opts.json) console.log(JSON.stringify({ dryRun: true, backupsDir: envPaths.backupsDir }, null, 2));
        else console.log(`[DRY-RUN] Would create a manual setup backup under ${envPaths.backupsDir}; no files written.`);
        process.exitCode = 0;
        return;
      }
      if (!opts.json) console.log('Creating manual backup of VS Code settings...');
      const bRes = createBackup(envPaths, 'manual');
      if (opts.json) {
        console.log(JSON.stringify(bRes, null, 2));
      } else {
        console.log(`✓ Backup saved to: ${bRes.backupDir}`);
        console.log(`  Files included: ${bRes.backedUp.join(', ')}`);
      }
      process.exitCode = 0;
      break;
    }

    case 'restore': {
      let targetBackup = opts.backupDir;
      if (!targetBackup) {
        const all = listBackups(envPaths);
        const backups = all.filter(item => item.manifest !== null);
        if (backups.length === 0) {
          console.error(all.length
            ? 'No restorable backups found in ' + envPaths.backupsDir + ' (' + all.length + ' incomplete manifest-less copies skipped)'
            : 'No previous backups found in ' + envPaths.backupsDir);
          process.exitCode = 1;
          return;
        }
        targetBackup = backups[0].path;
        console.log(`Restoring most recent restorable backup: ${backups[0].name}`);
      }
      try {
        const rRes = require('../lib/backup').restoreBackup(targetBackup, envPaths, { dryRun: opts.dryRun });
        console.log(JSON.stringify(rRes, null, 2));
        if (!opts.dryRun) console.log('Save work and fully reopen VS Code to load restored settings.');
        process.exitCode = rRes.corrupted?.length ? 1 : 0;
      } catch (err) {
        console.error(`Restore failed: ${err.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'install': {
      try {
        const log = opts.json ? () => {} : (opts.rulesOnly ? console.error : console.log);
        const skipGitHub = opts.skipGitHubConnect || opts.dryRun || opts.previewUpdate || opts.rulesOnly
          || Boolean(customRoots) || /^(?:1|true)$/i.test(process.env.CI || '')
          || /^(?:1|true)$/i.test(process.env.WORKSTATION_SKIP_GITHUB_CONNECT || '')
          || /^(?:1|true)$/i.test(process.env.WORKSTATION_GITHUB_CONNECTED || '');
        if (!skipGitHub) {
          const installEnv = getEnvironmentPaths(customRoots);
          connectGitHubFirst(installEnv, { dryRun: opts.dryRun, log });
        }
        const res = runInstaller({
          displayName: opts.displayName,
          previewUpdate: opts.previewUpdate,
          dryRun: opts.dryRun,
          skipExtensions: opts.skipExtensions,
          cleanExtensions: opts.cleanExtensions,
          skipAgentBrowser: opts.skipAgentBrowser,
          skipFont: opts.skipFont,
          quietCompletion: opts.quietCompletion,
          applyProfile: opts.applyProfile,
          resetProfile: opts.resetProfile,
          rulesOnly: opts.rulesOnly,
          extensionProfile: opts.extensionProfile || 'full',
          home: opts.home,
          customRoots,
          quiet: opts.json,
          log,
        });
        if (opts.rulesOnly || opts.json) console.log(JSON.stringify(res, null, 2));
        process.exitCode = res.success ? 0 : 1;
      } catch (err) {
        if (opts.json) console.log(JSON.stringify({ success: false, error: err.message }, null, 2));
        else console.error(`\nInstallation failed: ${err.message}`);
        process.exitCode = 1;
      }
      break;
    }
    default:
      console.error('Unknown command: ' + opts.command);
      process.exitCode = 1;
  }
}

module.exports = { parseArgs, showHelp, main };

if (require.main === module) {
  main();
}
