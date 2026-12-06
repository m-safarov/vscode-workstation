'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { configureGit, findGitExecutable, runGit } = require('./src/git-runner');
const { GitTerminal } = require('./src/git-terminal');
const { GithubPanelProvider } = require('./src/panel-provider');
const { findGhExecutable, githubConfigDirectory } = require('./src/github-cli');
const { NpmScripts } = require('./src/npm-scripts');

const PANEL_ID = 'workstationGithubPanel';
const HEAD_SCHEME = 'workstation-git-head';
let outputChannel = null;
let provider = null;

function log(message) {
  if (!outputChannel) outputChannel = vscode.window.createOutputChannel('Workstation GitHub Panel');
  outputChannel.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
}

// Dependency, build cache and git object folders change in bursts (npm install,
// Next.js/Turbo/Vite rebuilds, fetch) and never change what the panel shows.
const NOISE = /[\\/](?:node_modules|\.next|\.turbo|\.nuxt|\.svelte-kit|\.vercel|dist|build|out|coverage|\.cache)(?:[\\/]|$)|[\\/]\.git[\\/](?:objects|logs|lfs)(?:[\\/]|$)|[\\/]\.git[\\/].*\.lock$|\.tsbuildinfo$/i;
const GIT_CONFIG = /[\\/]\.git[\\/]config$/;

function isNoise(uri) {
  return NOISE.test(String(uri?.fsPath || ''));
}

function normalizePathEntry(entry, platform = process.platform) {
  const trimmed = String(entry || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed).replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDirectoryOnPath(dir, envPath = process.env.Path || process.env.PATH || '', platform = process.platform) {
  const target = normalizePathEntry(dir, platform);
  if (!target) return false;
  return String(envPath).split(path.delimiter).some(entry => normalizePathEntry(entry, platform) === target);
}

function syncIdentity() {
  provider?.syncWorkspaceIdentity().catch(error => log('Identity: ' + error.message));
}

function createHeadContentProvider() {
  return {
    async provideTextDocumentContent(uri) {
      const params = new URLSearchParams(uri.query || '');
      const cwd = params.get('cwd') || '';
      const rel = params.get('file') || '';
      if (!cwd || !rel) return '';
      return runGit(['--no-optional-locks', 'show', `HEAD:${rel}`], cwd, { raw: true }).catch(() => '');
    },
  };
}

// Edits, branch switches and commits made in the terminal all change files in
// the working tree or in .git, so one watcher keeps the panel current. A
// changed .git/config (origin added in the terminal) also updates the commit
// author while the panel is hidden.
function watchRepositoryChanges(refresh) {
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const onChange = uri => {
    const fsPath = String(uri?.fsPath || '');
    if (fsPath && NOISE.test(fsPath)) return;
    if (fsPath.endsWith('config') && GIT_CONFIG.test(fsPath)) syncIdentity();
    refresh();
  };
  return [watcher, watcher.onDidCreate(onChange), watcher.onDidChange(onChange), watcher.onDidDelete(onChange)];
}

function watchGithubAccount() {
  if (!vscode.RelativePattern || !vscode.Uri?.file) return [];
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(githubConfigDirectory()), 'hosts.yml'));
  const changed = () => provider?.onGitHubSessionsChanged();
  return [watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed)];
}

function activate(context) {
  if (process.platform === 'win32' && context.environmentVariableCollection) {
    const gh = findGhExecutable();
    if (path.isAbsolute(gh) && !isDirectoryOnPath(path.dirname(gh))) {
      context.environmentVariableCollection.prepend('PATH', path.dirname(gh) + path.delimiter);
    } else {
      context.environmentVariableCollection.delete('PATH');
    }
  }
  const executable = findGitExecutable(vscode.workspace.getConfiguration('git').get('path'));
  const terminal = new GitTerminal(vscode, executable);
  configureGit({ executable, log, terminal: (args, cwd, timeout, authorEnv) => terminal.run(args, cwd, timeout, authorEnv) });
  provider = new GithubPanelProvider(vscode, context, log, {
    openTerminalCommand: (line, cwd) => terminal.openAndSend(line, cwd),
  });
  const scripts = new NpmScripts(vscode, { workspaceState: context.workspaceState });
  const refresh = () => provider?.refresh();
  let lastWorkspaceRoot = provider.workspaceRootOrNull();
  const diffRegistration = typeof vscode.workspace.registerTextDocumentContentProvider === 'function'
    ? [vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, createHeadContentProvider())]
    : [];
  const disposables = [
    vscode.window.registerWebviewViewProvider(PANEL_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand(PANEL_ID + '.refresh', () => provider?.syncFromGitHub()),
    vscode.commands.registerCommand('workstationGitPanel.lastRefreshTiming', () => provider?.lastRefreshTiming || null),
    ...diffRegistration,
    ...watchRepositoryChanges(refresh),
    ...watchGithubAccount(),
    vscode.window.onDidChangeActiveTextEditor(() => {
      const currentRoot = provider?.workspaceRootOrNull() || null;
      if (currentRoot === lastWorkspaceRoot) return;
      lastWorkspaceRoot = currentRoot;
      syncIdentity();
      refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      lastWorkspaceRoot = provider?.workspaceRootOrNull() || null;
      syncIdentity();
      refresh();
    }),
    vscode.window.onDidChangeWindowState?.(state => { if (state?.focused) void provider?.onWindowFocus(); }),
    ...scripts.register(),
    terminal,
    { dispose: () => { provider?.dispose(); configureGit({ terminal: null }); outputChannel?.dispose?.(); outputChannel = null; } },
  ].filter(Boolean);
  context.subscriptions.push(...disposables);
  syncIdentity();
}

function deactivate() {
  provider = null;
  outputChannel?.dispose?.();
  outputChannel = null;
}

module.exports = { activate, deactivate, isNoise, isDirectoryOnPath, HEAD_SCHEME, createHeadContentProvider };
