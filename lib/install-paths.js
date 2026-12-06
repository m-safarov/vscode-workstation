'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CLI_NAMES = ['code.cmd'];
const EXE_NAMES = ['Code.exe'];

function productDirectory(root, io = {}) {
  const paths = (io.platform || process.platform) === 'win32' ? path.win32 : path;
  const read = io.readFileSync || fs.readFileSync;
  const list = io.readdirSync || fs.readdirSync;
  function installedProduct(candidate) {
    try {
      const directory = paths.join(candidate, 'resources', 'app');
      const product = JSON.parse(read(paths.join(directory, 'product.json'), 'utf8'));
      if (product?.applicationName === 'code' && product?.dataFolderName === '.vscode' && product?.quality === 'stable') return directory;
    } catch { /* try the other installation layout */ }
    return null;
  }
  if (paths === path.win32) {
    try {
      const launcher = read(paths.join(root, 'bin', 'code.cmd'), 'utf8');
      const versionedRoot = launcher.match(/[\\/]([a-f0-9]{10,40})[\\/]resources[\\/]app[\\/]out[\\/]cli\.js/i)?.[1];
      if (versionedRoot) return installedProduct(paths.join(root, versionedRoot));
    } catch { /* the GUI executable can exist without a CLI launcher */ }
  }
  const flat = installedProduct(root);
  if (flat) return flat;
  try {
    for (const name of list(root)) {
      if (!/^[a-f0-9]{10,40}$/i.test(name)) continue;
      const found = installedProduct(paths.join(root, name));
      if (found) return found;
    }
  } catch { /* no versioned installation folder */ }
  return null;
}

function ideRootFromCli(cliPath, paths = path) {
  if (!cliPath) return null;
  const directory = paths.dirname(cliPath);
  return paths.basename(directory).toLowerCase() === 'bin' && /\.cmd$/i.test(cliPath)
    ? paths.dirname(directory) : directory;
}

function findVsCode(options, io = {}) {
  const platform = io.platform || process.platform;
  const paths = platform === 'win32' ? path.win32 : path;
  const env = io.env || process.env;
  const exists = io.existsSync || fs.existsSync;
  const run = io.execFileSync || execFileSync;
  function probe(command, args) {
    const timeouts = command === 'powershell.exe' ? [5000, 30000] : [5000];
    for (let attempt = 0; attempt < timeouts.length; attempt++) {
      try { return run(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: timeouts[attempt] }).trim(); }
      catch (error) {
        if (error.code !== 'ETIMEDOUT' || attempt === timeouts.length - 1) return '';
      }
    }
    return '';
  }
  function fromFile(file, verifyRoot = true) {
    if (!file || !exists(file)) return null;
    const ideRoot = ideRootFromCli(file, paths);
    const appRoot = productDirectory(ideRoot, io);
    if (verifyRoot && !appRoot) return null;
    return { cliPath: file, ideRoot, appRoot };
  }
  function fromRoot(root) {
    if (!root) return null;
    for (const file of [...CLI_NAMES.map(name => paths.join(root, 'bin', name)), ...EXE_NAMES.map(name => paths.join(root, name))]) {
      const found = fromFile(file);
      if (found) return found;
    }
    return null;
  }
  function fromRegistration(value) {
    if (typeof value !== 'string') return null;
    const location = value.trim().replace(/,\s*-?\d+$/, '').replace(/^"(.*)"$/, '$1');
    if (!paths.isAbsolute(location)) return null;
    if (!/\.exe$/i.test(location)) return fromRoot(location);
    return /^code\.exe$/i.test(paths.basename(location)) ? fromRoot(paths.dirname(location)) : null;
  }
  function powershellLocations(script) {
    try {
      const result = JSON.parse(probe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ' + script]));
      return (Array.isArray(result) ? result : [result]).filter(value => typeof value === 'string');
    } catch { return []; }
  }

  if (options.cliPath) {
    const found = fromFile(options.cliPath, false);
    if (!found) throw new Error('Configured VS Code CLI does not exist: ' + options.cliPath);
    return found;
  }
  const explicitRoot = options.ideRoot || (!options.isolated && env.VSCODE_INSTALL_DIR);
  if (explicitRoot) {
    if (!paths.isAbsolute(explicitRoot) || (platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(explicitRoot))) {
      throw new Error('VSCODE_INSTALL_DIR must be the absolute installation folder: ' + explicitRoot);
    }
    const found = fromRoot(explicitRoot);
    if (!found) throw new Error('VS Code Stable executable not found in VSCODE_INSTALL_DIR: ' + explicitRoot);
    return found;
  }
  if (platform === 'win32' && !options.isolated) {
    // One probe preserves the priority of the running installation and Windows' own registrations,
    // checking O(1) running process and App Paths keys before scanning all Uninstall subkeys.
    const locations = powershellLocations([
      "$locations=@(); if($env:VSCODE_PID -match '^\\d{1,9}$'){ $active=Get-Process -Id ([int]$env:VSCODE_PID) -ErrorAction SilentlyContinue; if($active.ProcessName -eq 'Code'){ $locations += $active.Path } }",
      "$session=(Get-Process -Id $PID).SessionId; $locations += @(Get-Process -Name Code -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } | Select-Object -ExpandProperty Path -Unique)",
      "foreach($hive in @('HKCU:','HKLM:')){ $key=Get-Item -LiteralPath ($hive+'\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe') -ErrorAction SilentlyContinue; if($key){ $v=$key.GetValue(''); if($v -and (Test-Path -LiteralPath $v -PathType Leaf)){ $locations += $v } } }",
      "if(-not $locations.Count){ $keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); $locations += @(Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^(?:Microsoft )?Visual Studio Code(?:\\s*\\(User\\))?$' } | ForEach-Object { $_.InstallLocation; $_.DisplayIcon }) }",
      'ConvertTo-Json -Compress -InputObject @($locations)',
    ].join('; '));
    for (const location of locations) {
      const found = fromRegistration(location);
      if (found) return found;
    }
  }
  const parents = [options.localAppData && paths.join(options.localAppData, 'Programs'), options.programFiles];
  if (!options.isolated) parents.push(env['ProgramFiles(x86)'], env.ProgramW6432);
  for (const parent of new Set(parents.filter(Boolean))) {
    const found = fromRoot(paths.join(parent, 'Microsoft VS Code'));
    if (found) return found;
  }
  if (platform === 'win32' && !options.isolated) {
    for (const file of probe('where.exe', [...CLI_NAMES, ...EXE_NAMES]).split(/\r?\n/)) {
      const found = fromFile(file.trim());
      if (found) return found;
    }
  }
  return { cliPath: null, ideRoot: null };
}

function isVsCodeRunning() {
  if (process.platform !== 'win32') return false;
  const output = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq Code.exe', '/NH', '/FO', 'CSV'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  return /^"Code\.exe",/im.test(output);
}

function installationArchitecture(root) {
  const descriptor = fs.openSync(path.join(root, 'Code.exe'), 'r');
  try {
    const header = Buffer.alloc(64);
    if (fs.readSync(descriptor, header, 0, header.length, 0) !== header.length || header.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = Buffer.alloc(6);
    const offset = header.readUInt32LE(60);
    if (offset < header.length || fs.readSync(descriptor, pe, 0, pe.length, offset) !== pe.length || pe.readUInt32LE(0) !== 0x4550) return null;
    return ({ 0x8664: 'x64', 0xaa64: 'arm64' })[pe.readUInt16LE(4)] || null;
  } finally { fs.closeSync(descriptor); }
}

module.exports = { findVsCode, ideRootFromCli, productDirectory, isVsCodeRunning, installationArchitecture };
