'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
const crypto = require('node:crypto');
const os = require('node:os');
const owned = require('./owned-files');
const { readJsonFile } = require('./jsonc');
const gallery = require('../scripts/install-gallery-extension.cjs');
const { installationArchitecture, productDirectory } = require('./install-paths');
const verifiedInstall = require('./verified-extension-install');
const scriptStaging = require('./script-staging');
const extensionReset = require('./extension-reset');
const { extractZip } = require('../scripts/vsix-zip.cjs');
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, `.${path.basename(filePath)}-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, filePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function resolveBackupsRoot(extensionsDir, explicitBackupsDir) {
  if (explicitBackupsDir) return path.resolve(explicitBackupsDir);
  const userHome = path.dirname(path.dirname(path.resolve(extensionsDir)));
  return owned.guard(userHome, '.vscode-workstation/backups');
}

function createInventoryCache(cliPath, extensionsDir, listInstalled = getInstalledExtensions) {
  let cached = null;
  return {
    has() { return cached !== null; },
    peek() { return cached; },
    get(opts = {}) {
      if (cached !== null) return cached;
      cached = listInstalled(cliPath, { ...(extensionsDir ? { extensionsDir } : {}), ...opts });
      return cached;
    },
    invalidate() { cached = null; },
    update(list) { cached = Array.isArray(list) ? list : null; },
  };
}

function createExtensionsDirCache(extensionsDir) {
  let indexLoaded = false;
  let indexBytes = null;
  let indexEntries = null;
  let indexError = null;
  let obsoleteLoaded = false;
  let obsoleteMap = null;
  let dirEntries = null;
  let rootReal = null;
  return {
    invalidate() {
      indexLoaded = false;
      indexBytes = null;
      indexEntries = null;
      indexError = null;
      obsoleteLoaded = false;
      obsoleteMap = null;
      dirEntries = null;
      rootReal = null;
    },
    getIndex() {
      if (!indexLoaded) {
        indexLoaded = true;
        try {
          const indexPath = owned.guard(extensionsDir, 'extensions.json');
          if (fs.existsSync(indexPath)) {
            indexBytes = fs.readFileSync(indexPath);
            indexEntries = JSON.parse(indexBytes.toString('utf8'));
          }
        } catch (error) {
          indexError = error;
        }
      }
      return { bytes: indexBytes, entries: indexEntries, error: indexError };
    },
    getObsolete() {
      if (!obsoleteLoaded) {
        obsoleteLoaded = true;
        try {
          const obsoleteFile = owned.guard(extensionsDir, '.obsolete');
          obsoleteMap = fs.existsSync(obsoleteFile) ? readJsonFile(obsoleteFile, { emptyValue: {} }) : {};
        } catch {
          obsoleteMap = null;
        }
      }
      return obsoleteMap;
    },
    getDirEntries() {
      if (dirEntries === null) {
        rootReal = fs.realpathSync(extensionsDir);
        dirEntries = fs.readdirSync(rootReal, { withFileTypes: true });
      }
      return dirEntries;
    },
  };
}

function formatWinCmdArgs(cliPath, args) {
  if (/["%\r\n]/.test(cliPath)) throw new Error('Unsupported CLI/package path characters');
  const parts = [`"${cliPath}"`];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (/["%\r\n]/.test(arg)) throw new Error('Unsupported CLI/package path characters');
    if (arg === '--install-extension' || arg === '--uninstall-extension') {
      parts.push(arg);
      if (i + 1 < args.length) {
        const next = String(args[++i]);
        if (/["%\r\n]/.test(next)) throw new Error('Unsupported CLI/package path characters');
        parts.push(`"${next}"`);
      }
    } else {
      parts.push(arg);
    }
  }
  return parts.join(' ');
}

function runExtensionCommand(cliPath, args, tools, processOptions = {}) {
  const options = { stdio: tools.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', windowsHide: true, ...processOptions };
  if (tools.platform === 'win32' && /\.cmd$/i.test(cliPath)) {
    const command = formatWinCmdArgs(cliPath, args);
    tools.exec(command, options);
    return { status: 0 };
  }
  return tools.run(cliPath, args, options);
}

function getInstalledExtensions(cliPath, options = {}) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    if (options.strict) throw new Error('VS Code CLI unavailable for extension inventory');
    return [];
  }
  if (/["%\r\n]/.test(cliPath)) throw new Error('Unsupported CLI path characters');
  // An answer (exit 0) is asked up to three times. A failing CLI is given more
  // time: right after the IDE's first start on a new profile it can fail for a
  // few seconds while the IDE releases its files. Its own error text is kept.
  const wait = options.sleep || sleep;
  let lastError, emptyResponses = 0, answers = 0, failures = 0;
  while (answers < 3 && failures < 6) {
    try {
      const out = execSync(`"${cliPath}" --list-extensions --show-versions`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 30000,
      });
      answers++;
      const installed = out
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => /^[a-z0-9-]+\.[a-z0-9-]+@\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(line))
        .map(line => {
          const at = line.lastIndexOf('@');
          return {
            id: line.slice(0, at).toLowerCase(),
            version: line.slice(at + 1),
            raw: line,
          };
        });
      if (installed.length) return installed;
      if (!out.trim()) {
        if (options.extensionsDir) {
          try {
            const idxPath = owned.guard(options.extensionsDir, 'extensions.json');
            if (!fs.existsSync(idxPath)) return [];
            const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
            if (Array.isArray(parsed) && parsed.length === 0) return [];
          } catch { /* fall through to normal empty-response retry */ }
        }
        emptyResponses++;
      }
      lastError = new Error('CLI returned no extension inventory');
      if (answers < 3) wait(500);
    } catch (error) {
      failures++;
      // The IDE prints this registration notice on every CLI run; it is not the failure.
      const detail = String(error.stderr || '').split(/\r?\n/).map(line => line.trim())
        .filter(Boolean).slice(-6).join(' | ');
      lastError = new Error(String(error.message || error).split(/\r?\n/)[0]
        + (Number.isInteger(error.status) ? ' (exit ' + error.status + ')' : '') + (detail ? ': ' + detail.slice(0, 1500) : ''));
      if (failures < 6) wait(Math.min(8000, 1000 * 2 ** (failures - 1)));
    }
  }
  if (emptyResponses === 3) return [];
  if (options.strict) throw new Error('VS Code CLI extension inventory failed after ' + (answers + failures) + ' attempts: ' + (lastError?.message || 'unknown error'));
  return [];
}

function queryBatchMetadata(ids, target, run = spawnSync, log = console.log, wait = sleep) {
  if (!Array.isArray(ids) || !ids.length || !target) return null;
  const script = path.join(__dirname, '../scripts/install-gallery-extension.cjs');
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = run(process.execPath, [script, '--metadata-batch', JSON.stringify(ids), JSON.stringify(target)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 90000,
        env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed.results && typeof parsed.results === 'object' ? parsed.results : parsed;
        }
      } catch { /* fall through to retry/single fallback */ }
    }
    const reason = res.error?.message || (res.stderr || '').trim() || 'unknown error';
    const temporary = /HTTP (?:408|429|5\d\d)\b|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed? ?out/i.test(reason);
    if (!temporary || attempt === 3) {
      log('  Batch Marketplace metadata check fell back to per-extension queries: ' + reason);
      return null;
    }
    log(`  Batch metadata attempt ${attempt}/3 failed; retrying...`);
    wait(attempt * 500);
  }
  return null;
}

function downloadBatchVsix(jobs, target, run = spawnSync, log = console.log) {
  if (!Array.isArray(jobs) || !jobs.length) return {};
  const script = path.join(__dirname, '../scripts/install-gallery-extension.cjs');
  const args = [script, '--download-batch', JSON.stringify(jobs)];
  if (target) args.push(JSON.stringify(target));
  const res = run(process.execPath, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 900000,
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
  if (res.error || res.status !== 0) {
    const reason = res.error?.message || (res.stderr || '').trim() || 'batch download failed';
    log('  Parallel VSIX batch download fell back to per-extension download: ' + reason);
    return {};
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed.results && typeof parsed.results === 'object' ? parsed.results : parsed)
      : {};
    const out = {};
    for (const job of jobs) {
      const key = String(job.id || '').toLowerCase();
      if (map[key] && !map[key].error && fs.existsSync(job.file)) {
        out[key] = { ok: true, file: job.file, ...map[key] };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function installGalleryExtensions(cliPath, catalog, options = {}) {
  const { dryRun = false, log = console.log, listInstalled = getInstalledExtensions,
    install = installExtension, extensionsDir = null, run = spawnSync,
    exec = execSync, platform = process.platform, backupsDir = null } = options;
  const wait = options.sleep || sleep;
  const required = catalog.filter(ext => ext.source === 'gallery');
  const failures = [];
  if (required.length) {
    const listOpts = { strict: true, ...(extensionsDir ? { extensionsDir } : {}), ...(options.sleep ? { sleep: options.sleep } : {}) };
    const installed = dryRun ? []
      : options.inventoryCache ? [...options.inventoryCache.get(listOpts)]
        : [...listInstalled(cliPath, listOpts)];
    const dirCache = options.dirCache || (extensionsDir ? createExtensionsDirCache(extensionsDir) : null);
    let batchMeta = null;
    let batchDownloads = {};
    let batchDir = null;
    const batchInstalled = new Map();
    const useBatch = !dryRun && Boolean(options.target) && install === installExtension && required.length > 1;
    try {
      if (useBatch) {
        const latestExts = required.filter(ext => ext.trackLatest === true);
        if (latestExts.length) {
          log(`  Checking latest compatible Marketplace versions in 1 batch for ${latestExts.length} extensions...`);
          batchMeta = queryBatchMetadata(latestExts.map(ext => ext.id), options.target, run, log, wait);
        }
        if (batchMeta) {
          const downloadJobs = [];
          batchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-batch-'));
          for (const ext of latestExts) {
            const key = ext.id.toLowerCase();
            const entry = batchMeta[key];
            if (!entry || entry.error || !/^\d+\.\d+\.\d+$/.test(entry.version || '')) continue;
            const current = installed.find(item => item.id === key);
            const reusable = current && inspectReusableGalleryExtension(ext.id, current.version, extensionsDir, options.target, installed, dirCache);
            if (reusable && compareReleaseVersions(current.version, entry.version) >= 0) continue;
            downloadJobs.push({
              id: ext.id,
              version: entry.version,
              targetPlatform: entry.targetPlatform || undefined,
              file: path.join(batchDir, key + '-' + entry.version + '.vsix'),
            });
          }
          if (downloadJobs.length > 1) {
            log(`  Downloading ${downloadJobs.length} Marketplace VSIX packages in parallel (4 workers)...`);
            batchDownloads = downloadBatchVsix(downloadJobs, options.target, run, log);
          }
          // Install validated multi-VSIX downloads in 1 (or chunked) VS Code CLI invocation,
          // with automatic per-extension fallback for any extension that fails to register.
          const readyForBatchCli = [];
          for (const job of downloadJobs) {
            const key = job.id.toLowerCase();
            const dlInfo = batchDownloads[key];
            if (!dlInfo?.ok || !dlInfo.file || !fs.existsSync(dlInfo.file)) continue;
            try {
              const manifest = gallery.readVsixManifest(fs.readFileSync(dlInfo.file), job.id, undefined);
              if (manifest.version !== job.version) continue;
              if (options.target && !gallery.engineCompatible(manifest.engines?.vscode, options.target.version, options.target.date)) continue;
              readyForBatchCli.push({ id: job.id, key, file: dlInfo.file, version: manifest.version });
            } catch { /* per-extension loop handles validation errors cleanly */ }
          }
          if (readyForBatchCli.length >= 2 && cliPath && fs.existsSync(cliPath)) {
            const chunks = [];
            let currentChunk = [];
            let approxLen = cliPath.length + 32;
            for (const item of readyForBatchCli) {
              const addLen = item.file.length + 24;
              if (currentChunk.length && approxLen + addLen > 6000) {
                chunks.push(currentChunk);
                currentChunk = [];
                approxLen = cliPath.length + 32;
              }
              currentChunk.push(item);
              approxLen += addLen;
            }
            if (currentChunk.length) chunks.push(currentChunk);
            let anyBatchSuccess = false;
            for (const chunk of chunks) {
              log(`  Installing ${chunk.length} verified Marketplace VSIX packages in 1 CLI batch...`);
              try {
                const cliArgs = [...chunk.flatMap(item => ['--install-extension', item.file]), '--force'];
                const res = runExtensionCommand(cliPath, cliArgs, { run, exec, platform, quiet: options.quiet },
                  { timeout: Math.max(180000, chunk.length * 45000) });
                if (!res?.error && res?.status === 0) anyBatchSuccess = true;
                else log(`  Batch VSIX install returned exit ${res?.status ?? 'error'}; verifying and falling back per extension as needed.`);
              } catch (error) {
                log(`  Batch VSIX install failed (${error.message}); falling back per extension.`);
              }
            }
            if (anyBatchSuccess) {
              try {
                dirCache?.invalidate();
                const postBatch = listInstalled(cliPath, listOpts);
                installed.length = 0;
                installed.push(...postBatch);
                options.inventoryCache?.update(installed);
                for (const item of readyForBatchCli) {
                  if (installed.some(entry => entry.id === item.key && entry.version === item.version)) {
                    batchInstalled.set(item.key, item.version);
                  }
                }
                if (batchInstalled.size) {
                  log(`  Verified ${batchInstalled.size}/${readyForBatchCli.length} extensions registered from batch install.`);
                }
              } catch (error) {
                log(`  Post-batch inventory check failed (${error.message}); falling back per extension.`);
              }
            }
          }
        }
      }
      for (const [index, ext] of required.entries()) {
        try {
          log(`  Extension [${index + 1}/${required.length}]: ${ext.id}`);
          const key = ext.id.toLowerCase();
          const trackLatest = ext.trackLatest === true;
          const already = installed.find(item => item.id === key
            && (trackLatest || item.version === ext.version || ext.allowCompatibleVersion));
          const reusable = already && !batchInstalled.has(key)
            && inspectReusableGalleryExtension(ext.id, already.version, extensionsDir, options.target, installed, dirCache);
          let currentVersion = already?.version || ext.version;
          if (batchInstalled.has(key)) {
            currentVersion = batchInstalled.get(key);
            log(`  Installed latest ${ext.id}@${currentVersion} (batch).`);
          } else if (reusable && !trackLatest && options.refreshExisting !== true) {
            log(`  Extension ${ext.id}@${already.version} already installed and compatible; keeping it without a Marketplace download.`);
          } else {
            const prefetchedMeta = batchMeta?.[key] && !batchMeta[key].error ? batchMeta[key] : undefined;
            const dlInfo = batchDownloads?.[key];
            const prefetchedArtifact = dlInfo?.ok && dlInfo.file && fs.existsSync(dlInfo.file) ? dlInfo.file : undefined;
            const installOpts = { version: ext.version,
              allowCompatibleVersion: ext.allowCompatibleVersion, marketplaceFallback: ext.marketplaceFallback,
              trackLatest, dryRun, log, target: options.target, extensionsDir };
            if (install === installExtension) {
              if (options.run) installOpts.run = run;
              if (options.exec) installOpts.exec = exec;
              if (options.platform) installOpts.platform = platform;
              if (options.quiet !== undefined) installOpts.quiet = options.quiet;
              if (options.sleep) installOpts.sleep = options.sleep;
              if (options.listInstalled) installOpts.listInstalled = listInstalled;
              if (prefetchedMeta) installOpts.prefetchedSelected = prefetchedMeta;
              if (prefetchedArtifact) installOpts.prefetchedArtifact = prefetchedArtifact;
              if (!dryRun) {
                installOpts.cachedInventory = installed;
                installOpts.dirCache = dirCache;
              }
            }
            const result = install(cliPath, ext.id, installOpts);
            if (!result.success) {
              failures.push('Extension failed: ' + ext.id + (result.error ? ': ' + result.error : ''));
              continue;
            }
            currentVersion = result.version || ext.version;
            if (!dryRun && currentVersion) {
              if (!result.skipped) dirCache?.invalidate();
              const existingIdx = installed.findIndex(item => item.id === key);
              const nextEntry = { id: key, version: currentVersion, raw: `${key}@${currentVersion}` };
              if (existingIdx >= 0) installed[existingIdx] = nextEntry;
              else installed.push(nextEntry);
              options.inventoryCache?.update(installed);
            }
          }
          if (!dryRun) archiveStaleExtensionDirs(extensionsDir, ext.id, log, currentVersion, options.target?.platform,
            reusable && !trackLatest && options.refreshExisting !== true ? reusable.relativeLocation : undefined,
            { backupsDir, cache: dirCache });
        } catch (error) {
          failures.push('Extension failed: ' + ext.id + ': ' + error.message);
          log('  ' + failures.at(-1));
        }
      }
    } finally {
      if (batchDir && fs.existsSync(batchDir)) fs.rmSync(batchDir, { recursive: true, force: true });
    }
  }
  return { failures };
}

function inspectReusableGalleryExtension(id, version, extensionsDir, target, inventory, dirCache = null) {
  if (!extensionsDir || !target || !/^win32-(?:x64|arm64)$/.test(target.platform)
    || !/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i.test(target.version)
    || !/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(id)
    || !/^\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(version)
    || !Array.isArray(inventory) || !inventory.some(item => item.id === id.toLowerCase() && item.version === version)) return null;
  id = id.toLowerCase();
  const platformValue = value => value === undefined || value === 'undefined' || value === 'universal' ? null : value;
  try {
    let index;
    let obsolete;
    if (dirCache) {
      const idx = dirCache.getIndex();
      if (idx.error || !Array.isArray(idx.entries)) return null;
      index = idx.entries;
      obsolete = dirCache.getObsolete();
    } else {
      index = JSON.parse(fs.readFileSync(owned.guard(extensionsDir, 'extensions.json'), 'utf8'));
      if (!Array.isArray(index)) return null;
      const obsoleteFile = owned.guard(extensionsDir, '.obsolete');
      obsolete = fs.existsSync(obsoleteFile) ? readJsonFile(obsoleteFile, { emptyValue: {} }) : {};
    }
    if (!obsolete || typeof obsolete !== 'object' || Array.isArray(obsolete)
      || Object.values(obsolete).some(value => typeof value !== 'boolean')) return null;
    const entries = index.filter(entry => entry?.identifier?.id?.toLowerCase() === id && entry.version === version);
    for (const entry of entries) {
      try {
        const location = entry.relativeLocation;
        const prefix = id + '-' + version.toLowerCase();
        if (typeof location !== 'string' || /[/\\]/.test(location)
          || !(location.toLowerCase() === prefix || location.toLowerCase().startsWith(prefix + '-'))
          || Object.entries(obsolete).some(([name, removed]) => name.toLowerCase() === location.toLowerCase() && removed)
          || !['gallery', 'vsix'].includes(entry.metadata?.source)) continue;
        const packageDir = owned.guard(extensionsDir, location);
        const manifest = JSON.parse(fs.readFileSync(owned.guard(packageDir, 'package.json'), 'utf8'));
        if (`${manifest.publisher}.${manifest.name}`.toLowerCase() !== id || manifest.version !== version) continue;
        const platforms = [entry.metadata?.targetPlatform, manifest.__metadata?.targetPlatform].map(platformValue).filter(Boolean);
        const suffix = location.slice(prefix.length);
        if (suffix && platformValue(suffix.slice(1).toLowerCase())) platforms.push(suffix.slice(1).toLowerCase());
        if (platforms.some(platform => platform !== target.platform)
          || !gallery.engineCompatible(manifest.engines?.vscode, target.version, target.date)) continue;
        if (manifest.extensionDependencies !== undefined && (!Array.isArray(manifest.extensionDependencies)
          || !manifest.extensionDependencies.every(dependency => typeof dependency === 'string'
            && (inventory.some(item => item.id === dependency.toLowerCase())
              || (Array.isArray(target.builtinExtensions) && target.builtinExtensions.includes(dependency.toLowerCase())))))) continue;
        const payload = [];
        if (manifest.main !== undefined) {
          if (typeof manifest.main !== 'string' || !manifest.main) continue;
          payload.push(manifest.main);
        }
        for (const key of ['themes', 'iconThemes', 'productIconThemes', 'grammars', 'snippets', 'languages']) {
          const values = manifest.contributes?.[key];
          if (values !== undefined && !Array.isArray(values)) throw new Error('Invalid installed contribution metadata');
          for (const value of values || []) {
            if (value.path !== undefined) payload.push(value.path);
            if (key === 'languages' && value.configuration !== undefined) payload.push(value.configuration);
          }
        }
        for (const localization of manifest.contributes?.localizations || []) {
          for (const translation of localization.translations || []) payload.push(translation.path);
        }
        if (!payload.length) continue;
        const intact = payload.every(relative => {
          if (typeof relative !== 'string' || !relative) return false;
          const clean = relative.replace(/^(?:\.\/)+/, '');
          const file = owned.guard(packageDir, clean);
          const candidates = relative === manifest.main ? [file, file + '.js', file + '.json', file + '.node', path.join(file, 'index.js')] : [file];
          return candidates.some(candidate => {
            owned.guard(packageDir, path.relative(packageDir, candidate).split(path.sep).join('/'));
            const stat = fs.statSync(candidate, { throwIfNoEntry: false });
            return Boolean(stat && stat.isFile() && stat.size > 0);
          });
        });
        if (intact) return { version, relativeLocation: location };
      } catch {   }
    }
  } catch {   }
  return null;
}

function selectCleanExtensionPackages(env, catalog, options = {}) {
  const root = env.extensionsDir;
  if (!fs.existsSync(root)) return { keepLocations: [] };
  const dirCache = options.dirCache || createExtensionsDirCache(root);
  const idx = dirCache.getIndex();
  const index = !idx.error && Array.isArray(idx.entries) ? idx.entries : [];
  const installed = options.listInstalled ? options.listInstalled(env.cliPath, { strict: true })
    : options.inventoryCache ? options.inventoryCache.get({ strict: true })
      : options.isolated ? index.filter(entry => typeof entry?.identifier?.id === 'string' && typeof entry.version === 'string')
        .map(entry => ({ id: entry.identifier.id.toLowerCase(), version: entry.version }))
        : getInstalledExtensions(env.cliPath, { strict: true, extensionsDir: root });
  const target = options.target || (options.isolated ? null : galleryTarget(env));
  const required = catalog;
  const candidates = new Map();
  function candidate(id, policy) {
    if (candidates.has(id)) return candidates.get(id);
    let found = null;
    for (const item of installed.filter(item => item.id === id && (!policy?.version || policy.trackLatest
      || policy.allowCompatibleVersion || item.version === policy.version))) {
      const match = inspectReusableGalleryExtension(id, item.version, root, target, installed, dirCache);
      if (match) { found = match; break; }
    }
    if (policy?.source === 'local-vsix') {
      const locations = index.filter(entry => entry?.identifier?.id?.toLowerCase() === id && entry.version === policy.version)
        .map(entry => entry.relativeLocation);
      if (options.isolated) locations.push(id + '-' + policy.version, id + '-' + policy.version + '-universal');
      for (const location of locations) {
        if (typeof location !== 'string' || ![id + '-' + policy.version, id + '-' + policy.version + '-universal'].includes(location)
          || (!options.isolated && !installed.some(item => item.id === id && item.version === policy.version))) continue;
        try {
          const manifest = JSON.parse(fs.readFileSync(owned.guard(root, location + '/package.json'), 'utf8'));
          if (`${manifest.publisher}.${manifest.name}`.toLowerCase() === id && manifest.version === policy.version) {
            found = { version: policy.version, relativeLocation: location }; break;
          }
        } catch {   }
      }
    }
    if (found) {
      try { found.dependencies = JSON.parse(fs.readFileSync(owned.guard(root, found.relativeLocation + '/package.json'), 'utf8')).extensionDependencies || []; }
      catch { found = null; }
      if (found && (!Array.isArray(found.dependencies) || found.dependencies.some(value => typeof value !== 'string'))) found = null;
    }
    candidates.set(id, found);
    return found;
  }
  for (const entry of required) candidate(entry.id.toLowerCase(), entry);
  const keep = new Set();
  function closure(id, visiting, selected) {
    if (target?.builtinExtensions?.includes(id)) return true;
    if (visiting.has(id)) return true;
    const match = candidate(id);
    if (!match) return false;
    const next = new Set(visiting).add(id);
    for (const dependency of match.dependencies) if (!closure(dependency.toLowerCase(), next, selected)) return false;
    selected.add(match.relativeLocation);
    return true;
  }
  for (const entry of required) {
    const selected = new Set();
    if (closure(entry.id.toLowerCase(), new Set(), selected)) for (const location of selected) keep.add(location);
  }
  return { keepLocations: [...keep].sort() };
}

function installExtension(cliPath, extensionId, options = {}) {
  const { dryRun = false, log = console.log, version, allowCompatibleVersion = false, marketplaceFallback = false,
    trackLatest = false, run = spawnSync, listInstalled = getInstalledExtensions, exec = execSync, platform = process.platform } = options;
  if (dryRun) {
    log(`  [DRY-RUN] Would install extension: ${extensionId}`);
    return { success: true, dryRun: true };
  }
  if (!cliPath || !fs.existsSync(cliPath)) {
    throw new Error(`VS Code CLI not found for installing: ${extensionId}`);
  }

  log(`  Installing extension: ${extensionId}...`);
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(extensionId)) throw new Error('Invalid extension identifier');
  if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid extension version');
  if (trackLatest && !dryRun) {
    try {
      return installLatestFromMarketplace(cliPath, extensionId, {
        run, listInstalled, exec, log, platform, target: options.target, extensionsDir: options.extensionsDir,
        prefetchedSelected: options.prefetchedSelected, prefetchedArtifact: options.prefetchedArtifact,
        cachedInventory: options.cachedInventory, dirCache: options.dirCache,
        sleep: options.sleep, quiet: options.quiet,
      });
    } catch (error) {
      log('  Latest version check failed: ' + error.message);
      return { success: false, error: error.message };
    }
  }
  function install(target) {
    try {
      return runExtensionCommand(cliPath, ['--install-extension', target, '--force'], { run, exec, platform, quiet: options.quiet });
    } catch (error) {
      if (platform !== 'win32' || !/\.cmd$/i.test(cliPath)) throw error;
      return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
    }
  }
  function registered(result, expectedVersion) {
    const listOpts = { ...(options.extensionsDir ? { extensionsDir: options.extensionsDir } : {}), ...(options.sleep ? { sleep: options.sleep } : {}) };
    return result.status === 0 && listInstalled(cliPath, listOpts).find(item => item.id === extensionId.toLowerCase() && (!expectedVersion || item.version === expectedVersion));
  }
  let result = install(version ? extensionId + '@' + version : extensionId);
  if (registered(result, version)) return { success: true };
  if (version && allowCompatibleVersion) {
    log(`  Preferred ${extensionId}@${version} unavailable; asking the IDE for its compatible gallery version...`);
    result = install(extensionId);
    const actual = registered(result);
    if (actual) {
      log(`  Registered ${extensionId}@${actual.version}; preferred snapshot version was ${version}.`);
      return { success: true, version: actual.version, exact: actual.version === version };
    }
  }
  if (marketplaceFallback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-gallery-'));
    try {
      for (const requestedVersion of new Set([version || 'latest', ...(allowCompatibleVersion ? ['latest'] : [])])) {
        try {
          log(`  Downloading official Marketplace VSIX: ${extensionId}@${requestedVersion}...`);
          const artifact = path.join(directory, extensionId + '-' + requestedVersion + '.vsix');
          const download = run(process.execPath, [path.join(__dirname, '../scripts/install-gallery-extension.cjs'), extensionId, requestedVersion, artifact],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 120000,
              env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
          if (download.error || download.status !== 0) throw new Error(download.error?.message || download.stderr?.trim() || 'VSIX download failed');
          const manifest = gallery.readVsixManifest(fs.readFileSync(artifact), extensionId,
            requestedVersion === 'latest' ? undefined : requestedVersion);
          result = install(artifact);
          if (registered(result, manifest.version)) {
            log(`  Registered official VSIX ${extensionId}@${manifest.version}; preferred version: ${version || 'latest'}.`);
            return { success: true, method: 'marketplace-vsix', version: manifest.version, exact: !version || manifest.version === version };
          }
          log(`  IDE did not register ${extensionId}@${manifest.version}; compatibility checks remain enabled.`);
        } catch (error) { log('  Marketplace fallback: ' + error.message); }
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  return { success: false, code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function compareReleaseVersions(left, right) {
  const parse = value => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i.exec(value);
    if (!match) throw new Error('Invalid installed extension version: ' + value);
    return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') };
  };
  const a = parse(left), b = parse(right);
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) { if (BigInt(x) === BigInt(y)) continue; return BigInt(x) > BigInt(y) ? 1 : -1; }
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function previewExtensionVersions(selected, env, { checkMarketplace = false, log = console.log } = {}) {
  if (!selected.length) return [];
  const index = owned.guard(env.extensionsDir, 'extensions.json');
  const registered = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : [];
  if (!Array.isArray(registered)) throw new Error('Invalid extension registration index: ' + index);
  const versions = new Map(registered.map(entry => [entry?.identifier?.id?.toLowerCase(), entry?.version]));
  const ids = selected.filter(item => item.trackLatest).map(item => item.id);
  const metadata = checkMarketplace && env.ideRoot && ids.length
    ? queryBatchMetadata(ids, galleryTarget(env), spawnSync, log) : null;
  return selected.map(item => {
    const key = item.id.toLowerCase(), from = versions.get(key) || null;
    const release = metadata?.[key];
    const to = item.trackLatest ? (release && !release.error ? release.version : null) : item.version;
    let action = 'install';
    if (from) {
      if (!to) action = 'check Marketplace';
      else if (from === to) action = 'verify';
      else if (item.trackLatest && compareReleaseVersions(from, to) > 0) action = 'verify newer installed version';
      else action = 'change version';
    }
    return { id: item.id, from, to: to || null, action };
  });
}

function galleryTarget(env) {
  if (!env.ideRoot) throw new Error('IDE installation is required to select compatible extension versions');
  const app = env.appRoot || productDirectory(env.ideRoot);
  if (!app) throw new Error('VS Code Stable product metadata was not found');
  const metadata = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  const product = JSON.parse(fs.readFileSync(path.join(app, 'product.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i.test(metadata.version)) throw new Error('IDE VS Code engine version is invalid');
  const architecture = installationArchitecture(env.ideRoot);
  if (!['x64', 'arm64'].includes(architecture)) throw new Error('IDE architecture is unsupported');
  const builtinExtensions = [];
  const builtinRoot = path.join(app, 'extensions');
  if (fs.existsSync(builtinRoot)) for (const entry of fs.readdirSync(builtinRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const file = owned.guard(builtinRoot, entry.name + '/package.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      const id = `${manifest.publisher}.${manifest.name}`.toLowerCase();
      if (/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(id)) builtinExtensions.push(id);
    } catch {   }
  }
  return { version: metadata.version, date: product.date || undefined, platform: 'win32-' + architecture, builtinExtensions };
}

function installLatestFromMarketplace(cliPath, extensionId, tools = {}) {
  const { run = spawnSync, listInstalled = getInstalledExtensions, exec = execSync, log = console.log } = tools;
  const wait = tools.sleep || sleep;
  const listOpts = { strict: true, ...(tools.extensionsDir ? { extensionsDir: tools.extensionsDir } : {}), ...(tools.sleep ? { sleep: tools.sleep } : {}) };
  const getInventory = () => Array.isArray(tools.cachedInventory) ? tools.cachedInventory : listInstalled(cliPath, listOpts);
  let selected;
  if (tools.target) {
    if (tools.prefetchedSelected && /^\d+\.\d+\.\d+$/.test(tools.prefetchedSelected.version || '')) {
      selected = tools.prefetchedSelected;
    } else {
      let metadata;
      for (let attempt = 1; attempt <= 3; attempt++) {
        metadata = run(process.execPath, [path.join(__dirname, '../scripts/install-gallery-extension.cjs'), '--metadata', extensionId, JSON.stringify(tools.target)],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60000, env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
        if (!metadata.error && metadata.status === 0) break;
        const reason = metadata.error?.message || metadata.stderr || 'unknown error';
        const temporary = /HTTP (?:408|429|5\d\d)\b|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed? ?out/i.test(reason);
        if (temporary && attempt === 3) {
          const inventory = getInventory();
          const current = inventory.find(item => item.id === extensionId.toLowerCase());
          const reusable = current && inspectReusableGalleryExtension(extensionId, current.version, tools.extensionsDir, tools.target, inventory, tools.dirCache);
          if (reusable) {
            log(`  WARNING: ${extensionId} metadata unavailable after 3 attempts; keeping verified ${current.version}. Freshness was not checked: ${reason}`);
            return { success: true, skipped: true, version: current.version, metadataChecked: false };
          }
        }
        if (!temporary || attempt === 3) throw new Error('Latest metadata check failed: ' + reason);
        log(`  Metadata attempt ${attempt}/3 failed for ${extensionId}; retrying the read-only compatible version check.`);
        wait(attempt * 500);
      }
      selected = JSON.parse(metadata.stdout);
    }
    if (!/^\d+\.\d+\.\d+$/.test(selected.version)) throw new Error('Invalid latest compatible version');
    log(`  ${extensionId}: latest compatible ${selected.version}; absolute latest stable ${selected.absoluteLatestVersion || 'not reported'}; ${selected.selectionReason || 'IDE target compatibility checked'}.`);
    const inventory = getInventory();
    const current = inventory.find(item => item.id === extensionId.toLowerCase());
    const reusable = current && inspectReusableGalleryExtension(extensionId, current.version, tools.extensionsDir, tools.target, inventory, tools.dirCache);
    if (reusable && compareReleaseVersions(current.version, selected.version) >= 0) {
      log(`  ${extensionId}@${current.version}: verified installed package; latest compatible ${selected.version}; no VSIX download.`);
      return { success: true, skipped: true, version: current.version, latestVersion: selected.version, metadataChecked: true };
    }
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-latest-'));
  try {
    let artifact = path.join(directory, extensionId + '-latest.vsix');
    if (tools.prefetchedArtifact && fs.existsSync(tools.prefetchedArtifact)) {
      artifact = tools.prefetchedArtifact;
      log(`  Using parallel-downloaded official Marketplace VSIX for ${extensionId}@${selected?.version || 'latest'}.`);
    } else {
      log(`  Checking the official Marketplace for the latest ${extensionId}...`);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const downloadArgs = [path.join(__dirname, '../scripts/install-gallery-extension.cjs'), extensionId, selected?.version || 'latest', artifact];
        if (tools.target) downloadArgs.push(JSON.stringify(tools.target));
        const download = run(process.execPath, downloadArgs,
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 720000,
            env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
        if (!download.error && download.status === 0) break;
        if (fs.existsSync(artifact)) fs.unlinkSync(artifact);
        const reason = download.error?.message || (download.stderr || '').trim() || 'latest VSIX download failed';
        if (attempt === 3) throw new Error('Latest download failed after 3 attempts: ' + reason);
        log(`  Latest download attempt ${attempt}/3 failed: ${reason}; retrying...`);
      }
    }
    const manifest = gallery.readVsixManifest(fs.readFileSync(artifact), extensionId, undefined);
    if (selected && manifest.version !== selected.version) throw new Error('Downloaded version differs from verified compatible metadata');
    if (tools.target && !gallery.engineCompatible(manifest.engines?.vscode, tools.target.version, tools.target.date)) {
      throw new Error('Downloaded extension requires a different VS Code engine: ' + manifest.engines?.vscode);
    }
    const current = getInventory().find(item => item.id === extensionId.toLowerCase());
    let currentCompatible = !tools.target;
    if (current && tools.target && tools.extensionsDir) {
      try {
        const index = tools.dirCache
          ? tools.dirCache.getIndex().entries
          : JSON.parse(fs.readFileSync(owned.guard(tools.extensionsDir, 'extensions.json'), 'utf8'));
        const entry = Array.isArray(index)
          ? index.find(item => item?.identifier?.id?.toLowerCase() === extensionId.toLowerCase() && item.version === current.version)
          : null;
        if (entry && typeof entry.relativeLocation === 'string' && !/[/\\]/.test(entry.relativeLocation)) {
          const installed = JSON.parse(fs.readFileSync(owned.guard(tools.extensionsDir, entry.relativeLocation + '/package.json'), 'utf8'));
          const platform = entry.metadata?.targetPlatform;
          currentCompatible = `${installed.publisher}.${installed.name}`.toLowerCase() === extensionId.toLowerCase()
            && installed.version === current.version && (!platform || platform === 'universal' || platform === tools.target.platform)
            && gallery.engineCompatible(installed.engines?.vscode, tools.target.version, tools.target.date);
        }
      } catch { currentCompatible = false; }
    }
    if (!selected && current && currentCompatible && compareReleaseVersions(current.version, manifest.version) >= 0) {
      log(`  ${extensionId}@${current.version} is current or newer than Marketplace ${manifest.version}; skipping install.`);
      return { success: true, skipped: true, version: current.version, latestVersion: manifest.version };
    }
    log(`  Latest compatible is ${extensionId}@${manifest.version}${current ? ' (installed: ' + current.version + ')' : ''}; installing...`);
    const windowsCommand = tools.platform === 'win32' && /\.cmd$/i.test(cliPath);
    if (windowsCommand && /["%\r\n]/.test(cliPath + artifact)) throw new Error('Unsupported CLI/package path characters');
    let lastReason;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = runExtensionCommand(cliPath, ['--install-extension', artifact, '--force'],
          { run, exec, platform: tools.platform, quiet: tools.quiet }, { timeout: 180000 });
        if (result?.error || result?.status !== 0) throw new Error(result?.error?.message || 'CLI exited with code ' + result?.status);
        const registered = listInstalled(cliPath, listOpts)
          .some(item => item.id === extensionId.toLowerCase() && item.version === manifest.version);
        if (!registered) throw new Error('Expected version is absent from the strict CLI inventory');
        log(`  Installed latest ${extensionId}@${manifest.version}.`);
        return { success: true, version: manifest.version };
      } catch (error) {
        lastReason = error.message;
        if (attempt < 3) {
          log(`  Installation attempt ${attempt}/3 failed for ${extensionId}: ${lastReason}; retrying the verified package...`);
          wait(attempt * 500);
        }
      }
    }
    throw new Error(`latest ${extensionId}@${manifest.version} did not register after 3 installation attempts: ${lastReason}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function archiveStaleExtensionDirs(extensionsDir, id, log = console.log, currentVersion, targetPlatform, preferredLocation, options = {}) {
  if (!extensionsDir) return [];
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(id)) throw new Error('Invalid extension identifier');
  if (targetPlatform !== undefined && !['win32-x64', 'win32-arm64'].includes(targetPlatform)) throw new Error('Unsupported IDE extension target platform');
  id = id.toLowerCase();
  const dirCache = options.cache || null;
  const indexPath = owned.guard(extensionsDir, 'extensions.json');
  let originalIndex;
  let entries;
  if (dirCache) {
    const idx = dirCache.getIndex();
    if (idx.error) throw idx.error;
    if (!idx.bytes) return [];
    originalIndex = idx.bytes;
    entries = idx.entries;
  } else {
    if (!fs.existsSync(indexPath)) return [];
    originalIndex = fs.readFileSync(indexPath);
    entries = JSON.parse(originalIndex.toString('utf8'));
  }
  if (!Array.isArray(entries)) throw new Error('Invalid extension index');
  const active = entries.filter(entry => entry?.identifier?.id?.toLowerCase() === id);
  if (!active.length) return [];
  const candidates = currentVersion ? active.filter(entry => entry.version === currentVersion) : active;
  if (!candidates.length) throw new Error('Verified current extension version missing from index');
  const platform = targetPlatform || process.platform + '-' + process.arch;
  const preferred = (preferredLocation && candidates.find(entry => entry.relativeLocation === preferredLocation))
    || candidates.find(entry => entry.metadata?.targetPlatform === platform)
    || candidates.find(entry => !entry.metadata?.targetPlatform || entry.metadata.targetPlatform === 'universal');
  if (currentVersion && targetPlatform && !preferred) throw new Error('Verified current extension has no package compatible with the IDE architecture');
  const chosen = currentVersion ? [preferred || candidates[0]] : candidates;
  const keep = new Set();
  for (const entry of chosen) {
    const location = entry.relativeLocation;
    if (typeof location !== 'string' || /[/\\]/.test(location) || !location.toLowerCase().startsWith(id + '-')) throw new Error('Unsafe registered extension location');
    const current = owned.guard(extensionsDir, location + '/package.json');
    const manifest = JSON.parse(fs.readFileSync(current, 'utf8'));
    if (`${manifest.publisher}.${manifest.name}`.toLowerCase() !== id || manifest.version !== entry.version) throw new Error('Registered extension manifest mismatch');
    keep.add(location.toLowerCase());
  }
  const dirEntries = dirCache ? dirCache.getDirEntries() : fs.readdirSync(fs.realpathSync(extensionsDir), { withFileTypes: true });
  const staleCandidates = dirEntries.filter(entry => entry.name.toLowerCase().startsWith(id + '-') && !keep.has(entry.name.toLowerCase()));
  if (!(currentVersion && active.length > 1) && staleCandidates.length === 0) return [];
  const backupRoot = resolveBackupsRoot(extensionsDir, options.backupsDir);
  const backupPrefix = id === 'workstation.calm-typescript' ? 'calm-typescript-stale-' : 'extension-stale-';
  const batch = owned.guard(backupRoot, backupPrefix + Date.now() + '-' + crypto.randomUUID());
  if (currentVersion && active.length > 1) {
    fs.mkdirSync(batch, { recursive: true });
    fs.writeFileSync(path.join(batch, 'extensions-index.json'), originalIndex);
    if (!fs.readFileSync(indexPath).equals(originalIndex)) throw new Error('Extension index changed during cleanup; rerun setup');
    const normalized = entries.filter(entry => entry?.identifier?.id?.toLowerCase() !== id);
    normalized.push(chosen[0]);
    const temporary = owned.guard(extensionsDir, '.extensions-' + crypto.randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, JSON.stringify(normalized, null, 2));
      fs.renameSync(temporary, indexPath);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    dirCache?.invalidate();
    log('  Removed duplicate/old registrations for ' + id + '; index backup: ' + batch);
  }
  const archived = [];
  const knownPlatforms = ['universal', 'win32-x64', 'win32-arm64', 'win32-ia32', 'linux-x64', 'linux-arm64',
    'linux-armhf', 'alpine-x64', 'alpine-arm64', 'darwin-x64', 'darwin-arm64', 'web'];
  const registeredCanonicalLocation = name => active.some(entry => {
    if (typeof entry.relativeLocation !== 'string' || entry.relativeLocation.toLowerCase() !== name.toLowerCase()
      || typeof entry.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(entry.version)) return false;
    const expected = id + '-' + entry.version.toLowerCase();
    return name.toLowerCase() === expected || knownPlatforms.some(platform => name.toLowerCase() === expected + '-' + platform);
  });
  for (const entry of staleCandidates) {
    const dir = owned.guard(extensionsDir, entry.name);
    if (!entry.isDirectory()) continue;
    const manifestPath = owned.guard(extensionsDir, entry.name + '/package.json');
    let manifest;
    if (fs.existsSync(manifestPath)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
      catch {   }
    }
    if (manifest && typeof manifest.publisher === 'string' && manifest.publisher
      && typeof manifest.name === 'string' && manifest.name) {
      if (`${manifest.publisher}.${manifest.name}`.toLowerCase() !== id) {
        log('  Warning: preserved extension directory with a different manifest identity: ' + entry.name);
        continue;
      }
    } else if (!registeredCanonicalLocation(entry.name)) {
      log('  Warning: preserved unproven extension directory with missing or invalid package metadata: ' + entry.name);
      continue;
    }
    const backup = owned.guard(batch, entry.name);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.renameSync(dir, backup);
    archived.push(backup);
    log('  Archived old ' + id + ' directory: ' + backup);
  }
  if (archived.length) dirCache?.invalidate();
  return archived;
}

