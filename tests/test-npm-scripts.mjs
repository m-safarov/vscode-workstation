import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// Explorer → npm scripts: discovery of package.json scripts and running them
// in the editor terminal, checked against a fake vscode API whose terminals
// report shell integration the way VS Code does.
const require = createRequire(import.meta.url);
const panelRoot = path.resolve(import.meta.dirname, '../extensions/git-branch-panel');
const { NpmScripts, sortScripts, findPackages, findLocalUrl, isServerScript, inferCandidatePorts } = require(path.join(panelRoot, 'src/npm-scripts.js'));

const VITE = '\r\n  \x1b[32m\x1b[1mVITE\x1b[22m v5.4.0\x1b[39m  ready in \x1b[1m312\x1b[22m ms\r\n\r\n  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n  \x1b[32m➜\x1b[39m  \x1b[1mNetwork\x1b[22m: \x1b[2muse \x1b[22m\x1b[1m--host\x1b[22m\x1b[2m to expose\x1b[22m\r\n';

function folder(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-scripts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

// An execution whose output and end the test controls.
function execution(line) {
  const chunks = [];
  let wake = null, finished = false;
  return {
    commandLine: { value: line },
    async *read() {
      for (;;) {
        if (chunks.length) yield chunks.shift();
        else if (finished) return;
        else await new Promise(resolve => { wake = resolve; });
      }
    },
    write(chunk) { chunks.push(chunk); wake?.(); },
    finish() { finished = true; wake?.(); },
  };
}

function fakeVscode(dirs, options = {}) {
  const listeners = { integration: new Set(), start: new Set(), end: new Set(), close: new Set(), folders: new Set() };
  const on = name => listener => { listeners[name].add(listener); return { dispose: () => listeners[name].delete(listener) }; };
  const fire = (name, event) => [...listeners[name]].forEach(listener => listener(event));
  const terminals = [], commands = {}, watchers = [], notices = [], opened = [];
  class EventEmitter {
    constructor() { this.listeners = new Set(); this.event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; }; }
    fire(value) { this.listeners.forEach(listener => listener(value)); }
    dispose() {}
  }
  const end = (terminal, running, exitCode) => {
    running.finish();
    terminal.running = null;
    fire('end', { terminal, execution: running, exitCode });
  };
  const vscode = {
    EventEmitter,
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    TreeItem: class { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    Uri: { parse: value => ({ value }) },
    env: { language: 'ru', openExternal: async uri => { opened.push(uri.value); return true; } },
    commands: { registerCommand: (id, callback) => { commands[id] = callback; return { dispose() {} }; } },
    workspace: {
      workspaceFolders: dirs.map(dir => ({ name: path.basename(dir), uri: { fsPath: dir } })),
      async findFiles(include, exclude) {
        const matches = [];
        for await (const file of fs.promises.glob(include.pattern, { cwd: include.base, exclude: [exclude] })) {
          matches.push({ fsPath: path.join(include.base, file) });
        }
        return matches;
      },
      createFileSystemWatcher: pattern => {
        const watcher = { pattern, handlers: {}, dispose() {} };
        for (const kind of ['Create', 'Change', 'Delete']) watcher['onDid' + kind] = listener => { watcher.handlers[kind] = listener; return { dispose() {} }; };
        watchers.push(watcher);
        return watcher;
      },
      onDidChangeWorkspaceFolders: on('folders'),
    },
    window: {
      createTreeView: (id, viewOptions) => ({ id, viewOptions, dispose() {} }),
      async showInformationMessage(text, ...buttons) { notices.push(text); return options.answer ? buttons[0] : undefined; },
      async showErrorMessage(text) { notices.push(text); },
      onDidChangeTerminalShellIntegration: on('integration'),
      onDidStartTerminalShellExecution: on('start'),
      onDidEndTerminalShellExecution: on('end'),
      onDidCloseTerminal: on('close'),
      createTerminal(terminalOptions) {
        const terminal = {
          options: terminalOptions, sent: [], shown: 0, executed: [], running: null, shellIntegration: undefined,
          show() { this.shown++; },
          // Ctrl+C ends the running command, as the shell reports it.
          sendText(text, addNewLine) { this.sent.push([text, addNewLine]); if (text === '\x03' && this.running) end(this, this.running, 130); },
          dispose() { fire('close', terminal); },
        };
        const integration = {
          executeCommand(line) {
            const started = execution(line);
            terminal.executed.push(line);
            terminal.running = started;
            setImmediate(() => fire('start', { terminal, execution: started }));
            return started;
          },
        };
        terminals.push(terminal);
        if (options.integration !== false) setTimeout(() => { terminal.shellIntegration = integration; fire('integration', { terminal, shellIntegration: integration }); }, 5);
        return terminal;
      },
    },
  };
  return { vscode, terminals, commands, watchers, notices, opened, fire, end };
}

function openView(dirs, options = {}) {
  const fake = fakeVscode(dirs, options);
  const view = new NpmScripts(fake.vscode, options.npmOptions);
  const disposables = view.register();
  return { ...fake, view, dispose: () => disposables.forEach(item => item.dispose()) };
}

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
const item = async (h, name) => {
  const nodes = await h.view.getChildren();
  const node = nodes.find(entry => entry.name === name);
  return { node, tree: h.view.getTreeItem(node) };
};

test('Common scripts come first in the usual order, the rest alphabetically', () => {
  assert.deepEqual(sortScripts(['zeta', 'test', 'alpha', 'preview', 'dev', 'build', 'lint', 'start', 'format']),
    ['dev', 'start', 'build', 'preview', 'lint', 'test', 'alpha', 'format', 'zeta']);
});

test('Scripts are read from each workspace folder, or from its first-level subfolders when the folder has none', async t => {
  const app = folder(t, { 'package.json': '﻿' + JSON.stringify({ name: 'shop', scripts: { lint: 'eslint .', dev: 'vite', 'test:unit': 'vitest', build: 'vite build' } }) });
  const mono = folder(t, {
    'package.json': { name: 'workspace', workspaces: ['frontend', 'backend'] },
    'frontend/package.json': { name: 'web', scripts: { dev: 'vite' } },
    'backend/package.json': { scripts: { start: 'node server.js' } },
    'docs/package.json': { name: 'docs' },
    'broken/package.json': '{ not json',
    'node_modules/vite/package.json': { scripts: { dev: 'x' } },
    '.cache/package.json': { scripts: { dev: 'x' } },
  });
  const empty = folder(t, { 'index.html': '<h1>Hi</h1>' });
  const packages = await findPackages([app, mono, empty].map(dir => ({ name: path.basename(dir), dir })));
  assert.deepEqual(packages.map(item => [item.label, item.nested, item.scripts.map(script => script.name)]), [
    [path.basename(app), false, ['dev', 'build', 'lint', 'test:unit']],
    ['backend', true, ['start']],
    ['frontend', true, ['dev']],
  ]);
  assert.deepEqual(packages[0].scripts[0], { name: 'dev', command: 'vite' });
  assert.equal(packages[1].dir, path.join(mono, 'backend'));
});

test('One package lists its scripts at the top with the command as description; several get a node each; none shows the welcome text', async t => {
  const app = folder(t, { 'package.json': { scripts: { build: 'vite build', dev: 'vite' } } });
  const h = openView([app]);
  t.after(h.dispose);
  const nodes = await h.view.getChildren();
  assert.deepEqual(nodes.map(node => node.name), ['dev', 'build']);
  const tree = h.view.getTreeItem(nodes[0]);
  assert.deepEqual([tree.label, tree.description, tree.contextValue, tree.iconPath.id], ['dev', 'vite', 'script', 'play']);
  assert.deepEqual(tree.command, { command: 'workstationNpmScripts.run', title: 'Запустить', arguments: [nodes[0]] });
  const mono = folder(t, { 'web/package.json': { name: 'shop-web', scripts: { dev: 'vite' } }, 'api/package.json': { scripts: { start: 'node .' } } });
  const several = openView([mono]);
  t.after(several.dispose);
  const groups = await several.view.getChildren();
  assert.deepEqual(groups.map(group => several.view.getTreeItem(group).label), ['api', 'web']);
  assert.equal(several.view.getTreeItem(groups[1]).description, 'shop-web');
  assert.deepEqual((await several.view.getChildren(groups[1])).map(node => node.name), ['dev']);
  const none = openView([folder(t, { 'index.html': '' })]);
  t.after(none.dispose);
  assert.deepEqual(await none.view.getChildren(), []);
  const manifest = require(path.join(panelRoot, 'package.json'));
  assert.ok(manifest.contributes.viewsWelcome.some(entry => entry.view === 'workstationNpmScripts'));
});

test('A root script and its declared workspace scripts run in their own package directories', async t => {
  const root = folder(t, {
    'package.json': { scripts: { start: 'node .' }, workspaces: ['apps/*', 'packages/**', 'packages/ui', '!packages/archive', '../*'] },
    'apps/web/package.json': { scripts: { build: 'vite build' } },
    'packages/ui/package.json': { scripts: { test: 'vitest' } },
    'packages/ui/nested/package.json': { scripts: { check: 'tsc' } },
    'packages/archive/package.json': { scripts: { old: 'echo old' } },
    'packages/ui/node_modules/dep/package.json': { scripts: { ignored: 'echo ignored' } },
    'unrelated/package.json': { scripts: { ignored: 'echo ignored' } },
  });
  const h = openView([root], { npmOptions: { freshTerminalSettleMs: 0 } });
  t.after(h.dispose);
  const [start, workspaces] = await h.view.getChildren();
  assert.equal(start.name, 'start');
  assert.equal(workspaces.kind, 'workspaces');
  const groups = await h.view.getChildren(workspaces);
  assert.deepEqual(groups.map(group => group.pkg.label), ['apps/web', 'packages/ui', 'packages/ui/nested']);
  const [build] = await h.view.getChildren(groups[0]);
  await h.commands['workstationNpmScripts.run'](build);
  assert.equal(h.terminals[0].options.cwd, path.join(root, 'apps', 'web'));
  assert.deepEqual(h.terminals[0].executed, ['npm run build']);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: { packages: ['apps/*'] } }));
  h.view.refreshNow();
  const refreshed = await h.view.getChildren();
  assert.deepEqual(refreshed.map(group => group.pkg.label), ['unrelated', 'apps/web'], 'a root without scripts keeps its direct packages and adds declared nested packages');
});

