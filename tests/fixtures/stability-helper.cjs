const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'stability-helper-test-'));
process.on('exit', () => fs.rmSync(storage, { recursive: true, force: true }));
const extensionPath = path.resolve(__dirname, '../../extensions/workstation-stability');
const checks = [];
const processes = [];
const executed = [];
let warningCount = 0;
const notices = {};
function load(tabs = []) {
  const registered = new Map();
  const secretStore = new Map();
  const context = { extensionPath, globalStorageUri: { fsPath: storage }, subscriptions: [], secrets: {
    async get(key) { return secretStore.get(key); },
    async store(key, value) { secretStore.set(key, value); },
    async delete(key) { secretStore.delete(key); },
  }, globalState: {
    get(key, fallback) { return notices[key] ?? fallback; },
    async update(key, value) { notices[key] = value; },
  } };
  const vscode = {
    workspace: { getConfiguration() { return { get(_key, fallback) { return fallback; } }; } },
    languages: { registerCompletionItemProvider() { return { dispose() {} }; } },
    window: {
      tabGroups: { all: [{tabs}], async close(closing, preserveFocus) {
        assert.equal(preserveFocus, true);
        executed.push({closeLabels: closing.map(tab=>tab.label)});
        return true;
      } },
      createOutputChannel() { return { appendLine() {}, show() {}, dispose() {} }; },
      async showWarningMessage() { warningCount++; },
      async showInformationMessage() { throw new Error('No file should be repaired in this integration fixture'); },
    },
    extensions: { getExtension() { return { extensionPath }; }, onDidChange() { return { dispose() {} }; } },
    commands: {
      registerCommand(name, callback) { registered.set(name, callback); return { dispose() {} }; },
      async executeCommand(command) { executed.push(command); },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(extensionPath, 'extension.js'), 'utf8'), {
    module, process,
    // The activation startup scan runs on a 700ms wall-clock timer; commands under test trigger their own scans.
    setTimeout(fn, delay) { return { fn, delay }; },
    clearTimeout() {},
    require(name) {
      if (name === 'vscode') return vscode;
      if (name === 'node:os') return { ...require('node:os'), homedir: () => storage };
      if (name === './profile.cjs') return { watchEditorProfile(api, ctx, output) {
        require(path.join(extensionPath, 'profile.cjs')).watchEditorProfile(api, ctx, output, { file: path.join(storage, 'profile', 'editor-profile.json') });
      } };
      if (name === './questions.cjs') return require(path.join(extensionPath, 'questions.cjs'));
      if (name === './import-suggestions.cjs') return require(path.join(extensionPath, 'import-suggestions.cjs'));
      if (name === './ai-assistant.cjs') return require(path.join(extensionPath, 'ai-assistant.cjs'));
      if (name === './inline-diff-guard.cjs') return { watchInlineDiffUndo() {} };
      if (name === './google-chat.cjs') return require(path.join(extensionPath, 'google-chat.cjs'));
      if (name === 'node:child_process') return { execFile(executable, args, options, callback) {
        const child = { executable, args, options, callback, killed: false, kill() { this.killed = true; } };
        processes.push(child);
        return child;
      } };
      return require(name);
    },
  });
  module.exports.activate(context);
  return { context, registered, dispose() { for (const item of context.subscriptions) item.dispose(); } };
}
function pass(name) { checks.push({ name, result: 'PASS' }); }
(async () => {
  const first = load();
  assert.deepEqual([...first.registered.keys()].sort(), ['workstationStability.applySettings', 'workstationStability.configureAiApiKey', 'workstationStability.generateText',
    'workstationStability.inspectConflicts', 'workstationStability.openConflict', 'workstationStability.openGoogleChat', 'workstationStability.questions', 'workstationStability.reconnectMcp', 'workstationStability.testAiConnection']);
  const declared = require(path.join(extensionPath, 'package.json')).contributes.commands.map(item => item.command);
  for (const command of declared) assert.ok(first.registered.has(command), command + ' is declared and registered');
  pass('Only live commands are registered: no extension repair or status scan');
  assert.equal(processes.length, 0); pass('Activation starts no background process without a pending setup request');
  assert.equal(fs.existsSync(path.join(storage, 'maintenance.lock')), false); pass('No global maintenance lock is created');
  await first.registered.get('workstationStability.reconnectMcp')();
  assert.deepEqual(executed, ['workbench.action.reloadWindow']); pass('Manual MCP command forwards the verified native recovery command');
  const recovery = load([{label:'Manage MCPs',isDirty:false},{label:'Manage MCPs',isDirty:true},{label:'App.tsx',isDirty:false}]);
  executed.length = 0;
  await recovery.registered.get('workstationStability.reconnectMcp')();
  assert.deepEqual(executed,['workbench.action.reloadWindow']);
  pass('The native reload command owns tab and unsaved editor handling');
  recovery.dispose(); first.dispose();
  assert.equal(warningCount, 0);
  console.log(JSON.stringify({ passed: checks.length, checks }));
})().catch(error => { console.error(error); process.exitCode = 1; });
