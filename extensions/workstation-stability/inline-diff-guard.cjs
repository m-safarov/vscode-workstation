'use strict';

// Antigravity 2.7.0 registers antigravity.inlineDiff.undo / .redo only while
// InlineDiffManager is alive. When inline diffs are disabled (for example via
// "Use Side-by-Side" after the Auto Save notice), InlineDiffManager.dispose()
// clears antigravity.hasActiveDiff and unregisters both commands, but leaves
// antigravity.inlineDiffCanUndo / .inlineDiffCanRedo stuck true. Pressing
// Ctrl+Z then hits the built-in binding and throws "command not found".
// This guard clears only stale context flags whose command is not registered,
// so native inlineDiff undo/redo keeps working whenever inline diff is active.
const GUARDED_COMMANDS = [
  ['antigravity.inlineDiff.undo', 'antigravity.inlineDiffCanUndo'],
  ['antigravity.inlineDiff.redo', 'antigravity.inlineDiffCanRedo'],
];

const COMMAND_ABSENT_TTL_MS = 10000;

async function clearStaleInlineDiffUndo(vscode, output, options = {}) {
  if (!vscode?.commands?.getCommands || !vscode?.commands?.executeCommand) {
    return { skipped: 'commands API unavailable', cleared: [], allAbsent: false };
  }
  const available = options.assumeAllAbsent ? new Set() : new Set(await vscode.commands.getCommands(true));
  const cleared = [];
  for (const [command, contextKey] of GUARDED_COMMANDS) {
    if (available.has(command)) continue;
    await vscode.commands.executeCommand('setContext', contextKey, false);
    cleared.push(contextKey);
  }
  if (cleared.length && output?.appendLine && !options.quiet) {
    output.appendLine('Inline diff undo guard cleared stale context keys: ' + cleared.join(', '));
  }
  return { cleared, allAbsent: cleared.length === GUARDED_COMMANDS.length };
}

function isInlineDiffDisabled(vscode) {
  try {
    return vscode?.workspace?.getConfiguration?.('antigravity')?.get?.('enableInlineDiff') === false;
  } catch {
    return false;
  }
}

function watchInlineDiffUndo(vscode, context, output) {
  let disposed = false;
  let running = null;
  let rerun = false;
  let rerunForce = false;
  let commandsAbsentUntil = 0;
  const timers = new Set();

  async function sync(forceCheck = true) {
    if (disposed) return;
    if (running) {
      rerun = true;
      rerunForce = rerunForce || forceCheck;
      return running;
    }
    const assumeAllAbsent = !forceCheck && Date.now() < commandsAbsentUntil;
    running = clearStaleInlineDiffUndo(vscode, output, { assumeAllAbsent, quiet: assumeAllAbsent }).then(result => {
      if (!assumeAllAbsent) {
        commandsAbsentUntil = result?.allAbsent ? Date.now() + COMMAND_ABSENT_TTL_MS : 0;
      }
      return result;
    }).catch(error => {
      commandsAbsentUntil = 0;
      if (!disposed && output?.appendLine) {
        output.appendLine('Inline diff undo guard error: ' + (error?.message || String(error)));
      }
      return { cleared: [], error: error?.message || String(error) };
    });
    try {
      return await running;
    } finally {
      running = null;
      if (rerun && !disposed) {
        const nextForce = rerunForce;
        rerun = false;
        rerunForce = false;
        void sync(nextForce);
      }
    }
  }

  function schedule(delay, forceCheck = true) {
    if (disposed) return;
    const handle = setTimeout(() => {
      timers.delete(handle);
      void sync(forceCheck);
    }, delay);
    timers.add(handle);
  }

  // DeferredRendererSwitch disposes InlineDiffManager asynchronously after
  // enableInlineDiff flips to false or active diffs finish, so re-check once
  // right away and again shortly after.
  if (vscode?.workspace?.onDidChangeConfiguration) {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event?.affectsConfiguration && !event.affectsConfiguration('antigravity.enableInlineDiff')) return;
      commandsAbsentUntil = 0;
      void sync(true);
      schedule(300, true);
      schedule(1500, true);
    }));
  }

  if (vscode?.extensions?.onDidChange) {
    context.subscriptions.push(vscode.extensions.onDidChange(() => {
      commandsAbsentUntil = 0;
    }));
  }

  if (vscode?.window?.onDidChangeActiveTextEditor) {
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => {
      if (isInlineDiffDisabled(vscode)) void sync(false);
    }));
  }

  context.subscriptions.push({
    dispose() {
      disposed = true;
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
    },
  });

  void sync(true).then(result => {
    if (!disposed && (isInlineDiffDisabled(vscode) || !result?.allAbsent)) {
      schedule(1500, true);
    }
  });
  return { sync: () => sync(true) };
}

module.exports = { GUARDED_COMMANDS, clearStaleInlineDiffUndo, watchInlineDiffUndo };