test('A pin persists across reopening this workspace, supports running scripts, and can be removed', async t => {
  const scripts = { dev: 'vite', test: 'vitest' };
  const root = folder(t, { 'package.json': { scripts } });
  const otherRoot = folder(t, { 'package.json': { scripts } });
  const entries = new Map();
  const workspaceState = { get: (key, fallback) => entries.get(key) ?? fallback, async update(key, data) { entries.set(key, data); } };
  const options = { npmOptions: { workspaceState, freshTerminalSettleMs: 0 } };
  const first = openView([root], options);
  const { node } = await item(first, 'test');
  await first.commands['workstationNpmScripts.pin'](node);
  first.dispose();
  const reopened = openView([root], options);
  t.after(reopened.dispose);
  const [testScript, dev] = await reopened.view.getChildren();
  assert.equal(testScript.name, 'test');
  assert.equal(reopened.view.getTreeItem(testScript).contextValue, 'script.pinned');
  await reopened.commands['workstationNpmScripts.run'](testScript);
  assert.equal(reopened.view.getTreeItem(testScript).contextValue, 'running.pinned');
  const other = openView([otherRoot], options);
  t.after(other.dispose);
  assert.equal((await other.view.getChildren())[0].name, 'dev');
  await reopened.commands['workstationNpmScripts.unpin'](testScript);
  assert.equal(reopened.view.getTreeItem(testScript).contextValue, 'running');
  assert.equal((await reopened.view.getChildren())[0].key, dev.key);
  assert.deepEqual(entries.get('npmScriptFavorites'), []);
});

