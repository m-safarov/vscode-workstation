'use strict';

const EXTENSION_ID = 'google.google-antigravity';
const VIEW_ID = 'antigravity.panel';
const DESTINATION_ID = 'workbench.view.extension.workstation-google-chat';

function registerGoogleChat(vscode, context, output) {
  async function openGoogleChat(restoreEditorFocus) {
    const contribution = vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON?.contributes?.views;
    if (!Object.values(contribution || {}).flat().some(view => view.id === VIEW_ID)) return false;

    const editor = restoreEditorFocus && vscode.window.activeTextEditor;
    try {
      await vscode.commands.executeCommand('vscode.moveViews', { viewIds: [VIEW_ID], destinationId: DESTINATION_ID });
      if (editor && vscode.window.activeTextEditor === editor) {
        await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      }
      return true;
    } catch (error) {
      output.appendLine(`Could not open Google Chat in the Secondary Side Bar: ${error.message}`);
      return false;
    }
  }

  context.subscriptions.push(vscode.commands.registerCommand('workstationStability.openGoogleChat', async () => {
    if (!await openGoogleChat(false)) {
      void vscode.window.showInformationMessage('Google Chat is unavailable. Check that the official Google Antigravity extension is installed and enabled.');
    }
  }));
  if (vscode.workspace.getConfiguration('workstationStability.googleChat').get('openOnStartup', true)) {
    return openGoogleChat(true);
  }
}

module.exports = { registerGoogleChat };
