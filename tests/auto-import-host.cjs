'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

function stage(root, workspace, userData) {
  const fixture = path.join(root, 'tests/ide-profile/fixture');
  for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(fixture, name), path.join(workspace, name));
  const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  execFileSync(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: workspace, windowsHide: true, timeout: 120000, stdio: 'inherit' });
  fs.writeFileSync(path.join(workspace, 'tsconfig.json'), JSON.stringify({ compilerOptions:
    { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve', allowJs: true, checkJs: true } }));
  fs.writeFileSync(path.join(workspace, 'utilities.ts'), 'export function makeWidget() { return 42; }\n');
  fs.writeFileSync(path.join(workspace, 'formatInvoice.js'), 'export default function formatInvoice() { return 42; }\n');
  for (const name of ['schema.tsx', 'component.jsx', 'named.ts', 'default.js', 'globals.ts', 'missing.tsx', 'node.mjs']) {
    fs.writeFileSync(path.join(workspace, name), 'export {};\n');
  }
  fs.writeFileSync(path.join(userData, 'User/settings.json'), JSON.stringify({
    ...require('../config/settings.json'), 'update.mode': 'none', 'extensions.autoUpdate': 'off', 'typescript.tsserver.log': 'verbose',
  }));
  fs.copyFileSync(path.join(root, 'config/keybindings.json'), path.join(userData, 'User/keybindings.json'));
}

async function run() {
  const vscode = require('vscode');
  const { rendererConnection, waitFor } = require('./calm-typescript-editor.cjs');
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const checks = [];
  const keyboard = await rendererConnection();
  const importsZod = text => /^import\s+(?:z|\{\s*z\s*\}|\*\s+as\s+z)\s+from\s*['"]zod['"]/m.test(text);
  const rows = ".suggest-widget.visible .monaco-list-row";
  const report = (message) => { checks.push(message); console.log('[auto-imports] ' + message); };
  async function missingImportActions(document, range) {
    try { return await vscode.commands.executeCommand('vscode.executeCodeActionProvider', document.uri, range, 'quickfix', 20); }
    catch (error) {
      if (error?.name !== 'Canceled') throw error;
      return [];
    }
  }
  async function open(name, line, cursorColumn = line.length) {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, name));
    const editor = await vscode.window.showTextDocument(document);
    const text = 'export {};\n' + line + '\n// next line';
    await editor.edit(edit => edit.replace(new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text));
    editor.selection = new vscode.Selection(1, cursorColumn, 1, cursorColumn);
    await vscode.commands.executeCommand('hideSuggestWidget');
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    return document;
  }
  async function accept(label, expectedDetail) {
    const labelJS = JSON.stringify(label);
    await keyboard.pressKey(' ', 'Space', 32, 2);
    const visible = () => keyboard.evaluate(`Array.from(document.querySelectorAll('${rows} .label-name')).map(e => e.textContent)`);
    try { await waitFor(async () => (await visible()).includes(label), 'Ctrl+Space offers ' + label); }
    catch (error) { throw new Error(error.message + '. Visible: ' + JSON.stringify(await visible())); }
    const focused = () => keyboard.evaluate(`document.querySelector('${rows}.focused .label-name')?.textContent === ${labelJS}
      && document.querySelector('${rows}.focused')?.textContent.includes(${JSON.stringify(expectedDetail || '')})`);
    for (let index = 0; index < 35 && !await focused(); index++) {
      await vscode.commands.executeCommand('selectNextSuggestion');
    }
    assert.ok(await focused(), 'Focused actual suggestion: ' + label);
    if (label === 'z' && process.env.WORKSTATION_PROFILE_RESULT) {
      await keyboard.screenshot(process.env.WORKSTATION_PROFILE_RESULT.replace(/\.json$/i, '') + '-zod.png');
    }
    await keyboard.pressKey('Enter', 'Enter', 13);
  }
  try {
    await vscode.extensions.getExtension('vscode.typescript-language-features').activate();
    const stability = vscode.extensions.getExtension('workstation.stability-helper');
    assert.ok(stability, 'workstation.stability-helper is installed for auto-import checks');
    await stability.activate();
    for (const [name, prefix, symbol, source] of [
      ['schema.tsx', 'z', 'z', 'zod'],
      ['component.jsx', 'useSta', 'useState', 'react'],
      ['named.ts', 'makeWid', 'makeWidget', './utilities'],
      ['default.js', 'formatInvo', 'formatInvoice', './formatInvoice'],
    ]) {
      const line = 'export const value = ' + prefix;
      const document = await open(name, line);
      const position = new vscode.Position(1, line.length);
      let observed;
      try { await waitFor(async () => {
        const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', document.uri, position);
        observed = list?.items.filter(item => (item.label?.label || item.label).toLowerCase().startsWith(prefix.toLowerCase())).slice(0, 8).map(item => item.label);
        return list?.items.some(item => (item.label?.label || item.label) === symbol);
      }, 'TypeScript indexes ' + symbol); } catch (error) {
        const fixes = await missingImportActions(document, new vscode.Range(1, line.length - prefix.length, 1, line.length));
        throw new Error(error.message + ': ' + JSON.stringify({ observed, actions: fixes?.map(f => [f.title, f.command?.command]),
          diagnostics: vscode.languages.getDiagnostics(document.uri).map(d => d.message) }));
      }
      await accept(symbol);
      try {
        await waitFor(() => document.getText().split(/\r?\n/).some(text => text.startsWith('import ') &&
          text.includes(symbol) && (text.includes('"' + source + '"') || text.includes("'" + source + "'"))),
        'Enter inserts import for ' + symbol, 8000);
      } catch (error) { throw new Error(error.message + ': ' + JSON.stringify(document.getText())); }
      assert.ok(document.getText().replaceAll('\r', '').includes('export const value = ' + symbol + '\n// next line'),
        'Enter accepted the suggestion without inserting a newline: ' + JSON.stringify(document.getText()));
      report(name + ': Ctrl+Space and Enter imported ' + symbol + ' from ' + source);
    }
    const global = await open('globals.ts', 'export const value = conso');
    await accept('console');
    assert.equal(global.getText().replaceAll('\r', '').trimEnd(), 'export {};\nexport const value = console\n// next line');
    await vscode.commands.executeCommand('hideSuggestWidget');
    await keyboard.pressKey('Enter', 'Enter', 13);
    await waitFor(() => /console\r?\n\s*\r?\n\/\/ next line/.test(global.getText()), 'ordinary Enter inserts newline');
    report('Global console stays in scope, ordinary Enter inserts a newline');
    const nodeDoc = await open('node.mjs', 'log');
    await keyboard.pressKey(' ', 'Space', 32, 2);
    const focusedLabel = () => keyboard.evaluate(`document.querySelector('${rows}.focused .label-name')?.textContent`);
    const visibleLabels = () => keyboard.evaluate(`Array.from(document.querySelectorAll('${rows} .label-name')).map(e => e.textContent)`);
    try { await waitFor(async () => await focusedLabel() === 'log', 'log snippet ranks #1 in node.mjs'); }
    catch (error) { throw new Error(error.message + '. Focused: ' + await focusedLabel() + ', Visible: ' + JSON.stringify(await visibleLabels())); }
    const shownForLog = await visibleLabels();
    assert.equal(shownForLog.includes('FinalizationRegistry'), false, 'mid-word DOM symbol FinalizationRegistry must not appear for log: ' + JSON.stringify(shownForLog));
    assert.equal(shownForLog.includes('HTMLOptGroupElement'), false, 'mid-word DOM symbol HTMLOptGroupElement must not appear for log: ' + JSON.stringify(shownForLog));
    await keyboard.pressKey('Enter', 'Enter', 13);
    await waitFor(() => nodeDoc.getText().includes('console.log('), 'Enter expands log snippet to console.log()');
    await vscode.commands.executeCommand('leaveSnippet');
    await vscode.commands.executeCommand('hideSuggestWidget');
    report('node.mjs: log snippet ranks #1 without mid-word DOM noise and Enter expands console.log()');
    const pbkdfCol = 'pbkdf2Sync'.length;
    const pbkdfDoc = await open('node.mjs', 'pbkdf2Sync("secret", "salt", 1_000_000, 64, "sha512")', pbkdfCol);
    await waitFor(async () => {
      const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', pbkdfDoc.uri, new vscode.Position(1, pbkdfCol));
      return list?.items.some(item => (item.label?.label || item.label) === 'pbkdf2Sync');
    }, 'Node.js completion provider indexes pbkdf2Sync');
    await accept('pbkdf2Sync', 'node:crypto');
    await waitFor(() => /^import\s*\{\s*pbkdf2Sync\s*\}\s*from\s*["']node:crypto["']/m.test(pbkdfDoc.getText()),
      'Enter inserts node:crypto import for pbkdf2Sync', 8000);
    assert.ok(pbkdfDoc.getText().includes('pbkdf2Sync("secret", "salt", 1_000_000, 64, "sha512")'),
      'Existing pbkdf2Sync call remains intact after auto-import');
    report('node.mjs: Ctrl+Space and Enter auto-imported pbkdf2Sync from node:crypto');
    const missing = await open('missing.tsx', 'export const schema = z.object({})');
    await waitFor(() => vscode.languages.getDiagnostics(missing.uri).some(item =>
      (item.code?.value || item.code) === 2304), 'TypeScript flags unresolved z');
    const offset = missing.getText().indexOf('z.object');
    let action;
    await waitFor(async () => {
      const fixes = await missingImportActions(missing, new vscode.Range(missing.positionAt(offset), missing.positionAt(offset + 1)));
      action = fixes?.find(fix => fix.title.includes('zod') && !fix.title.includes('zod/'));
      return Boolean(action);
    }, 'native missing-import code action for zod');
    if (action.edit) assert.equal(await vscode.workspace.applyEdit(action.edit), true);
    if (action.command) await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments || []));
    await waitFor(() => importsZod(missing.getText()), 'Quick Fix adds the missing import');
    report('Quick Fix imports z from zod in a completed z.object expression');
    await open('missing.tsx', 'export const schema = z.object');
    await waitFor(() => vscode.languages.getDiagnostics(missing.uri).some(item =>
      (item.code?.value ?? item.code) === 2304), 'unresolved receiver is diagnosed in the member expression');
    await accept('object', 'zod');
    await waitFor(() => importsZod(missing.getText()), 'member suggestion inserts the receiver import');
    assert.ok(missing.getText().replaceAll('\r', '').includes('export const schema = z.object\n// next line'));
    report('Ctrl+Space after z.object imports its receiver and keeps the member expression');
    fs.writeFileSync(process.env.WORKSTATION_EDITOR_RESULT, JSON.stringify({ passed: true, editor: vscode.version, checks }, null, 2));
  } finally { keyboard.close(); }
}

module.exports = { stage, run };