test('A terminal launch failure restores Run and allows a successful retry with either terminal API', async t => {
  const root = folder(t, { 'package.json': { scripts: { build: 'vite build' } } });
  for (const integrated of [true, false]) {
    const h = openView([root], { integration: false, npmOptions: { integrationWaitMs: 0 } });
    t.after(h.dispose);
    const { node } = await item(h, 'build');
    const terminal = h.vscode.window.createTerminal({ cwd: root, name: 'npm: build' });
    h.vscode.window.createTerminal = () => terminal;
    let attempts = 0;
    const launch = line => {
      if (++attempts === 1) throw new Error('shell rejected command');
      assert.equal(line, 'npm run build');
      return execution(line);
    };
    if (integrated) terminal.shellIntegration = { executeCommand: launch };
    else terminal.sendText = launch;
    await h.commands['workstationNpmScripts.run'](node);
    assert.match(h.notices[0], /shell rejected command/);
    assert.equal(h.view.getTreeItem(node).contextValue, 'script');
    await h.commands['workstationNpmScripts.run'](node);
    assert.equal(attempts, 2);
    assert.equal(h.view.getTreeItem(node).contextValue, 'running');
  }
});

test('Disposing a view while its terminal starts prevents a late command', async t => {
  const root = folder(t, { 'package.json': { scripts: { build: 'vite build' } } });
  const h = openView([root], { integration: false, npmOptions: { integrationWaitMs: 10 } });
  const { node } = await item(h, 'build');
  const pending = h.commands['workstationNpmScripts.run'](node);
  h.dispose();
  await pending;
  assert.equal(h.view.runs.size, 0);
  assert.deepEqual(h.terminals[0].sent, []);
});

