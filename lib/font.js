'use strict';
// Fonts for the current Windows user, installed by scripts/install-font.ps1:
// JetBrains Mono (the editor and terminal font) and the other Aster Atelier
// families, all from the pinned files inside extensions/aster-appearance.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { stageScriptFiles } = require('./script-staging');

const JETBRAINS_SOURCE = 'extensions/aster-appearance/fonts/jetbrainsmono';
// extensions/aster-appearance/install-font.ps1 rejects staging folders with > 20 TTF files.
const MAX_STAGE_FONT_FILES = 20;

const sha256File = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function queryUserFontRegistry(run = spawnSync) {
  try {
    const res = run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    });
    if (res.error || res.status !== 0) return null;
    return String(res.stdout || '').toLowerCase();
  } catch {
    return null;
  }
}

function arePinnedFontsInstalled(localAppData, fileSpecs, registryText) {
  if (!localAppData || !registryText || !Array.isArray(fileSpecs) || !fileSpecs.length) return false;
  const fontDir = path.join(localAppData, 'Microsoft', 'Windows', 'Fonts');
  if (!fs.existsSync(fontDir)) return false;
  return fileSpecs.every(item => {
    const target = path.join(fontDir, item.name);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return false;
    if (!registryText.includes(item.name.toLowerCase())) return false;
    return sha256File(target) === item.sha256;
  });
}

function packFontBatches(fonts, maxFiles = MAX_STAGE_FONT_FILES) {
  const batches = [];
  let current = [];
  let count = 0;
  for (const font of fonts) {
    const ttfCount = Array.isArray(font.files) ? font.files.filter(f => String(f.file || '').endsWith('.ttf')).length : 1;
    const weight = Math.max(1, ttfCount);
    if (current.length > 0 && count + weight > maxFiles) {
      batches.push(current);
      current = [];
      count = 0;
    }
    current.push(font);
    count += weight;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// Windows PowerShell 5.1 with its own modules, also when Node was started from PowerShell 7.
function powershell(run, args, options) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, ...options,
    env: { ...process.env, PSModulePath: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } });
}

// Windows PowerShell 5.1 cannot start a script whose path is longer than MAX_PATH;
// such a source is copied to a short temporary folder first.
function scriptRoot(repoRoot, inputs) {
  if (path.join(repoRoot, 'scripts/install-font.ps1').length < 200) return { root: repoRoot, dispose() {} };
  return stageScriptFiles(repoRoot, ['scripts/install-font.ps1', 'extensions/aster-appearance/install-font.ps1', ...inputs], 'workstation-font-');
}

function readFontManifest(repoRoot) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'font.json'), 'utf8'));
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (manifest.family !== 'JetBrains Mono' || manifest.source !== JETBRAINS_SOURCE || files.length !== 2
    || files.some(file => !/^JetBrainsMono(?:-Italic)?\[wght\]\.ttf$/.test(file.source) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || file.name !== 'Aster-jetbrainsmono-' + file.sha256.slice(0, 12) + '.ttf')) {
    throw new Error('Invalid pinned font manifest');
  }
  return manifest;
}

