'use strict';

// Explorer → npm scripts: the scripts of each package.json in the open
// folders. A click runs `npm run <name>` in a terminal of its own with the
// user's default profile (Git Bash), exactly as if it was typed there; the
// output stays in that terminal. A dev server's local address is read from
// the terminal and offered for the browser.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { quoteArg, sameDirectory, stripAnsi, waitForShellIntegration, collectOutput } = require('./shell');
const { tr } = require('./text');

const VIEW_ID = 'workstationNpmScripts';
const COMMON_SCRIPTS = ['dev', 'start', 'build', 'preview', 'lint', 'test'];
const RELOAD_DELAY_MS = 300;
const STOP_WAIT_MS = 3000;
const NPM_SHELL_INTEGRATION_WAIT_MS = 700;
const FRESH_TERMINAL_SETTLE_MS = 300;
const STREAM_END_GRACE_MS = 250;
const PORT_PROBE_INTERVAL_MS = 400;
const PORT_PROBE_TIMEOUT_MS = 15000;
const PORT_CONNECT_TIMEOUT_MS = 150;
const URL_SEARCH_LIMIT = 4096;
const CTRL_C = '\x03';

// Common scripts first, in the usual order, then the rest alphabetically.
function sortScripts(names) {
  const rank = name => {
    const index = COMMON_SCRIPTS.indexOf(name);
    return index < 0 ? COMMON_SCRIPTS.length : index;
  };
  return [...names].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
}