test('A click runs npm run dev in its own terminal with the default profile, finds the address in coloured output and offers it once', async t => {
  const app = folder(t, { 'package.json': { scripts: { dev: 'vite' } } });
  const h = openView([app], { answer: true });
  t.after(h.dispose);
  const { node } = await item(h, 'dev');
  await h.commands['workstationNpmScripts.run'](node);
  const [terminal] = h.terminals;
  assert.deepEqual(terminal.options, { name: 'npm: dev', cwd: app }, 'no shell path: the user default profile (Git Bash)');
  assert.equal(terminal.shown, 1);
  assert.deepEqual(terminal.executed, ['npm run dev']);
  assert.deepEqual(terminal.sent, [], 'not typed a second time');
  let tree = h.view.getTreeItem(node);
  assert.deepEqual([tree.iconPath.id, tree.contextValue, tree.description], ['sync~spin', 'running', 'vite']);
  // The address arrives split across chunks and wrapped in colour codes.
  terminal.running.write(VITE.slice(0, 120));
  await tick();
  assert.equal(h.view.getTreeItem(node).contextValue, 'running', 'half an address is not used');
  terminal.running.write(VITE.slice(120));
  await tick();
  tree = h.view.getTreeItem(node);
  assert.deepEqual([tree.description, tree.contextValue], ['🔗 http://localhost:5173/', 'serving']);
  assert.deepEqual(h.notices, ['Сервер запущен: http://localhost:5173/']);
  assert.deepEqual(h.opened, ['http://localhost:5173/'], 'the notification button opens the browser');
  await h.commands['workstationNpmScripts.openUrl'](node);
  assert.deepEqual(h.opened, ['http://localhost:5173/', 'http://localhost:5173/']);
  terminal.running.write('  page reload src/App.tsx http://localhost:5173/\r\n');
  await tick();
  assert.equal(h.notices.length, 1, 'one notification per run');
  await h.commands['workstationNpmScripts.run'](node);
  assert.deepEqual([h.terminals.length, terminal.executed.length, terminal.shown], [1, 1, 2], 'a running script only shows its terminal');
});

