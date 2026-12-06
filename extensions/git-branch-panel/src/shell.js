'use strict';

// Commands the extension types into an integrated terminal: bash quoting,
// colour-code removal and the editor's shell integration API (VS Code 1.93+).
const fs = require('fs');

const SHELL_INTEGRATION_WAIT_MS = 3000;

// CSI (colours, cursor moves), OSC (titles, shell integration marks) and the
// remaining two-byte escape sequences.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ESCAPES = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`, 'g');
const CONTROL_CHAR = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`);
const ESCAPE_QUOTE_CHAR = new RegExp(`[\\\\'!${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, 'g');

function stripAnsi(text) {
  return String(text || '').replace(ESCAPES, '');
}

const NAMED_ESCAPES = { '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const escapeChar = char => NAMED_ESCAPES[char] || '\\x' + char.charCodeAt(0).toString(16).padStart(2, '0');

// One bash argument. Plain words stay as typed; anything else is single
// quoted, so $, `, " and ! are never expanded. Text with line breaks uses
// $'…' to keep the command on one line; quotes and ! are written as \xHH
// there, so no part of the text can end the quoting.
function quoteArg(value) {
  const text = String(value);
  if (/^[\w@%+=:,./-]+$/.test(text)) return text;
  if (!CONTROL_CHAR.test(text)) return `'${text.replace(/'/g, `'\\''`)}'`;
  return `$'${text.replace(ESCAPE_QUOTE_CHAR, escapeChar)}'`;
}

// Git Bash turns arguments that start with / into Windows paths before a
// native program such as git.exe sees them; MSYS_NO_PATHCONV keeps them.
function commandLine(args, platform = process.platform) {
  const line = args.map(quoteArg).join(' ');
  return platform === 'win32' && args.some(arg => String(arg).startsWith('/')) ? 'MSYS_NO_PATHCONV=1 ' + line : line;
}

// On Windows, D:\x, d:/x, Git Bash's /d/x and 8.3 short paths (RUNNER~1 vs runneradmin)
// all point to the same folder on any drive.
function sameDirectory(left, right, platform = process.platform) {
  const normal = value => {
    const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? text.replace(/^\/([a-z])(?=\/|$)/i, '$1:').toLowerCase() : text;
  };
  if (!left || !right) return false;
  const nLeft = normal(left);
  const nRight = normal(right);
  if (nLeft === nRight) return true;
  if (platform === 'win32') {
    const resolveReal = value => {
      const winPath = String(value || '').replace(/^\/([a-z])(?=\/|$)/i, '$1:');
      try { return normal(fs.realpathSync.native(winPath)); } catch { return normal(value); }
    };
    return resolveReal(left) === resolveReal(right);
  }
  return false;
}

// Resolves with the terminal's shell integration, or null when the shell
// does not report it within the wait (it then runs commands without it).
function waitForShellIntegration(window, terminal, timeout = SHELL_INTEGRATION_WAIT_MS) {
  if (terminal.shellIntegration || !window.onDidChangeTerminalShellIntegration) return Promise.resolve(terminal.shellIntegration || null);
  return new Promise(resolve => {
    const finish = value => {
      clearTimeout(timer);
      listener.dispose();
      resolve(value || null);
    };
    const listener = window.onDidChangeTerminalShellIntegration(event => {
      if (event.terminal === terminal) finish(event.shellIntegration);
    });
    const timer = setTimeout(() => finish(terminal.shellIntegration), timeout);
  });
}

// Resolves with { exitCode } when the command ends, { closed: true } when the
// terminal is closed first and { timedOut: true } after timeout ms.
// Also matches by terminal reference and falls back to stream EOF (`streamDone`)
// in case Windows ConPTY / MSYS2 UCRT64 emits a mismatched execution wrapper or
// drops onDidEndTerminalShellExecution after the command has already finished.
function waitForEnd(window, terminal, execution, timeout, streamDone = null, streamGraceMs = 250, ignoreExecution = null) {
  return new Promise(resolve => {
    let settled = false;
    let graceTimer = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      listeners.forEach(listener => listener.dispose());
      resolve(value);
    };
    const listeners = [
      window.onDidEndTerminalShellExecution(event => {
        if (ignoreExecution && event.execution && event.execution === ignoreExecution) return;
        if (event.execution === execution || (event.terminal && event.terminal === terminal)) {
          finish({ exitCode: event.exitCode, mismatched: event.execution !== execution });
        }
      }),
      window.onDidCloseTerminal(closed => { if (closed === terminal) finish({ closed: true }); }),
    ];
    if (streamDone && typeof streamDone.then === 'function') {
      void streamDone.then(() => {
        if (settled) return;
        graceTimer = setTimeout(() => finish({ exitCode: undefined, streamEnded: true }), streamGraceMs);
      });
    }
    const timer = setTimeout(() => finish({ timedOut: true }), timeout);
  });
}

// Reads what a command prints, keeping the last `limit` characters.
// onText receives the kept text after every chunk; returning false (or calling
// stop()) exits the stream loop immediately and frees the kept buffer.
function collectOutput(execution, limit, onText = () => {}) {
  let text = '';
  let stopped = false;
  let iterator = null;
  let closed = false;
  let wakeStop = null;
  const stopSignal = new Promise(resolve => { wakeStop = resolve; });
  const closeIterator = () => {
    if (closed || !iterator) return;
    closed = true;
    const current = iterator;
    iterator = null;
    if (typeof current.return === 'function') {
      try {
        const res = current.return();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {}
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    text = '';
    closeIterator();
    wakeStop?.({ done: true });
  };
  const done = (async () => {
    try {
      const iterable = execution.read();
      iterator = iterable?.[Symbol.asyncIterator]?.() || null;
      if (!iterator) return;
      while (!stopped) {
        const current = iterator;
        if (!current) break;
        const next = await Promise.race([current.next(), stopSignal]);
        if (!next || next.done || stopped) break;
        text = (text + next.value).slice(-limit);
        if (onText(text) === false || stopped) {
          stopped = true;
          break;
        }
      }
    } catch {} finally {
      if (stopped) closeIterator();
      else iterator = null;
    }
  })();
  return { done, text: () => text, stop };
}

module.exports = { stripAnsi, quoteArg, commandLine, sameDirectory, waitForShellIntegration, waitForEnd, collectOutput, SHELL_INTEGRATION_WAIT_MS };