function ensureJetBrainsMono(options = {}) {
  const { dryRun = false, log = console.log, platform = process.platform,
    repoRoot = path.resolve(__dirname, '..'), run = spawnSync, envPaths = null } = options;
  if (platform !== 'win32') return { installed: false, skipped: true, reason: 'Automatic font installation requires Windows' };
  const manifest = readFontManifest(repoRoot);
  if (dryRun) {
    log('  [DRY-RUN] Would keep an installed JetBrains Mono, or install the 2 verified JetBrains Mono files of Aster Atelier for the current Windows user.');
    return { installed: false, dryRun: true };
  }
  // Fast-path on real Windows hosts when the pinned user TTFs are already installed and registered in HKCU.
  if (!options.run) {
    const localAppData = envPaths?.localAppData || process.env.LOCALAPPDATA;
    const regText = queryUserFontRegistry(run);
    const sets = [manifest.files, manifest.legacyFiles || []].filter(list => list.length);
    if (regText && sets.some(set => arePinnedFontsInstalled(localAppData, set, regText))) {
      log('  JetBrains Mono: verified installed files and HKCU registration (0 PowerShell calls).');
      return { installed: true, unchanged: true };
    }
  }
  log('  JetBrains Mono: an installed copy is kept; otherwise the verified files of Aster Atelier are installed (no download).');
  const errorReportPath = path.join(os.tmpdir(), `workstation-font-error-${randomUUID()}.json`);
  const staged = scriptRoot(repoRoot, ['config/font.json', manifest.source]);
  try {
    const result = powershell(run, ['-File', path.join(staged.root, 'scripts', 'install-font.ps1'),
      '-ManifestPath', path.join(staged.root, 'config/font.json'), '-ErrorReportPath', errorReportPath], { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      let detail = '';
      try {
        const report = JSON.parse(fs.readFileSync(errorReportPath, 'utf8').replace(/^\uFEFF/, ''));
        if (typeof report.stage === 'string' && typeof report.message === 'string') detail = `: ${report.stage}: ${report.message}`;
      } catch { /* the exit code is reported instead */ }
      throw new Error('JetBrains Mono installation/verification failed'
        + (result.error ? ': ' + result.error.message : ` (exit ${result.status})`) + detail);
    }
  } finally {
    fs.rmSync(errorReportPath, { force: true });
    staged.dispose();
  }
  return { installed: true };
}

// The other Aster Atelier families ship inside the extension. Setup registers
// the missing ones for the current Windows user from those pinned files, so a
// family picked in the studio works without a download.
function ensureAsterFonts(options = {}) {
  const { dryRun = false, log = console.log, platform = process.platform,
    repoRoot = path.resolve(__dirname, '..'), run = spawnSync, envPaths = null } = options;
  if (platform !== 'win32') return { installed: [], skipped: true, reason: 'Automatic font installation requires Windows' };
  // The installed Aster Atelier folder holds every pinned font file; a full checkout does too.
  const root = options.asterRoot || path.join(repoRoot, 'extensions', 'aster-appearance');
  const fonts = JSON.parse(fs.readFileSync(path.join(root, 'fonts.json'), 'utf8'));
  const processOptions = { encoding: 'utf8', timeout: 120000 };

  // Fast-path on real Windows hosts: check pinned user font files + HKCU registry first (0 PowerShell calls when all present).
  if (!options.run && !dryRun) {
    const localAppData = envPaths?.localAppData || process.env.LOCALAPPDATA;
    const regText = queryUserFontRegistry(run);
    if (localAppData && regText) {
      const expectedSpecs = fonts.flatMap(font =>
        (font.files || [])
          .filter(item => String(item.file || '').endsWith('.ttf'))
          .map(item => ({ name: `Aster-${font.id}-${item.sha256.slice(0, 12)}.ttf`, sha256: item.sha256 })));
      if (arePinnedFontsInstalled(localAppData, expectedSpecs, regText)) {
        log(`  Aster fonts: ${fonts.length} already present, 0 registered from the bundle.`);
        return { installed: [], unchanged: true };
      }
    }
  }

  const listed = powershell(run, ['-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; '
    + '(New-Object System.Drawing.Text.InstalledFontCollection).Families.Name | ConvertTo-Json -Compress'], processOptions);
  if (listed.error || listed.status !== 0) throw new Error('Could not list installed fonts: ' + (listed.error?.message || listed.stderr));
  const names = new Set([].concat(JSON.parse(String(listed.stdout).replace(/^\uFEFF/, '') || '[]')).map(name => String(name).toLowerCase()));
  const missing = fonts.filter(font => !names.has(font.family.toLowerCase()));
  if (dryRun) {
    log(`  [DRY-RUN] Would register ${missing.length} bundled Aster font families for the current Windows user.`);
    return { installed: [], dryRun: true, missing: missing.map(font => font.family) };
  }
  const { stageBundled } = require(path.join(root, 'font-service.cjs'));
  const script = missing.length ? scriptRoot(repoRoot, []) : null;
  const createdStages = [];
  try {
    const batches = packFontBatches(missing, MAX_STAGE_FONT_FILES);
    if (!options.run && batches.length > 1) {
      // Coalesce all missing batches into 1 PowerShell invocation on real hosts.
      for (const batch of batches) {
        const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-fonts-batch-'));
        createdStages.push(stage);
        for (const font of batch) stageBundled(root, font, stage);
      }
      const result = powershell(run, ['-File', path.join(script.root, 'scripts', 'install-font.ps1'), '-Stages', createdStages.join('|')], processOptions);
      if (result.error || result.status !== 0) {
        throw new Error('Aster batch font registration failed: ' + (result.error?.message || result.stderr || 'exit ' + result.status));
      }
      for (const font of missing) log(`  Aster font registered: ${font.family}`);
    } else {
      for (const batch of batches) {
        const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-fonts-batch-'));
        try {
          for (const font of batch) {
            stageBundled(root, font, stage);
          }
          const result = powershell(run, ['-File', path.join(script.root, 'scripts', 'install-font.ps1'), '-Stage', stage], processOptions);
          if (result.error || result.status !== 0) {
            throw new Error('Aster batch font registration failed: ' + (result.error?.message || result.stderr || 'exit ' + result.status));
          }
          for (const font of batch) log(`  Aster font registered: ${font.family}`);
        } finally {
          fs.rmSync(stage, { recursive: true, force: true });
        }
      }
    }
  } finally {
    for (const stage of createdStages) fs.rmSync(stage, { recursive: true, force: true });
    script?.dispose();
  }
  log(`  Aster fonts: ${fonts.length - missing.length} already present, ${missing.length} registered from the bundle.`);
  return { installed: missing.map(font => font.family) };
}

module.exports = { ensureJetBrainsMono, ensureAsterFonts, packFontBatches, MAX_STAGE_FONT_FILES };