test('The end of the command clears the state; the next click reuses the terminal; Stop and Restart use Ctrl+C', async t => {
  const app = folder(t, { 'package.json': { scripts: { dev: 'vite', build: 'vite build' } } });
  const h = openView([app]);
  t.after(h.dispose);
  const { node: build } = await item(h, 'build');
  await h.commands['workstationNpmScripts.run'](build);
  await tick();
  const [terminal] = h.terminals;
  h.end(terminal, terminal.running, 0);
  await tick();
  let tree = h.view.getTreeItem(build);
  assert.deepEqual([tree.iconPath.id, tree.contextValue, tree.description], ['play', 'script', 'vite build']);
  await h.commands['workstationNpmScripts.run'](build);
  await tick();
  assert.deepEqual([h.terminals.length, terminal.executed], [1, ['npm run build', 'npm run build']]);
  await h.commands['workstationNpmScripts.stop'](build);
  assert.deepEqual(terminal.sent, [['\x03', false]]);
  await tick();
  assert.equal(h.view.getTreeItem(build).contextValue, 'script');
  const { node: dev } = await item(h, 'dev');
  await h.commands['workstationNpmScripts.run'](dev);
  await tick();
  const devTerminal = h.terminals[1];
  assert.equal(devTerminal.options.name, 'npm: dev');
  await h.commands['workstationNpmScripts.restart'](dev);
  assert.deepEqual(devTerminal.sent, [['\x03', false]]);
  assert.deepEqual(devTerminal.executed, ['npm run dev', 'npm run dev'], 'restarted in the same terminal');
  assert.equal(h.view.getTreeItem(dev).contextValue, 'running');
  devTerminal.dispose();
  tree = h.view.getTreeItem(dev);
  assert.deepEqual([tree.iconPath.id, tree.contextValue], ['play', 'script'], 'a closed terminal clears the state');
  await h.commands['workstationNpmScripts.run'](dev);
  assert.equal(h.terminals.length, 3, 'a closed terminal is replaced');
});

test('Without shell integration the first script waits briefly and caches the fast 0ms fallback for subsequent scripts', async t => {
  const app = folder(t, { 'package.json': { scripts: { 'test:unit': 'vitest', lint: 'eslint .' } } });
  const h = openView([app], { integration: false });
  t.after(h.dispose);
  const { node } = await item(h, 'test:unit');
  const started = Date.now();
  await h.commands['workstationNpmScripts.run'](node);
  const firstWait = Date.now() - started;
  assert.ok(firstWait >= 600 && firstWait < 2000, `waits briefly (~700ms) for shell integration, got ${firstWait}ms`);
  const [terminal] = h.terminals;
  assert.deepEqual(terminal.sent, [['npm run test:unit', undefined]]);
  assert.equal(h.view.getTreeItem(node).contextValue, 'running');
  // A second distinct script reuses the cached unavailable integration immediately (0ms wait).
  const { node: lintNode } = await item(h, 'lint');
  const secondStart = Date.now();
  await h.commands['workstationNpmScripts.run'](lintNode);
  const secondWait = Date.now() - secondStart;
  assert.ok(secondWait < 100, `second script starts immediately without re-waiting, got ${secondWait}ms`);
  assert.deepEqual(h.terminals[1].sent, [['npm run lint', undefined]]);
  // Shell integration that starts late is still followed for the address.
  const late = execution('npm run test:unit');
  h.fire('start', { terminal, execution: late });
  late.write('UI at http://127.0.0.1:51204/__vitest__/\n');
  await tick();
  assert.equal(h.view.getTreeItem(node).description, '🔗 http://127.0.0.1:51204/__vitest__/');
  h.fire('end', { terminal, execution: late, exitCode: 0 });
  assert.equal(h.view.getTreeItem(node).contextValue, 'script');
  await h.commands['workstationNpmScripts.run'](node);
  assert.deepEqual(terminal.sent.at(-1), ['npm run test:unit', undefined], 'the same terminal, without a second wait');
  await h.commands['workstationNpmScripts.stop'](node);
  assert.deepEqual(terminal.sent.at(-1), ['\x03', false]);
  assert.equal(h.view.getTreeItem(node).contextValue, 'script');
});

