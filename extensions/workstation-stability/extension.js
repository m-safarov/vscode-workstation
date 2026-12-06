'use strict';
const vscode = require('vscode');

function activate(context) {
  const output = vscode.window.createOutputChannel('Workstation Stability');
  context.subscriptions.push(output);
  let questionsMod;
  const loadQuestions = () => (questionsMod ||= require('./questions.cjs'));
  let aiMod;
  const loadAi = () => (aiMod ||= require('./ai-assistant.cjs'));
  context.subscriptions.push(
    vscode.commands.registerCommand('workstationStability.questions', questions => loadQuestions().runQuestionsCommand(vscode, questions)),
    vscode.commands.registerCommand('workstationStability.configureAiApiKey', () => loadAi().configureAiApiKey(vscode, context, output)),
    vscode.commands.registerCommand('workstationStability.testAiConnection', () => loadAi().testAiConnection(vscode, context, output)),
    vscode.commands.registerCommand('workstationStability.generateText', payload => loadAi().generateText(vscode, context, output, payload)),
    vscode.commands.registerCommand('workstationStability.reconnectMcp', () =>
      vscode.commands.executeCommand('workbench.action.reloadWindow'))
  );
  require('./import-suggestions.cjs').registerImportSuggestions(vscode, context);
  require('./profile.cjs').watchEditorProfile(vscode, context, output);
  require('./inline-diff-guard.cjs').watchInlineDiffUndo(vscode, context, output);
  require('./google-chat.cjs').registerGoogleChat(vscode, context, output);
}

module.exports = { activate };
