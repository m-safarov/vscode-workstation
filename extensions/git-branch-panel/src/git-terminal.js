'use strict';

// The GitHub terminal: panel commands that change the repository run here,
// visibly, exactly as if they were typed in Git Bash. Each command is awaited
// through shell integration, so the panel gets its exit code and output.
// Without shell integration run() resolves null and git runs in the background.
const fs = require('fs');
const path = require('path');
const { GitError, cleanOutput } = require('./git-runner');
const { commandLine, sameDirectory, waitForShellIntegration, waitForEnd, collectOutput } = require('./shell');
const { tr } = require('./text');

const NAME = 'GitHub';
const CD_TIMEOUT_MS = 6000;
const GIT_SHELL_INTEGRATION_WAIT_MS = 1200;
// Windows ConPTY + MSYS2/Git Bash (UCRT64) can drop the first byte of a command
// sent right after the initial OSC 633 prompt mark (e.g. `git` -> `it`).
const FRESH_TERMINAL_SETTLE_MS = 300;
const OUTPUT_LIMIT = 64 * 1024;
const OUTPUT_GRACE_MS = 150;
const CTRL_C = '\x03';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Bash reports exit codes; an unknown one counts as success unless git
// printed an error, conflict, rejection, or the shell glitched.
const UNKNOWN_EXIT_FAILURE = /^(?:fatal|error):|:\s*command not found\b|^(?:CONFLICT\s*\(|Automatic merge failed|nothing to commit|!\s*\[(?:remote )?rejected\]|remote:\s*error:|hook declined)/im;

const succeeded = result => result.exitCode === 0 || (
  result.exitCode === undefined
  && !result.mismatched
  && !result.timedOut
  && !result.closed
  && !UNKNOWN_EXIT_FAILURE.test(result.output)
);

const interrupted = result => result.exitCode > 128 && !result.timedOut && !/^(fatal|error):/m.test(result.output);

// Exit 127 or `command not found` (e.g. ConPTY eating `g` -> `bash: it: command not found`)
// or an unknown exit code from a mismatched execution means the shell transport glitched,
// not git itself — fall back cleanly to native git.exe.
const shellTransportGlitch = result => !result.timedOut && !result.closed && !/^(fatal|error):/m.test(result.output) && (
  result.exitCode === 127
  || /:\s*command not found\b/i.test(result.output)
  || (result.mismatched && result.exitCode === undefined)
);

class GitTerminal {
  constructor(vscode, gitPath, options = {}) {
    this.vscode = vscode;
    this.gitPath = gitPath;
    this.shellIntegrationWaitMs = options.shellIntegrationWaitMs ?? GIT_SHELL_INTEGRATION_WAIT_MS;
    this.freshTerminalSettleMs = options.freshTerminalSettleMs ?? (process.platform === 'win32' ? FRESH_TERMINAL_SETTLE_MS : 0);
    this.terminal = null;
    this.lastCwd = null;
    this.previousExecution = null;
    this.closedTerminals = new WeakSet();
    // The command running in the terminal, also one the user typed there.
    this.running = null;
    // Once a terminal starts without shell integration, skip re-waiting until
    // integration arrives or it closes; if it hits a ConPTY transport glitch
    // (`shellBroken`), stay on native git.exe until the terminal closes.
    this.integrationUnavailable = false;
    this.shellBroken = false;
    const { window } = vscode;
    this.listeners = [
      window.onDidCloseTerminal?.(closed => {
        if (closed) this.closedTerminals.add(closed);
        if (closed === this.terminal) {
          this.terminal = this.running = this.lastCwd = this.previousExecution = null;
          this.integrationUnavailable = false;
          this.shellBroken = false;
        }
      }),
      window.onDidChangeTerminalShellIntegration?.(event => {
        if (event.terminal === this.terminal && event.shellIntegration) this.integrationUnavailable = false;
      }),
      window.onDidStartTerminalShellExecution?.(event => { if (event.terminal === this.terminal) this.running = event.execution; }),
      window.onDidEndTerminalShellExecution?.(event => {
        if (event.execution === this.running || (event.terminal && event.terminal === this.terminal)) this.running = null;
      }),
    ].filter(Boolean);
  }

  dispose() {
    this.listeners.forEach(listener => listener.dispose());
  }

  // Git Bash on Windows (the profile from settings, else the one next to
  // git.exe); elsewhere the user's shell when it is bash or zsh. null means
  // no shell that understands the bash quoting.
  shell() {
    if (process.platform !== 'win32') {
      const shellPath = this.vscode.env?.shell || '';
      return /(^|\/)(ba|z)?sh$/.test(shellPath) ? { shellPath } : null;
    }
    const profile = this.vscode.workspace.getConfiguration('terminal.integrated').get('profiles.windows')?.['Git Bash'];
    const candidates = [profile?.path].flat();
    if (path.isAbsolute(this.gitPath || '')) candidates.push(path.join(path.dirname(path.dirname(this.gitPath)), 'bin', 'bash.exe'));
    const shellPath = candidates.find(file => typeof file === 'string' && fs.existsSync(file));
    return shellPath ? { shellPath, shellArgs: profile?.args || ['--login', '-i'] } : null;
  }

  // Adopts a live restored "GitHub" terminal after IDE reload so we never spawn duplicates.
  findExistingTerminal(window) {
    const existing = Array.isArray(window?.terminals) ? window.terminals : [];
    const live = existing.filter(t => t && t.name === NAME && t.exitStatus === undefined && !this.closedTerminals.has(t));
    return live.find(t => Boolean(t.shellIntegration)) || live[0] || null;
  }

  // Opens the visible GitHub terminal and runs an arbitrary shell command (e.g. `gh auth login`).
  async openAndSend(line, cwd) {
    const { window, ThemeIcon } = this.vscode;
    const shell = this.shell();
    if (!shell) return false;
    if (!this.terminal) {
      const reused = this.findExistingTerminal(window);
      if (reused) {
        this.terminal = reused;
        this.lastCwd = null;
      } else if (window.createTerminal) {
        this.terminal = window.createTerminal({ name: NAME, cwd, iconPath: new ThemeIcon('github'), ...shell });
        this.lastCwd = cwd || null;
      }
    }
    const terminal = this.terminal;
    if (!terminal || this.running) return false;
    terminal.show(false);
    if (!terminal.shellIntegration) {
      const detected = await waitForShellIntegration(window, terminal, this.shellIntegrationWaitMs);
      if (detected && this.freshTerminalSettleMs > 0) await delay(this.freshTerminalSettleMs);
    }
    if (terminal !== this.terminal || this.running) return false;
    terminal.sendText(line, true);
    return true;
  }

  // Shell integration of the terminal, in cwd and free for a command, or null.
  async ready(cwd) {
    const { window, ThemeIcon } = this.vscode;
    if ((this.integrationUnavailable || this.shellBroken) && this.terminal) return null;
    if (!this.terminal) {
      const reused = this.findExistingTerminal(window);
      if (reused) {
        this.terminal = reused;
        this.lastCwd = reused.shellIntegration?.cwd?.fsPath || null;
        if (!reused.shellIntegration) {
          const detected = await waitForShellIntegration(window, this.terminal, this.shellIntegrationWaitMs);
          if (!detected) this.integrationUnavailable = true;
        }
      } else {
        const shell = window.createTerminal && this.shell();
        if (!shell) return null;
        this.terminal = window.createTerminal({ name: NAME, cwd, iconPath: new ThemeIcon('github'), ...shell });
        this.lastCwd = cwd;
        const detected = await waitForShellIntegration(window, this.terminal, this.shellIntegrationWaitMs);
        if (!detected) this.integrationUnavailable = true;
        else if (this.freshTerminalSettleMs > 0) await delay(this.freshTerminalSettleMs);
      }
    }
    const terminal = this.terminal;
    const integration = terminal?.shellIntegration;
    if (!integration || this.running) return null;
    this.integrationUnavailable = false;
    terminal.show(true);
    // When MSYS2/UCRT64 does not report integration.cwd, avoid a redundant `cd`
    // if the terminal was created in (or already moved to) the exact same folder.
    const knownCwd = integration.cwd?.fsPath || this.lastCwd;
    if (sameDirectory(knownCwd, cwd)) return integration;
    const moved = await this.execute(terminal, integration, commandLine(['cd', cwd.replace(/\\/g, '/')]), CD_TIMEOUT_MS);
    if (succeeded(moved)) {
      this.lastCwd = cwd;
      return integration;
    }
    if (moved.timedOut || shellTransportGlitch(moved)) this.shellBroken = true;
    return null;
  }

  // Resolves with what git printed, or null when the terminal cannot run the
  // command. A failed command rejects with a GitError, like the background runner.
  async run(args, cwd, timeout, authorEnv) {
    const integration = await this.ready(cwd);
    if (!integration) return null;
    const prefix = authorEnv ? ['env', ...Object.entries(authorEnv).map(([key, value]) => `${key}=${value}`)] : [];
    const result = await this.execute(this.terminal, integration, commandLine([...prefix, 'git', ...args]), timeout);
    if (succeeded(result)) return result.output;
    // Stopped by a signal (130 = Ctrl+C, e.g. while Git Bash was still starting)
    // or a shell transport glitch (exit 127 / truncated `it: command not found`):
    // git did not answer, so run the exact command cleanly via native git.exe.
    if (shellTransportGlitch(result)) {
      this.shellBroken = true;
      return null;
    }
    if (interrupted(result)) return null;
    let message = result.output || `git ${args[0]}: exit code ${result.exitCode}`;
    if (result.timedOut) message = `git ${args[0]}: no answer within ${Math.round(timeout / 1000)} s`;
    if (result.closed) message = tr('Терминал GitHub закрыт до конца команды.', 'The GitHub terminal was closed before the command finished.');
    throw new GitError(message, { args, stderr: result.closed ? '' : result.output, timedOut: result.timedOut });
  }

  async execute(terminal, integration, line, timeout) {
    const previous = this.previousExecution;
    const execution = integration.executeCommand(line);
    this.running = execution;
    const output = collectOutput(execution, OUTPUT_LIMIT);
    try {
      const end = await waitForEnd(this.vscode.window, terminal, execution, timeout, output.done, 250, previous);
      // A command that does not finish is stopped, so the terminal is free again.
      if (end.timedOut) terminal.sendText(CTRL_C, false);
      await Promise.race([output.done, delay(OUTPUT_GRACE_MS)]);
      return { ...end, output: cleanOutput(output.text()) };
    } finally {
      this.previousExecution = execution;
      output.stop();
      if (this.running === execution) this.running = null;
    }
  }
}

module.exports = { GitTerminal };