test('Without shell integration, a real local server port is discovered automatically while pre-existing ports are ignored', async t => {
  // Pre-existing unrelated server on port A must be ignored by baseline snapshot;
  // server started after clicking `dev` on port B must be discovered and offered.
  const existingServer = net.createServer();
  await new Promise(resolve => existingServer.listen(0, '127.0.0.1', resolve));
  t.after(() => existingServer.close());
  const existingPort = existingServer.address().port;

  // Pick a free ephemeral port B by binding & closing immediately, then bind it after run() starts.
  const probeServer = net.createServer();
  await new Promise(resolve => probeServer.listen(0, '127.0.0.1', resolve));
  const targetPort = probeServer.address().port;
  await new Promise(resolve => probeServer.close(resolve));

  const app = folder(t, { 'package.json': { scripts: { dev: `vite --port ${targetPort}` } } });
  const h = openView([app], {
    integration: false,
    answer: true,
    npmOptions: { integrationWaitMs: 30, probeIntervalMs: 40, probeTimeoutMs: 3000 },
  });
  t.after(h.dispose);
  const { node } = await item(h, 'dev');
  assert.equal(isServerScript(node), true);
  assert.equal(inferCandidatePorts(node)[0], targetPort);
  assert.equal(isServerScript({ name: 'test', command: 'node --test' }), false);

  await h.commands['workstationNpmScripts.run'](node);
  // Start real listening server on targetPort right after command was sent to terminal.
  const devServer = net.createServer();
  await new Promise(resolve => devServer.listen(targetPort, '127.0.0.1', resolve));
  t.after(() => devServer.close());

  const deadline = Date.now() + 2500;
  while (h.view.getTreeItem(node).contextValue !== 'serving' && Date.now() < deadline) {
    await tick(30);
  }
  const tree = h.view.getTreeItem(node);
  assert.equal(tree.contextValue, 'serving');
  assert.equal(tree.description, `🔗 http://localhost:${targetPort}`);
  assert.match(tree.tooltip, new RegExp(`http://localhost:${targetPort}`));
  assert.deepEqual(h.opened, [`http://localhost:${targetPort}`]);
  assert.notEqual(targetPort, existingPort);

  // Stop clears the serving URL and stops probing cleanly.
  await h.commands['workstationNpmScripts.stop'](node);
  assert.equal(h.view.getTreeItem(node).contextValue, 'script');
  assert.equal(h.view.getTreeItem(node).description, `vite --port ${targetPort}`);
});

test('Manual refresh fires immediately (0ms), output reading stops once URL is found, and non-http URLs are blocked', async t => {
  const app = folder(t, { 'package.json': { scripts: { dev: 'vite' } } });
  const h = openView([app]);
  t.after(h.dispose);
  let fired = 0;
  h.view.onDidChangeTreeData(() => fired++);
  const t0 = Date.now();
  await h.commands['workstationNpmScripts.refresh']();
  assert.equal(fired, 1);
  assert.ok(Date.now() - t0 < 50, 'manual refresh executes immediately without 300ms debounce');

  // openUrl refuses non-http(s) URIs
  await h.view.openUrl('file:///C:/Windows/win.ini');
  await h.view.openUrl('javascript:alert(1)');
  assert.deepEqual(h.opened, []);

  // Once URL is found, collectOutput stops iterating further chunks (zero long-running churn)
  const { node } = await item(h, 'dev');
  let chunksYielded = 0;
  const spamExec = {
    async *read() {
      chunksYielded++;
      yield 'Local: http://localhost:5173/\n';
      for (let i = 0; i < 500; i++) {
        chunksYielded++;
        yield `HMR log line ${i}\n`;
      }
    },
  };
  await h.commands['workstationNpmScripts.run'](node);
  const runObj = h.view.runs.get(node.key);
  h.view.watch(runObj, spamExec);
  await runObj.reader?.done;
  await tick();
  assert.equal(runObj.url, 'http://localhost:5173/');
  assert.equal(chunksYielded, 1, 'stream stops immediately after local URL is captured');
});

