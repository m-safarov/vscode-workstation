'use strict';

// The native TS provider completes an identifier at its own cursor position. After
// "unknown.member" its import is a Quick Fix on the receiver, not a member completion.
function registerImportSuggestions(vscode, context) {
  const languages = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact'];
  const memberChain = /^(?:\s*\??\.\s*[$\p{ID_Continue}\u200c\u200d]*)+$/u;
  context.subscriptions.push(vscode.languages.registerCompletionItemProvider(languages, {
    async provideCompletionItems(document, position, token) {
      const line = document.lineAt(position.line).text;
      const diagnostic = vscode.languages.getDiagnostics(document.uri).find(entry => {
        const code = entry.code?.value ?? entry.code;
        const end = entry.range.end;
        return (code === 2304 || code === 2552) && entry.source === 'ts' &&
          end.line === position.line && end.character < position.character &&
          memberChain.test(line.slice(end.character, position.character));
      });
      if (!diagnostic) return;
      const section = document.languageId.startsWith('typescript') ? 'typescript' : 'javascript';
      if (!vscode.workspace.getConfiguration(section, document).get('suggest.autoImports', true)) return;
      const version = document.version;
      const fixes = await vscode.commands.executeCommand('vscode.executeCodeActionProvider',
        document.uri, diagnostic.range, vscode.CodeActionKind.QuickFix.value, 20);
      if (token.isCancellationRequested || document.version !== version) return;

      const typed = line.slice(0, position.character).match(/[$\p{ID_Continue}\u200c\u200d]+$/u)?.[0] || '';
      const range = new vscode.Range(position.translate(0, -typed.length), position);
      const items = [];
      for (const fix of fixes || []) {
        const entries = fix.edit?.entries();
        if (fix.disabled || entries?.length !== 1) continue;
        const [[uri, edits]] = entries;
        if (uri.toString() !== document.uri.toString() || !edits.length) continue;
        // Keep only native import declarations or additions to an existing named import.
        if (!edits.every(edit => {
          if (!edit.range.end.isBeforeOrEqual(diagnostic.range.start)) return false;
          if (/^\s*(?:import\b|(?:const|let|var)\s+[^;]+?=\s*require\s*\()/.test(edit.newText)) return true;
          const start = edit.range.start;
          const prefix = document.getText(new vscode.Range(new vscode.Position(Math.max(0, start.line - 30), 0), start));
          return /(?:^|\n)\s*import\s+(?:type\s+)?(?:[$\w]+\s*,\s*)?\{[^}]*$/u.test(prefix);
        })) continue;
        const item = new vscode.CompletionItem({ label: typed || document.getText(diagnostic.range), description: fix.title },
          vscode.CompletionItemKind.Reference);
        item.detail = fix.title;
        item.range = range;
        item.insertText = typed;
        item.additionalTextEdits = edits;
        items.push(item);
      }
      return items;
    },
  }));
}

module.exports = { registerImportSuggestions };