async function readPackage(dir, includeWorkspaces = false) {
  try {
    const manifest = JSON.parse((await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8')).replace(/^﻿/, ''));
    const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
    const names = Object.keys(scripts).filter(name => typeof scripts[name] === 'string');
    const declared = manifest?.workspaces?.packages ?? manifest?.workspaces;
    const workspaces = includeWorkspaces && Array.isArray(declared) ? declared.filter(item => typeof item === 'string' && item.trim()) : [];
    if (!names.length && !workspaces.length) return null;
    return { dir, name: typeof manifest.name === 'string' ? manifest.name : '', workspaces, scripts: sortScripts(names).map(name => ({ name, command: scripts[name] })) };
  } catch {
    return null;
  }
}

// Each workspace folder's own package.json; a folder without scripts there
// shows its first-level subfolders that have them (frontend/, backend/).
async function findPackages(folders, findMembers) {
  const found = await Promise.all(folders.map(async folder => {
    const root = await readPackage(folder.dir, true);
    if (root?.scripts.length) return [{ ...root, label: folder.name, nested: false }];
    const entries = await fs.promises.readdir(folder.dir, { withFileTypes: true }).catch(() => []);
    const subfolders = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map(entry => entry.name).sort((left, right) => left.localeCompare(right));
    const packages = await Promise.all(subfolders.map(name => readPackage(path.join(folder.dir, name))
      .then(pkg => pkg && { ...pkg, label: name, nested: true })));
    const direct = packages.filter(Boolean);
    if (!root?.workspaces.length || !findMembers) return direct;
    const seen = new Set(direct.map(pkg => pkg.dir));
    const members = await findMembers(root);
    return [...direct, ...members.filter(pkg => !seen.has(pkg.dir))];
  }));
  return found.flat();
}

// http(s) on localhost, 127.0.0.1, 0.0.0.0, [::1] or a LAN address with a port.
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|(?:\d{1,3}\.){3}\d{1,3}):\d{2,5}(?:\/[^\s'"<>`]*)?/gi;
const LOOPBACK = /^https?:\/\/(?:localhost|127\.|0\.0\.0\.0|\[)/i;
const BARE_LOCAL_HOST = /(?:^|[\s(>'"`])((?:localhost|127\.0\.0\.1):(\d{2,5})(\/[^\s'"<>`]*)?)/i;
const PORT_ANNOUNCE = /(?:listening|running|started|ready|serving|available|bound)\s+(?:on|at)\s+(?:port\s+|:)(\d{2,5})\b/i;

function validPort(raw) {
  const port = Number(raw);
  return Number.isInteger(port) && port >= 80 && port <= 65535 ? port : null;
}

// The address a dev server printed (Vite, Next.js, Express, …); the local one
// wins over a network one. 0.0.0.0 and [::] are opened as localhost.
function findLocalUrl(text) {
  const clean = stripAnsi(text);
  const urls = clean.match(LOCAL_URL) || [];
  const url = urls.find(item => LOOPBACK.test(item)) || urls[0];
  if (url) return url.replace(/\/\/(?:0\.0\.0\.0|\[::\])/, '//localhost').replace(/[.,;:)\]]+$/, '');
  const bare = clean.match(BARE_LOCAL_HOST);
  if (bare && validPort(bare[2])) {
    return ('http://' + bare[1]).replace(/[.,;:)\]]+$/, '');
  }
  const announced = clean.match(PORT_ANNOUNCE);
  const port = announced && validPort(announced[1]);
  return port ? `http://localhost:${port}` : null;
}

const NON_SERVER_SCRIPT_NAME = /^(?:test|lint|build|typecheck|format|check|clean|prepare|postinstall|preinstall)(?:[:_-].*)?$/i;
const NON_SERVER_COMMAND = /\b(?:vite\s+build|next\s+build|astro\s+build|nuxt\s+build|tsc\b|eslint\b|oxlint\b|vitest\s+run|jest\b|node\s+--test)\b/i;
const SERVER_SCRIPT_NAME = /^(?:dev|start|preview|serve|storybook|web|server)(?:[:_-].*)?$/i;
const SERVER_COMMAND = /(?:\b(?:vite|next|nuxt|astro|remix|react-scripts|webpack(?:-dev-server)?|parcel|storybook|ng\s+serve|svelte-kit|http-server|serve|live-server|nodemon|tsx|ts-node|node)\b|--port\b|-p\s+\d|\bPORT=\d)/i;

function isServerScript(node) {
  const name = String(node?.name || '');
  const command = String(node?.command || '');
  if (NON_SERVER_SCRIPT_NAME.test(name) || NON_SERVER_COMMAND.test(command)) return false;
  return SERVER_SCRIPT_NAME.test(name) || SERVER_COMMAND.test(command);
}

// Infers likely local server ports from explicit CLI flags or common tool defaults.
function inferCandidatePorts(node) {
  const command = String(node?.command || '');
  const ports = [];
  const add = raw => {
    const port = validPort(raw);
    if (port && !ports.includes(port)) ports.push(port);
  };
  for (const match of command.matchAll(/(?:--port[=\s]+|-p\s+|\bPORT=)(\d{2,5})\b/gi)) add(match[1]);
  if (/\bvite\s+preview\b/i.test(command)) { add(4173); add(4174); }
  else if (/\bvite\b/i.test(command)) { add(5173); add(5174); }
  if (/\b(?:next|react-scripts|nuxt|remix)\b/i.test(command)) { add(3000); add(3001); }
  if (/\bastro\b/i.test(command)) add(4321);
  if (/\bng\s+serve\b/i.test(command)) add(4200);
  if (/\bstorybook\b/i.test(command)) add(6006);
  if (/\b(?:webpack|http-server|live-server|serve)\b/i.test(command)) { add(8080); add(3000); }
  if (!ports.length) {
    for (const fallback of [3000, 5173, 8080, 4000, 5000]) add(fallback);
  }
  return ports.slice(0, 6);
}

function isPortOpen(port, timeoutMs = PORT_CONNECT_TIMEOUT_MS) {
  return new Promise(resolve => {
    let settled = false;
    let pending = 2;
    const sockets = [];
    const finish = open => {
      if (settled) return;
      settled = true;
      for (const socket of sockets) socket.destroy();
      resolve(open);
    };
    const fail = () => {
      if (--pending === 0) finish(false);
    };
    for (const host of ['127.0.0.1', '::1']) {
      const socket = net.createConnection({ host, port });
      sockets.push(socket);
      socket.setTimeout(timeoutMs, () => { socket.destroy(); fail(); });
      socket.once('connect', () => finish(true));
      socket.once('error', () => { socket.destroy(); fail(); });
    }
  });
}

class NpmScripts {
  constructor(vscode, options = {}) {
    this.vscode = vscode;
    this.changes = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changes.event;
    this.packages = null;
    this.workspaceState = options.workspaceState;
    this.favorites = new Set(this.workspaceState?.get('npmScriptFavorites', []) || []);
    // Script key -> { terminal, running, execution, url, stopped, reader, probeTimer, probeStopped }.
    this.runs = new Map();
    this.closedTerminals = new WeakSet();
    this.reloadTimer = null;
    // Once a terminal starts without shell integration, subsequent scripts skip
    // waiting and type immediately until shell integration arrives on any terminal.
    this.integrationUnavailable = false;
    this.integrationWaitMs = options.integrationWaitMs ?? NPM_SHELL_INTEGRATION_WAIT_MS;
    this.freshTerminalSettleMs = options.freshTerminalSettleMs ?? (process.platform === 'win32' ? FRESH_TERMINAL_SETTLE_MS : 0);
    this.stopWaitMs = options.stopWaitMs ?? STOP_WAIT_MS;
    this.probeIntervalMs = options.probeIntervalMs ?? PORT_PROBE_INTERVAL_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PORT_PROBE_TIMEOUT_MS;
    this.checkPort = options.checkPort || isPortOpen;
  }

  register() {
    const { window, commands, workspace } = this.vscode;
    const watcher = workspace.createFileSystemWatcher('**/package.json');
    const onPackage = uri => {
      const fsPath = String(uri?.fsPath || '');
      if (/[\\/](?:node_modules|\.git|\.next|\.turbo|\.cache)[\\/]/i.test(fsPath)) return;
      this.reload();
    };
    const command = (name, callback) => commands.registerCommand(`${VIEW_ID}.${name}`, node => this.guard(callback, node));
    return [
      window.createTreeView(VIEW_ID, { treeDataProvider: this }),
      command('refresh', () => this.refreshNow()),
      command('run', node => this.run(node)),
      command('stop', node => this.stop(node)),
      command('restart', node => this.restart(node)),
      command('pin', node => this.setFavorite(node, true)),
      command('unpin', node => this.setFavorite(node, false)),
      command('openUrl', node => node?.key && this.openUrl(this.runs.get(node.key)?.url)),
      watcher, watcher.onDidCreate(onPackage), watcher.onDidChange(onPackage), watcher.onDidDelete(onPackage),
      workspace.onDidChangeWorkspaceFolders(() => { this.pruneWorkspaceRuns(); this.reload(); }),
      window.onDidCloseTerminal(terminal => this.closed(terminal)),
      window.onDidChangeTerminalShellIntegration?.(event => {
        if (event?.shellIntegration) this.integrationUnavailable = false;
      }),
      window.onDidStartTerminalShellExecution?.(event => this.started(event)),
      window.onDidEndTerminalShellExecution?.(event => this.ended(event)),
      this.changes,
      { dispose: () => this.dispose() },
    ].filter(Boolean);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    for (const run of this.runs.values()) {
      this.stopTracking(run);
      run.stopped?.();
    }
    this.runs.clear();
  }

  pruneWorkspaceRuns() {
    const normalize = value => {
      const resolved = path.resolve(String(value || ''));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const dirs = (this.vscode.workspace.workspaceFolders || []).map(folder => normalize(folder.uri.fsPath));
    for (const [key, run] of this.runs) {
      if (run.running) continue;
      const sepIndex = key.indexOf('\0');
      const pkgDir = normalize(sepIndex >= 0 ? key.slice(0, sepIndex) : key);
      const belongs = dirs.some(dir => {
        const rel = path.relative(dir, pkgDir);
        return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
      });
      if (!belongs) {
        this.stopTracking(run);
        this.runs.delete(key);
      }
    }
  }

  stopTracking(run) {
    if (!run) return;
    run.probeStopped = true;
    if (run.probeTimer) {
      clearTimeout(run.probeTimer);
      run.probeTimer = null;
    }
    if (run.endGraceTimer) {
      clearTimeout(run.endGraceTimer);
      run.endGraceTimer = null;
    }
    if (run.stopTimer) {
      clearTimeout(run.stopTimer);
      run.stopTimer = null;
    }
    if (run.reader) {
      run.readerStopped = true;
      run.reader.stop();
      run.reader = null;
    }
  }

  async guard(callback, node) {
    try {
      await callback(node);
    } catch (error) {
      this.vscode.window.showErrorMessage(tr('npm-скрипт: ', 'npm script: ') + (error?.message || error));
    }
  }

  refreshNow() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.packages = null;
    this.changes.fire();
  }

  reload() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.packages = null;
      this.changes.fire();
    }, RELOAD_DELAY_MS);
  }

  changed() {
    this.changes.fire();
  }

  loadPackages() {
    const folders = (this.vscode.workspace.workspaceFolders || []).map(folder => ({ name: folder.name, dir: folder.uri.fsPath }));
    this.packages ||= findPackages(folders, pkg => this.workspacePackages(pkg)).catch(error => {
      this.packages = null;
      throw error;
    });
    return this.packages;
  }

  async setFavorite(node, pinned) {
    if (node?.kind !== 'script') return;
    if (pinned) this.favorites.add(node.key);
    else this.favorites.delete(node.key);
    this.changed();
    await this.workspaceState?.update('npmScriptFavorites', [...this.favorites]);
  }

  async workspacePackages(pkg) {
    const positive = [], excluded = [];
    for (const entry of pkg.workspaces) {
      const negative = entry.startsWith('!');
      const pattern = entry.slice(negative ? 1 : 0).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!pattern || path.isAbsolute(pattern) || pattern.split('/').some(part => ['..', '.', 'node_modules', '.git'].includes(part))) continue;
      if (negative) excluded.push(pattern + '/package.json');
      else positive.push(pattern + '/package.json');
    }
    const { workspace, RelativePattern } = this.vscode;
    if (!positive.length) return [];
    const search = patterns => Promise.all(patterns.map(pattern =>
      workspace.findFiles(new RelativePattern(pkg.dir, pattern), '**/{node_modules,.git}/**')));
    const [matches, omissions] = await Promise.all([search(positive), search(excluded)]);
    const omitted = new Set(omissions.flat().map(uri => uri.fsPath));
    const dirs = [...new Set(matches.flat().filter(uri => !omitted.has(uri.fsPath)).map(uri => path.dirname(uri.fsPath)))].sort();
    const packages = await Promise.all(dirs.map(async dir => {
      const label = path.relative(pkg.dir, dir).split(path.sep).join('/');
      if (!label || path.isAbsolute(label) || label.split('/').some(part => ['..', 'node_modules', '.git'].includes(part))) return null;
      const item = await readPackage(dir);
      return item && { ...item, nested: true, label };
    }));
    return packages.filter(Boolean);
  }

  // One package: its scripts at the top. Several: a node per package.
  async getChildren(node) {
    if (node?.kind === 'script') return [];
    if (node?.kind === 'workspaces') {
      node.pkg.members ||= this.workspacePackages(node.pkg).catch(error => { node.pkg.members = null; throw error; });
      return (await node.pkg.members).map(pkg => ({ kind: 'package', pkg }));
    }
    const packages = await this.loadPackages();
    const pkg = node?.pkg || (packages.length === 1 ? packages[0] : null);
    if (!pkg) return packages.map(item => ({ kind: 'package', pkg: item }));
    const scripts = pkg.scripts.map(script => ({ kind: 'script', pkg, ...script, key: pkg.dir + '\0' + script.name }));
    scripts.sort((a, b) => Number(this.favorites.has(b.key)) - Number(this.favorites.has(a.key)));
    if (pkg.workspaces?.length) scripts.push({ kind: 'workspaces', pkg });
    return scripts;
  }

  getTreeItem(node) {
    const { TreeItem, TreeItemCollapsibleState, ThemeIcon } = this.vscode;
    if (node.kind === 'workspaces') {
      const item = new TreeItem(tr('Рабочие пакеты npm', 'npm Workspaces'), TreeItemCollapsibleState.Collapsed);
      item.iconPath = new ThemeIcon('folder-library');
      return item;
    }
    if (node.kind === 'package') {
      const item = new TreeItem(node.pkg.label, TreeItemCollapsibleState.Expanded);
      item.description = node.pkg.name && node.pkg.name !== node.pkg.label ? node.pkg.name : '';
      item.tooltip = node.pkg.dir;
      item.iconPath = new ThemeIcon('package');
      return item;
    }
    const run = this.runs.get(node.key);
    const item = new TreeItem(node.name, TreeItemCollapsibleState.None);
    item.description = run?.url ? '🔗 ' + run.url : node.command;
    item.tooltip = run?.url
      ? `npm run ${node.name} — ${run.url}\n${node.command}`
      : run?.running
        ? `npm run ${node.name} (${tr('выполняется', 'running')})\n${node.command}`
        : `npm run ${node.name}\n${node.command}`;
    const pinned = this.favorites.has(node.key);
    item.iconPath = new ThemeIcon(run?.running ? 'sync~spin' : pinned ? 'pinned' : 'play');
    item.contextValue = run?.url ? 'serving' : run?.running ? 'running' : 'script';
    if (pinned) item.contextValue += '.pinned';
    item.command = { command: `${VIEW_ID}.run`, title: tr('Запустить', 'Run'), arguments: [node] };
    return item;
  }

  terminalName(node) {
    return `npm: ${node.name}` + (node.pkg.nested ? ` (${node.pkg.label})` : '');
  }

  // Adopts a restored live `npm: <script>` terminal after IDE reload so we never spawn duplicates.
  findExistingTerminal(name, dir) {
    const existing = Array.isArray(this.vscode.window?.terminals) ? this.vscode.window.terminals : [];
    const tracked = new Set([...this.runs.values()].map(item => item.terminal));
    return existing.find(t => {
      if (!t || t.name !== name || t.exitStatus !== undefined || this.closedTerminals.has(t) || tracked.has(t)) return false;
      const cwd = t.shellIntegration?.cwd?.fsPath || (typeof t.creationOptions?.cwd === 'string' ? t.creationOptions.cwd : t.creationOptions?.cwd?.fsPath);
      return !cwd || sameDirectory(cwd, dir);
    }) || null;
  }

  // A running script only shows its terminal; otherwise the command runs in
  // the script's terminal, which is created once and then reused.
  async run(node) {
    if (this.disposed || !node?.key || !node?.pkg?.dir) return;
    const previous = this.runs.get(node.key);
    if (previous?.running) {
      previous.terminal.show();
      return;
    }
    this.stopTracking(previous);
    const { window } = this.vscode;
    const expectedName = this.terminalName(node);
    const adopted = !previous?.terminal ? this.findExistingTerminal(expectedName, node.pkg.dir) : null;
    const terminal = previous?.terminal || adopted || window.createTerminal({ name: expectedName, cwd: node.pkg.dir });
    const run = { terminal, running: true, execution: null, previousExecution: null, url: null, stopped: null, reader: null, readerStopped: false, endGraceTimer: null, stopTimer: null, probeTimer: null, probeStopped: false, line: null, retriedShellGlitch: false };
    this.runs.set(node.key, run);
    this.changed();
    try {
      await this.startRun(node, run, !previous, !!adopted);
    } catch (error) {
      if (this.runs.get(node.key) === run) {
        this.stopTracking(run);
        run.running = false;
        run.execution = null;
        run.url = null;
        run.stopped?.();
        this.changed();
      }
      throw error;
    }
  }

  async startRun(node, run, firstRun, adopted) {
    const { terminal } = run;
    terminal.show();
    let integration = terminal.shellIntegration || null;
    if (!integration && firstRun && !this.integrationUnavailable) {
      integration = await waitForShellIntegration(this.vscode.window, terminal, this.integrationWaitMs);
      if (!integration && this.runs.get(node.key) === run) this.integrationUnavailable = true;
      else if (integration && !adopted && this.freshTerminalSettleMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.freshTerminalSettleMs));
      }
    }
    if (this.runs.get(node.key) !== run || !run.running) return;
    if (integration) this.integrationUnavailable = false;
    const line = 'npm run ' + quoteArg(node.name);
    run.line = line;
    if (!integration) {
      // Without shell integration the command is typed right into the terminal;
      // for server scripts, baseline-aware loopback probing still finds the live URL.
      const candidates = isServerScript(node) ? inferCandidatePorts(node) : [];
      const probePorts = candidates.length ? await this.filterUnboundPorts(candidates) : [];
      if (this.runs.get(node.key) !== run || !run.running) return;
      terminal.sendText(line);
      if (probePorts.length) this.probeLocalServer(node.key, run, probePorts);
    } else {
      this.watch(run, integration.executeCommand(line));
    }
  }

  async filterUnboundPorts(candidates) {
    const results = await Promise.all(candidates.map(async port => ({ port, open: await this.checkPort(port) })));
    return results.filter(entry => !entry.open).map(entry => entry.port);
  }

  probeLocalServer(key, run, ports) {
    const deadline = Date.now() + this.probeTimeoutMs;
    const step = async () => {
      run.probeTimer = null;
      if (run.probeStopped || run.url || !run.running || this.runs.get(key) !== run) return;
      const checks = await Promise.all(ports.map(async port => ({ port, open: await this.checkPort(port) })));
      if (run.probeStopped || run.url || !run.running || this.runs.get(key) !== run) return;
      const hit = checks.find(entry => entry.open);
      if (hit) {
        this.reportUrl(run, `http://localhost:${hit.port}`);
        return;
      }
      if (Date.now() < deadline && !run.probeStopped && !run.url && run.running && this.runs.get(key) === run) {
        run.probeTimer = setTimeout(step, this.probeIntervalMs);
      }
    };
    run.probeTimer = setTimeout(step, this.probeIntervalMs);
  }

  reportUrl(run, url) {
    if (run.url) return;
    run.url = url;
    this.stopTracking(run);
    this.changed();
    void this.announce(url).catch(() => {});
  }

  watch(run, execution) {
    this.stopTracking(run);
    run.execution = execution;
    run.readerStopped = false;
    const reader = collectOutput(execution, URL_SEARCH_LIMIT, text => {
      if (run.url || run.execution !== execution) return false;
      const finished = text.slice(0, text.lastIndexOf('\n') + 1);
      // If Windows ConPTY ate the first byte of `npm` (`bash: pm: command not found`),
      // retry once in the now-settled terminal.
      if (!run.retriedShellGlitch && run.line && run.terminal?.shellIntegration
        && /bash:\s*(?:pm|m)\s*:\s*command not found\b/i.test(stripAnsi(finished))) {
        run.retriedShellGlitch = true;
        run.previousExecution = execution;
        this.watch(run, run.terminal.shellIntegration.executeCommand(run.line));
        return false;
      }
      // Only finished lines: a chunk may end in the middle of the address.
      const url = findLocalUrl(finished);
      if (!url) return;
      this.reportUrl(run, url);
      return false;
    });
    run.reader = reader;
    // If onDidEndTerminalShellExecution is dropped by Windows ConPTY/UCRT64 after
    // a short command (`npm test`, `npm run build`) exits, stream EOF still unlocks the row.
    void reader.done.then(() => {
      if (run.readerStopped || run.url || !run.running || run.execution !== execution) return;
      run.endGraceTimer = setTimeout(() => {
        run.endGraceTimer = null;
        if (run.readerStopped || run.url || !run.running || run.execution !== execution) return;
        this.stopTracking(run);
        Object.assign(run, { running: false, execution: null, url: null });
        run.stopped?.();
        this.changed();
      }, STREAM_END_GRACE_MS);
    });
  }

  async announce(url) {
    const open = tr('Открыть', 'Open');
    const choice = await this.vscode.window.showInformationMessage(tr(`Сервер запущен: ${url}`, `The server is running: ${url}`), open);
    if (choice === open) await this.openUrl(url);
  }

  openUrl(url) {
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
      return this.vscode.env.openExternal(this.vscode.Uri.parse(url.trim()));
    }
  }

  stop(node) {
    if (!node?.key) return;
    const run = this.runs.get(node.key);
    if (!run?.running) return;
    this.stopTracking(run);
    const activeExecution = run.execution;
    run.terminal.sendText(CTRL_C, false);
    if (activeExecution) {
      // Fallback if Windows ConPTY drops onDidEndTerminalShellExecution after Ctrl+C.
      run.stopTimer = setTimeout(() => {
        run.stopTimer = null;
        if (!run.running || run.execution !== activeExecution) return;
        this.stopTracking(run);
        Object.assign(run, { running: false, execution: null, previousExecution: null, url: null });
        run.stopped?.();
        this.changed();
      }, this.stopWaitMs);
      return;
    }
    run.running = false;
    run.url = null;
    this.changed();
  }

  // Ctrl+C and the same command again. A script that has not ended within a
  // few seconds, or one whose end cannot be seen, gets a fresh terminal.
  async restart(node) {
    if (!node?.key) return;
    const run = this.runs.get(node.key);
    if (run?.running) {
      this.stopTracking(run);
      const ended = run.execution && new Promise(resolve => {
        let timer;
        const done = value => {
          clearTimeout(timer);
          run.stopped = null;
          resolve(value);
        };
        run.stopped = () => done(true);
        timer = setTimeout(() => done(false), this.stopWaitMs);
      });
      run.terminal.sendText(CTRL_C, false);
      if (!ended || !await ended) {
        this.runs.delete(node.key);
        run.terminal.dispose();
        this.changed();
      }
    }
    return this.run(node);
  }

  findRun(test) {
    return [...this.runs.values()].find(test);
  }

  // The same command typed again in the script's terminal is followed too.
  started(event) {
    const run = this.findRun(item => item.terminal === event.terminal);
    if (!run || run.execution) return;
    this.integrationUnavailable = false;
    run.running = true;
    this.watch(run, event.execution);
    this.changed();
  }

  ended(event) {
    const run = this.findRun(item => item.execution === event.execution
      || (event.terminal && item.terminal === event.terminal && item.running
        && (!event.execution || event.execution !== item.previousExecution)));
    if (!run) return;
    this.stopTracking(run);
    Object.assign(run, { running: false, execution: null, previousExecution: null, url: null });
    run.stopped?.();
    this.changed();
  }

  closed(terminal) {
    if (terminal) this.closedTerminals.add(terminal);
    for (const [key, run] of this.runs) {
      if (run.terminal !== terminal) continue;
      this.stopTracking(run);
      this.runs.delete(key);
      run.stopped?.();
      this.changed();
    }
  }
}

module.exports = {
  NpmScripts,
  sortScripts,
  findPackages,
  findLocalUrl,
  isServerScript,
  inferCandidatePorts,
  NPM_SHELL_INTEGRATION_WAIT_MS,
  VIEW_ID,
};