test('ConPTY glitches on npm-scripts: mismatched end event, dropped end event on npm test EOF, and `pm: command not found` retry all recover cleanly', async t => {
  const app = folder(t, { 'package.json': { scripts: { test: 'node --test', dev: 'vite' } } });
  const h = openView([app], { npmOptions: { freshTerminalSettleMs: 0 } });
  t.after(h.dispose);

  // 1. Mismatched execution wrapper on end event still stops the spinner
  const { node: testNode } = await item(h, 'test');
  await h.commands['workstationNpmScripts.run'](testNode);
  const [term1] = h.terminals;
  assert.equal(h.view.getTreeItem(testNode).contextValue, 'running');
  h.fire('end', { terminal: term1, execution: { differentWrapper: true }, exitCode: 0 });
  assert.equal(h.view.getTreeItem(testNode).contextValue, 'script', 'mismatched end event for same terminal clears spinner');

  // 2. Dropped onDidEndTerminalShellExecution: stream EOF clears spinner after grace delay
  await h.commands['workstationNpmScripts.run'](testNode);
  assert.equal(h.view.getTreeItem(testNode).contextValue, 'running');
  term1.running.write('PASS 10 tests\n');
  term1.running.finish();
  await tick(350);
  assert.equal(h.view.getTreeItem(testNode).contextValue, 'script', 'stream EOF clears spinner even if end event is dropped');

  // 3. ConPTY drops `n` (`bash: pm: command not found`): retries once cleanly and ignores old end event
  const { node: devNode } = await item(h, 'dev');
  await h.commands['workstationNpmScripts.run'](devNode);
  const devTerm = h.terminals[1];
  const firstExec = devTerm.running;
  firstExec.write('bash: pm: command not found\n');
  await tick();
  assert.equal(devTerm.executed.length, 2, 'retries `npm run dev` once after truncated `pm: command not found`');
  // Firing the old failed execution's end event must NOT stop the clean retry
  h.fire('end', { terminal: devTerm, execution: firstExec, exitCode: 127 });
  assert.equal(h.view.getTreeItem(devNode).contextValue, 'running', 'old truncated execution end event does not cancel clean retry');
  devTerm.running.write('Local: http://localhost:5173/\n');
  await tick();
  assert.equal(h.view.getTreeItem(devNode).contextValue, 'serving');
});

test('A changed package.json reloads the list; package.json files in node_modules do not', async t => {
  const app = folder(t, { 'package.json': { scripts: { dev: 'vite' } } });
  const h = openView([app]);
  t.after(h.dispose);
  assert.deepEqual((await h.view.getChildren()).map(node => node.name), ['dev']);
  const watcher = h.watchers.find(entry => entry.pattern === '**/package.json');
  let changes = 0;
  h.view.onDidChangeTreeData(() => changes++);
  watcher.handlers.Change({ fsPath: path.join(app, 'node_modules', 'vite', 'package.json') });
  await tick(400);
  assert.equal(changes, 0);
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', preview: 'vite preview' } }));
  watcher.handlers.Change({ fsPath: path.join(app, 'package.json') });
  await tick(400);
  assert.equal(changes, 1);
  assert.deepEqual((await h.view.getChildren()).map(node => node.name), ['dev', 'preview']);
});

test('The dev server address is found in the output of common tools', () => {
  assert.equal(findLocalUrl(VITE), 'http://localhost:5173/');
  assert.equal(findLocalUrl('   ▲ Next.js 14.2.3\n   - Local:        http://localhost:3000\n   - Network:      http://192.168.1.20:3000\n'), 'http://localhost:3000');
  assert.equal(findLocalUrl('  Network: http://192.168.1.20:8080/\n  Local:   http://localhost:8080/\n'), 'http://localhost:8080/', 'the local address wins');
  assert.equal(findLocalUrl('Server listening on http://0.0.0.0:4000.\n'), 'http://localhost:4000');
  assert.equal(findLocalUrl('serving at http://[::]:8000/\n'), 'http://localhost:8000/');
  assert.equal(findLocalUrl('On Your Network: http://10.0.0.5:3000\n'), 'http://10.0.0.5:3000');
  assert.equal(findLocalUrl('https://localhost:4200/ (https)\n'), 'https://localhost:4200/');
  assert.equal(findLocalUrl('Local: localhost:3000/dashboard\n'), 'http://localhost:3000/dashboard');
  assert.equal(findLocalUrl('API server listening on port 4000\n'), 'http://localhost:4000');
  assert.equal(findLocalUrl('Server started on :8080\n'), 'http://localhost:8080');
  assert.equal(findLocalUrl('built in 2.1s, see https://vitejs.dev/guide\n'), null);
  assert.equal(findLocalUrl(''), null);
});