function installBundledCalmTypeScript(cliPath, extensionsDir, sourceDir, options = {}) {
  const { dryRun = false, isolated = false, log = console.log } = options;
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'manifest.json'), 'utf8'));
  const sourcePackage = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
  if (manifest.id !== 'workstation.calm-typescript' || !/^\d+\.\d+\.\d+$/.test(manifest.version)
    || manifest.version !== sourcePackage.version || sourcePackage.publisher + '.' + sourcePackage.name !== manifest.id) throw new Error('Unexpected Calm TypeScript identity');
  const artifact = path.join(sourceDir, 'calm-typescript-' + manifest.version + '.vsix');
  const hashFile = options.hashSource || sha256;
  const sourceKey = `${path.resolve(sourceDir)}@${manifest.version}:${manifest.vsixSha256}`;
  if (!options.cache?.verifiedSources?.has(sourceKey)) {
    if (!fs.existsSync(artifact) || hashFile(artifact) !== manifest.vsixSha256) throw new Error('Bundled Calm TypeScript VSIX hash mismatch');
    options.cache?.verifiedSources?.add(sourceKey);
  }
  if (dryRun) { log('  [DRY-RUN] Would install ' + manifest.id + '@' + manifest.version); return { success: true, dryRun: true }; }
  if (!isolated && (!cliPath || !fs.existsSync(cliPath))) return { success: false, reason: 'VS Code CLI unavailable' };
  const listInstalled = options.listInstalled || getInstalledExtensions;
  const sourceReadmeBytes = fs.readFileSync(path.join(sourceDir, 'README.md'));
  function installedMatch(requireCli = true, useCache = false) {
    if (requireCli) {
      const list = useCache && options.inventoryCache
        ? options.inventoryCache.get()
        : listInstalled(cliPath, { extensionsDir });
      if (!list.some(item => item.id === manifest.id && item.version === manifest.version)) return false;
    }
    const indexPath = path.join(extensionsDir, 'extensions.json');
    if (!fs.existsSync(indexPath)) return false;
    const entries = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return entries.some(entry => {
      const location = entry.relativeLocation;
      if (entry.identifier?.id?.toLowerCase() !== manifest.id || entry.version !== manifest.version
        || typeof location !== 'string' || !location.startsWith(manifest.id + '-' + manifest.version)
        || /[/\\]/.test(location)) return false;
      const bundle = path.join(extensionsDir, location, 'dist/extension.cjs');
      const readme = path.join(extensionsDir, location, 'README.md');
      return fs.existsSync(bundle) && sha256(bundle) === manifest.extensionBundleSha256
        && fs.existsSync(readme) && fs.readFileSync(readme).equals(sourceReadmeBytes);
    });
  }
  function archiveUnregisteredOldVersions() {
    return archiveStaleExtensionDirs(extensionsDir, manifest.id, log, manifest.version,
      undefined, undefined, { backupsDir: options.backupsDir, cache: options.dirCache });
  }

  if (isolated) {
    if (installedMatch(false)) return { success: true, unchanged: true, archived: archiveUnregisteredOldVersions() };
    fs.mkdirSync(extensionsDir, { recursive: true });
    const stage = fs.mkdtempSync(path.join(extensionsDir, '.calm-typescript-stage-'));
    try {
      try {
        extractZip(artifact, stage);
      } catch (error) {
        throw new Error('Cannot unpack bundled Calm TypeScript VSIX in isolated profile: ' + error.message);
      }
      const source = path.join(stage, 'extension');
      const packageJson = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
      if (packageJson.publisher + '.' + packageJson.name !== manifest.id || packageJson.version !== manifest.version
        || sha256(path.join(source, 'dist/extension.cjs')) !== manifest.extensionBundleSha256) throw new Error('Calm TypeScript VSIX contents mismatch');
      const location = manifest.id + '-' + manifest.version + '-universal';
      owned.guard(extensionsDir, location + '/package.json');
      const target = path.join(extensionsDir, location);
      const indexPath = path.join(extensionsDir, 'extensions.json');
      const indexBytes = fs.existsSync(indexPath) ? fs.readFileSync(indexPath) : null;
      const entries = indexBytes !== null ? JSON.parse(indexBytes.toString('utf8')) : [];
      if (!Array.isArray(entries)) throw new Error('Invalid isolated extension index');
      const next = entries.filter(entry => entry.identifier?.id?.toLowerCase() !== manifest.id);
      next.push({ identifier: { id: manifest.id }, version: manifest.version, relativeLocation: location });
      const previous = fs.existsSync(target) ? path.join(extensionsDir, '.calm-typescript-previous-' + crypto.randomUUID()) : null;
      if (previous) fs.renameSync(target, previous);
      try {
        fs.cpSync(source, target, { recursive: true, force: false });
        atomicWriteFile(indexPath, JSON.stringify(next, null, 2));
        if (!installedMatch(false)) throw new Error('Calm TypeScript isolated registration/hash/README verification failed');
        options.dirCache?.invalidate();
        let finalBackup = null;
        if (previous && fs.existsSync(previous)) {
          const dest = options.backupsDir
            ? owned.guard(options.backupsDir, 'calm-typescript-install-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8))
            : path.join(path.dirname(extensionsDir), '.calm-typescript-backup-' + crypto.randomUUID());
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
        return { success: true, method: 'isolated-unpacked', backup: finalBackup, archived: archiveUnregisteredOldVersions() };
      } catch (error) {
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
        if (previous && fs.existsSync(previous)) fs.renameSync(previous, target);
        if (indexBytes !== null) atomicWriteFile(indexPath, indexBytes);
        else if (fs.existsSync(indexPath)) fs.unlinkSync(indexPath);
        throw error;
      }
    } finally {
      const relative = path.relative(extensionsDir, stage);
      if (!relative.startsWith('..') && !path.isAbsolute(relative) && relative.startsWith('.calm-typescript-stage-')) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  if (installedMatch(true, true)) {
    log('  Calm TypeScript ' + manifest.version + ' registered and bundle verified.');
    return { success: true, unchanged: true, archived: archiveUnregisteredOldVersions() };
  }
  const backupRoot = resolveBackupsRoot(extensionsDir, options.backupsDir);
  const backup = path.join(backupRoot, 'calm-typescript-install-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8));
  const indexPath = path.join(extensionsDir, 'extensions.json');
  if (fs.existsSync(indexPath)) {
    const entries = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const old = entries.filter(entry => entry.identifier?.id?.toLowerCase() === manifest.id);
    if (old.length) {
      fs.mkdirSync(backup, { recursive: true });
      fs.copyFileSync(indexPath, path.join(backup, 'extensions-index.json'));
      for (const entry of old) {
        const location = entry.relativeLocation;
        if (typeof location !== 'string' || !location.startsWith(manifest.id + '-') || /[/\\]/.test(location)) throw new Error('Unsafe Calm TypeScript extension location');
        const directory = path.join(extensionsDir, location);
        if (fs.existsSync(directory)) {
          if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Linked Calm TypeScript directory unsupported');
          fs.cpSync(directory, path.join(backup, location), { recursive: true, force: false });
        }
      }
      log('  Previous Calm TypeScript package backed up: ' + backup);
    }
  }
  verifiedInstall.installVerifiedExtension(cliPath, artifact, () => installedMatch(true, false), { log, wait: options.wait });
  options.inventoryCache?.invalidate();
  options.dirCache?.invalidate();
  return { success: true, method: 'vsix', archived: archiveUnregisteredOldVersions() };
}

function installCustomGithubPanel(cliPath, extensionsDir, panelSourceDir, options = {}) {
  const { dryRun = false, log = console.log } = options;
  const manifestPath = path.join(panelSourceDir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`git-branch-panel package.json not found in ${panelSourceDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const pin = JSON.parse(fs.readFileSync(owned.guard(panelSourceDir, 'manifest.json'), 'utf8'));
  // The panel's package.json "files" list names every shipped file.
  if (!Array.isArray(manifest.files) || !manifest.files.includes('extension.js')) throw new Error('Invalid Git Branch Panel package manifest');
  const expectedFiles = ['package.json', ...manifest.files];
  if (pin.id !== manifest.publisher + '.' + manifest.name || pin.version !== manifest.version ||
    !pin.files || Object.keys(pin.files).sort().join('\n') !== [...expectedFiles].sort().join('\n')) throw new Error('Invalid Git Branch Panel package manifest');
  const hashFile = options.hashSource || sha256;
  const archive = owned.guard(panelSourceDir, 'git-branch-panel-' + manifest.version + '.vsix');
  const sourceKey = `${path.resolve(panelSourceDir)}@${manifest.version}:${pin.vsixSha256}`;
  if (!options.cache?.verifiedSources?.has(sourceKey)) {
    for (const name of expectedFiles) {
      const file = owned.guard(panelSourceDir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || !stat.size) throw new Error('Git Branch Panel asset missing: ' + name);
      if (hashFile(file) !== pin.files[name]) throw new Error('Git Branch Panel source checksum mismatch: ' + name);
    }
    if (!fs.existsSync(archive) || hashFile(archive) !== pin.vsixSha256) throw new Error('Git Branch Panel VSIX checksum mismatch');
    options.cache?.verifiedSources?.add(sourceKey);
  }
  const fullName = `${manifest.publisher}.${manifest.name}-${manifest.version}`;
  const targetDir = path.join(extensionsDir, fullName);

  if (dryRun) {
    log(`  [DRY-RUN] Would package and install custom extension ${fullName} to ${targetDir}`);
    return { success: true, dryRun: true };
  }

  log(`  Installing custom extension: ${fullName}...`);

  const psScript = path.join(panelSourceDir, 'install-github-panel.ps1');
  const platform = options.platform || process.platform;
  const listInstalled = options.listInstalled || getInstalledExtensions;
  const panelId = `${manifest.publisher}.${manifest.name}`.toLowerCase();
  const isRegistered = (useCache = false) => {
    const list = useCache && options.inventoryCache
      ? options.inventoryCache.get()
      : listInstalled(cliPath, { extensionsDir });
    return list.some(item => item.id === panelId && item.version === manifest.version);
  };
  const verifyPanelFolder = folder => {
    const pkgFile = path.join(folder, 'package.json');
    if (!fs.existsSync(pkgFile)) return false;
    try {
      const installedPkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      delete installedPkg.__metadata;
      if (JSON.stringify(installedPkg) !== JSON.stringify(manifest)) return false;
      return manifest.files.every(name => {
        const candidate = path.join(folder, name);
        const stat = fs.statSync(candidate, { throwIfNoEntry: false });
        return Boolean(stat && stat.isFile() && sha256(candidate) === pin.files[name]);
      });
    } catch {
      return false;
    }
  };
  const findVerifiedPanelFolder = () => {
    if (verifyPanelFolder(targetDir)) return targetDir;
    try {
      const idxPath = path.join(extensionsDir, 'extensions.json');
      if (fs.existsSync(idxPath)) {
        const entries = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
        for (const entry of Array.isArray(entries) ? entries : []) {
          const location = entry?.relativeLocation;
          if (entry?.identifier?.id?.toLowerCase() !== panelId || entry.version !== manifest.version
            || typeof location !== 'string' || !location.toLowerCase().startsWith(panelId + '-') || /[/\\]/.test(location)) continue;
          const folder = path.join(extensionsDir, location);
          if (verifyPanelFolder(folder)) return folder;
        }
      }
    } catch { /* fall through */ }
    return null;
  };
  const archivePanelStale = () => archiveStaleExtensionDirs(extensionsDir, `${manifest.publisher}.${manifest.name}`,
    log, manifest.version, undefined, undefined, { backupsDir: options.backupsDir, cache: options.dirCache });

  let lastError = null;
  if (!options.isolated && platform === 'win32') {
    // Fast checksum-verified reuse: skip redundant VSIX/PowerShell install when the exact version and every asset match.
    if (findVerifiedPanelFolder() && isRegistered(true)) {
      log(`  Custom extension ${fullName} already registered and all checksums match; reusing without reinstall.`);
      const archived = archivePanelStale();
      return { success: true, unchanged: true, method: 'verified-existing', archived };
    }
    // Direct verified VSIX installation when no custom PowerShell runner is injected (skips cold powershell.exe + re-zip).
    if (!options.run && !options.usePowerShell && cliPath && fs.existsSync(cliPath)) {
      try {
        verifiedInstall.installVerifiedExtension(cliPath, archive,
          () => isRegistered(false) && Boolean(findVerifiedPanelFolder()),
          { log, wait: options.wait, platform, exec: options.exec });
        options.inventoryCache?.invalidate();
        options.dirCache?.invalidate();
        log(`  Custom extension ${fullName} installed and verified via VSIX.`);
        const archived = archivePanelStale();
        return { success: true, method: 'vsix', archived };
      } catch (error) {
        lastError = error.message;
        log('  Direct Git Branch Panel VSIX install failed (' + lastError + '); trying PowerShell installer fallback...');
      }
    }
    if (fs.existsSync(psScript)) {
      let staged;
      try {
        const run = options.run || spawnSync;
        let executionScript = psScript;
        if (psScript.length >= 200) {
          const stagingFiles = ['install-github-panel.ps1', 'manifest.json', ...expectedFiles];
          staged = scriptStaging.stageScriptFiles(panelSourceDir, stagingFiles, 'workstation-panel-');
          executionScript = path.join(staged.root, 'install-github-panel.ps1');
        }
        verifiedInstall.runVerifiedInstall(() => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', executionScript,
          '-CliPath', cliPath, '-ExtensionsDir', extensionsDir], {
          stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
          windowsHide: true,
          timeout: 180000,
          env: { ...process.env, PSModulePath: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') },
        }), () => isRegistered(false),
        { log, wait: options.wait });
        options.inventoryCache?.invalidate();
        options.dirCache?.invalidate();
        log(`  Custom extension ${fullName} installed and verified via VSIX.`);
        const archived = archivePanelStale();
        return { success: true, method: 'vsix', archived };
      } catch (error) {
        lastError = error.message;
        log('  Git Branch Panel installation failed: ' + lastError);
      } finally {
        staged?.dispose();
      }
    }
  }

  if (!options.isolated) return { success: false, method: 'unregistered', ...(lastError ? { error: lastError } : {}) };

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  for (const name of expectedFiles) {
    fs.mkdirSync(path.dirname(path.join(targetDir, name)), { recursive: true });
    fs.copyFileSync(path.join(panelSourceDir, name), path.join(targetDir, name));
  }

  log(`  Custom extension copied directly to ${targetDir}`);
  return { success: true, method: 'isolated-copy' };
}

// Helper file names may include subdirectories; every backup destination
// needs its own subdirectory or the copy fails with ENOENT and aborts the
// whole upgrade.
function backupRegisteredHelper(extensionsDir, index, id, files, backup) {
  fs.mkdirSync(backup, { recursive: true });
  const entriesFile = path.join(extensionsDir, 'extensions.json');
  if (fs.existsSync(entriesFile)) fs.copyFileSync(entriesFile, path.join(backup, 'extensions-index.json'));
  for (const entry of index.filter(item => item.identifier?.id?.toLowerCase() === id)) {
    if (typeof entry.relativeLocation !== 'string' || !entry.relativeLocation.startsWith(id + '-') || /[/\\]/.test(entry.relativeLocation)) throw new Error('Unsafe registered helper location');
    const old = path.join(extensionsDir, entry.relativeLocation);
    if (fs.existsSync(old)) {
      if (fs.lstatSync(old).isSymbolicLink()) throw new Error('Linked helper directory unsupported');
      for (const name of files) {
        const oldFile = path.join(old, name);
        if (fs.existsSync(oldFile)) {
          if (fs.lstatSync(oldFile).isSymbolicLink()) throw new Error('Linked helper file unsupported');
          const destination = path.join(backup, entry.relativeLocation + '-' + name);
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          fs.copyFileSync(oldFile, destination);
        }
      }
    }
  }
  return backup;
}

function installStabilityHelper(cliPath, extensionsDir, sourceDir, options = {}) {
  const { dryRun = false, log = console.log, isolated = false } = options;
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
  const id = manifest.publisher + '.' + manifest.name;
  if (id !== 'workstation.stability-helper' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('Unexpected stability helper identity');
  // Match the packager to the supplied source tree, which can be a different checkout.
  const preflight = options.preflightStabilityVsix;
  const packager = preflight ? null : require(path.resolve(sourceDir, '../../scripts/package-stability.cjs'));
  const payload = preflight?.payload || packager.payload(path.resolve(sourceDir, '../..'));
  const files = [...payload.keys()];
  const target = path.join(extensionsDir, id + '-' + manifest.version);
  owned.guard(extensionsDir, id + '-' + manifest.version + '/package.json');
  if (dryRun) { log('  [DRY-RUN] Would register stability helper ' + id + '@' + manifest.version); return { success: true, dryRun: true }; }
  if (isolated) {
    fs.mkdirSync(target, { recursive: true });
    for (const [name, bytes] of payload) {
      const destination = path.join(target, name);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, bytes);
    }
    return { success: true, method: 'isolated-copy' };
  }
  if (!cliPath || !fs.existsSync(cliPath)) return { success: false, reason: 'IDE CLI unavailable' };
  const artifact = path.join(sourceDir, 'workstation-stability-' + manifest.version + '.vsix');
  if (!fs.existsSync(artifact)) throw new Error('Bundled stability VSIX missing');
  if (!preflight?.verified) {
    const expectedPackage = preflight?.vsix || packager.buildVsix(path.resolve(sourceDir, '../..'));
    if (!fs.readFileSync(artifact).equals(expectedPackage.bytes)) throw new Error('Bundled helper package does not match its source');
  }
  const listInstalled = options.listInstalled || getInstalledExtensions;
  function sameInstalled(useCache = false) {
    const list = useCache && options.inventoryCache
      ? options.inventoryCache.get()
      : listInstalled(cliPath, { extensionsDir });
    const registered = list.some(item => item.id === id && item.version === manifest.version);
    if (!registered || !fs.existsSync(path.join(target, 'package.json'))) return false;
    const actual = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
    delete actual.__metadata;
    if (JSON.stringify(actual) !== JSON.stringify(manifest)) return false;
    return files.slice(1).every(name => fs.existsSync(path.join(target, name)) && fs.readFileSync(path.join(target, name)).equals(payload.get(name)));
  }
  if (!sameInstalled(true)) {
    const entriesFile = path.join(extensionsDir, 'extensions.json');
    const index = fs.existsSync(entriesFile) ? JSON.parse(fs.readFileSync(entriesFile, 'utf8')) : [];
    const backupRoot = resolveBackupsRoot(extensionsDir, options.backupsDir);
    const backup = path.join(backupRoot, 'stability-helper-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8));
    backupRegisteredHelper(extensionsDir, index, id, files, backup);
    log('  Private helper backup: ' + backup);
    verifiedInstall.installVerifiedExtension(cliPath, artifact, () => sameInstalled(false), { log, timeout: 120000, wait: options.wait });
    options.inventoryCache?.invalidate();
    options.dirCache?.invalidate();
  }
  log('  Stability helper ' + manifest.version + ' registered and verified.');
  const archived = archiveStaleExtensionDirs(extensionsDir, id, log, manifest.version,
    undefined, undefined, { backupsDir: options.backupsDir, cache: options.dirCache });
  return { success: true, method: 'vsix', archived };
}

const RETIRED_EXTENSIONS = Object.freeze({
  'mancho.ts-mancho': 'workstation.calm-typescript',
  'mansur.mansur-github-panel': 'workstation.git-branch-panel',
  'ritwickdey.liveserver': null,
  'ms-mssql.mssql': null,
  'streetsidesoftware.code-spell-checker': null,
  'streetsidesoftware.code-spell-checker-russian': null,
  // true: removed from the catalog at the user's request, archived without a replacement.
  'chakrounanas.turbo-console-log': true,
  // The IDE's own editor.linkedEditing renames paired HTML and JSX/TSX tags.
  'formulahendry.auto-rename-tag': true,
  // VS Code ships its own built-in dotenv grammar for .env files.
  'mikestead.dotenv': true,
  // Retired to eliminate intrusive gray Tailwind closing-tag annotations (e.g. /.flex.items-center...)
  // after JSX/TSX closing tags; Highlight Matching Tag and built-in editor.linkedEditing stay active.
  'anteprimorac.html-end-tag-labels': true,
  // Setup 3.19: Jelly Cursor patched the IDE's workbench.html (the "installation is corrupt"
  // warning after its "Restart Now"); the IDE's smooth caret stays. Oxc removed at the
  // user's request (ESLint stays). The IDE's TypeScript completes relative paths, @/ aliases
  // and package names, which Path/npm IntelliSense duplicated and Path IntelliSense needed a
  // code patch for; Import Cost bundled every import in the background and needed one too.
  'iranon.jelly-cursor': true,
  'oxc.oxc-vscode': true,
  'christian-kohler.path-intellisense': true,
  'christian-kohler.npm-intellisense': true,
  'wix.vscode-import-cost': true,
});
function retireLegacyExtensions(env, options = {}) {
  const { dryRun = false, isolated = false, log = console.log, run = spawnSync, exec = execSync, listInstalled = getInstalledExtensions } = options;
  const root = owned.guard(path.dirname(env.extensionsDir), path.basename(env.extensionsDir));
  const indexFile = owned.guard(root, 'extensions.json');
  const bytes = fs.existsSync(indexFile) ? fs.readFileSync(indexFile) : Buffer.from('[]');
  const obsoleteFile = owned.guard(root, '.obsolete');
  const obsoleteBytes = fs.existsSync(obsoleteFile) ? fs.readFileSync(obsoleteFile) : null;
  const index = JSON.parse(bytes);
  if (!Array.isArray(index)) throw new Error('Invalid extension inventory during legacy retirement');
  const retiredKeys = Object.keys(RETIRED_EXTENSIONS);
  const directories = [];
  if (fs.existsSync(root)) for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    // One folder name can start with two ids (code-spell-checker and code-spell-checker-russian):
    // the manifest decides, or without one the version that follows the id.
    const candidates = entry.isDirectory() ? retiredKeys.filter(name => entry.name.toLowerCase().startsWith(name + '-')) : [];
    if (!candidates.length) continue;
    const directory = owned.guard(root, entry.name), manifestFile = owned.guard(directory, 'package.json');
    let id;
    if (fs.existsSync(manifestFile)) {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      id = candidates.find(name => `${manifest.publisher}.${manifest.name}`.toLowerCase() === name);
    } else id = candidates.find(name => /^\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(entry.name.slice(name.length + 1)));
    if (id) directories.push({ id, name: entry.name, source: directory });
  }
  const cachedList = options.inventoryCache?.has() ? options.inventoryCache.peek() : null;
  const localDiscovered = retiredKeys.filter(id => directories.some(item => item.id === id)
    || index.some(item => item?.identifier?.id?.toLowerCase() === id)
    || (Array.isArray(cachedList) && cachedList.some(item => item.id === id)));
  // Skip spawning VS Code CLI when neither extensionsDir, extensions.json, nor cached inventory has any retired ID.
  if (!localDiscovered.length && !options.listInstalled) {
    return { retired: [], preserved: [], backup: null };
  }
  const installed = !isolated && !dryRun
    ? (options.inventoryCache ? options.inventoryCache.get({ strict: true }) : listInstalled(env.cliPath, { strict: true, extensionsDir: env.extensionsDir }))
    : [];
  const discovered = retiredKeys.filter(id => directories.some(item => item.id === id)
    || index.some(item => item?.identifier?.id?.toLowerCase() === id) || installed.some(item => item.id === id));
  const preserved = discovered.filter(id => !RETIRED_EXTENSIONS[id]);
  if (preserved.length) log('  Preserving external extensions without verified Workstation ownership: ' + preserved.join(', '));
  const ids = discovered.filter(id => RETIRED_EXTENSIONS[id]);
  const retiringDirectories = directories.filter(item => ids.includes(item.id));
  if (!ids.length) return { retired: [], preserved, backup: null };
  for (const id of ids) {
    const replacement = RETIRED_EXTENSIONS[id];
    if (typeof replacement !== 'string') continue;
    const registered = isolated ? index.some(item => item?.identifier?.id?.toLowerCase() === replacement)
      || fs.readdirSync(root).some(name => name.startsWith(replacement + '-')) : installed.some(item => item.id === replacement);
    if (!registered && !dryRun) throw new Error('Replacement must be registered before retiring ' + id);
  }
  if (dryRun) { log('  [DRY-RUN] Would archive retired extensions: ' + ids.join(', ')); return { retired: [], wouldRetire: ids, dryRun: true }; }
  const backup = owned.guard(env.backupsDir, 'retired-extensions-' + crypto.randomUUID());
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(backup, 'extensions.json'), bytes);
  if (obsoleteBytes !== null) fs.writeFileSync(owned.guard(backup, '.obsolete'), obsoleteBytes);
  const packages = owned.guard(backup, 'packages');
  fs.mkdirSync(packages);
  const snapshots = [];
  for (const item of retiringDirectories) {
    const copy = owned.guard(packages, item.name);
    const before = extensionReset.inventory(item.source);
    fs.cpSync(item.source, copy, { recursive: true });
    const copied = extensionReset.inventory(copy);
    if (JSON.stringify(before) !== JSON.stringify(copied)) throw new Error('Retired extension backup verification failed: ' + item.id);
    snapshots.push({ name: item.name, inventory: before });
  }
  fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify({ format: 1, ids, snapshots,
    obsolete: { existed: obsoleteBytes !== null, sha256: obsoleteBytes === null ? null : crypto.createHash('sha256').update(obsoleteBytes).digest('hex') } }, null, 2));
  if (fs.existsSync(indexFile) && !fs.readFileSync(indexFile).equals(bytes)) throw new Error('Extension inventory changed during retirement; retry setup');
  const currentObsolete = fs.existsSync(obsoleteFile) ? fs.readFileSync(obsoleteFile) : null;
  if (obsoleteBytes === null ? currentObsolete !== null : currentObsolete === null || !currentObsolete.equals(obsoleteBytes)) {
    throw new Error('Extension removal markers changed during retirement; retry setup');
  }
  try {
    if (!isolated) for (const id of ids.filter(id => installed.some(item => item.id === id))) {
      if (process.platform === 'win32' && /\.cmd$/i.test(env.cliPath)
        && /["%\r\n]/.test(env.cliPath)) throw new Error('Unsupported CLI path characters');
      const result = runExtensionCommand(env.cliPath, ['--uninstall-extension', id],
        { run, exec, platform: process.platform }, { timeout: 120000 });
      if (result.error || result.status !== 0) throw new Error('Could not uninstall retired extension ' + id);
    }
    const remaining = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : [];
    if (!Array.isArray(remaining)) throw new Error('Extension inventory became invalid during retirement');
    const temporary = owned.guard(root, '.retirement-' + crypto.randomUUID() + '.tmp');
    try {
      const retained = remaining.filter(item => !ids.includes(item?.identifier?.id?.toLowerCase()));
      fs.writeFileSync(temporary, JSON.stringify(retained, null, 2));
      fs.renameSync(temporary, indexFile);
    }
    finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    const removed = owned.guard(backup, 'removed-tree');
    fs.mkdirSync(removed);
    for (const item of retiringDirectories) if (fs.existsSync(item.source)) fs.renameSync(item.source, owned.guard(removed, item.name));
    options.inventoryCache?.invalidate();
    options.dirCache?.invalidate();
    if (!isolated && listInstalled(env.cliPath, { strict: true, extensionsDir: env.extensionsDir }).some(item => ids.includes(item.id))) throw new Error('Retired extension remains registered');
    log('  Retired old extensions: ' + ids.join(', ') + '; backup: ' + backup);
    return { retired: ids, preserved, backup };
  } catch (error) {
    const targetObsolete = owned.guard(root, '.obsolete');
    if (obsoleteBytes !== null) fs.writeFileSync(targetObsolete, obsoleteBytes);
    else if (fs.existsSync(targetObsolete)) fs.unlinkSync(targetObsolete);
    for (const item of retiringDirectories) {
      const saved = owned.guard(packages, item.name);
      fs.cpSync(saved, item.source, { recursive: true });
    }
    fs.writeFileSync(indexFile, bytes);
    throw new Error(error.message + '; previous retired-extension packages/index restored from ' + backup);
  }
}

module.exports = {
  getInstalledExtensions,
  installGalleryExtensions,
  installExtension,
  installBundledCalmTypeScript,
  installCustomGithubPanel,
  installStabilityHelper,
  backupRegisteredHelper,
  archiveStaleExtensionDirs,
  RETIRED_EXTENSIONS,
  retireLegacyExtensions,
  previewExtensionVersions,
  galleryTarget,
  inspectReusableGalleryExtension,
  selectCleanExtensionPackages,
  createInventoryCache,
  createExtensionsDirCache,
};
