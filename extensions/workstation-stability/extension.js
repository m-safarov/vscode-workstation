'use strict';
const vscode = require('vscode');

function activate(context) {
  const output = vscode.window.createOutputChannel('Workstation Stability');
  context.subscriptions.push(output);
  require('./questions.cjs').registerQuestions(vscode, context);
  require('./import-suggestions.cjs').registerImportSuggestions(vscode, context);
  require('./ai-assistant.cjs').registerAiCommands(vscode, context, output);
  require('./profile.cjs').watchEditorProfile(vscode, context, output);
  require('./inline-diff-guard.cjs').watchInlineDiffUndo(vscode, context, output);
  require('./google-chat.cjs').registerGoogleChat(vscode, context, output);
  context.subscriptions.push(vscode.commands.registerCommand('workstationStability.reconnectMcp', () =>
    vscode.commands.executeCommand('workbench.action.reloadWindow')));
}

module.exports = { activate };
