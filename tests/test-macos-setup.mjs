import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const { run, macPaths, parseArgs } = require('../scripts/macos-setup.cjs');

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function fixture(t, { version = '1.149.0', quality = 'stable', portable = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-macos-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = path.join(home, 'Applications', 'Visual Studio Code.app');
  const appRoot = path.join(app, 'Contents', 'Resources', 'app');
  put(path.join(appRoot, 'product.json'), JSON.stringify({ nameShort: 'Code', applicationName: 'code', dataFolderName: '.vscode', quality }));
  put(path.join(appRoot, 'package.json'), JSON.stringify({ version }));
  put(path.join(appRoot, 'bin/code'), '#!/bin/sh\n');
  const workbench = path.join(appRoot, 'out/vs/code/electron-browser/workbench/workbench.html');
  put(workbench, '<html></html>');
  const portableRoot = path.join(path.dirname(app), 'code-portable-data');
  const user = portable ? path.join(portableRoot, 'user-data/User') : path.join(home, 'Library/Application Support/Code/User');
  const cliData = portable ? portableRoot : path.join(home, '.vscode');
  const workstation = path.join(home, '.vscode-workstation');
  const config = path.join(workstation, 'config');
  put(path.join(user, 'settings.json'), '{\n  // personal\n  "workbench.colorTheme": "Monokai",\n  "my.personal": 7,\n  "files.autoSave": "off",\n  "editor.fontLigatures": false,\n  "typescript.preferences.jsxAttributeCompletionStyle": "braces",\n  "editor.tabSize": 8,\n  "jellyCursor.workbenchHtmlPath": "/old/workbench.html"\n}');
  put(path.join(user, 'keybindings.json'), '[{"key":"ctrl+k","command":"my.command"}]');
  put(path.join(user, 'snippets/mine.code-snippets'), '{}');
  put(path.join(user, 'workspaceStorage/test/chatSessions/test.json'), 'test conversation');
  put(path.join(user, 'globalStorage/state.vscdb'), 'test local state');
  put(path.join(cliData, 'argv.json'), '{"locale":"en"}');
  put(path.join(cliData, 'extensions/foreign.extension/package.json'), '{}');
  put(path.join(config, 'skills/my-skill/SKILL.md'), 'personal skill');
  put(path.join(user, 'mcp.json'), JSON.stringify({ inputs: [{ id: 'mine', type: 'promptString' }], servers: {
    mine: { command: 'mine', env: { TOKEN: 'synthetic' } },
    gsd: { command: 'node', args: [config + '/mcp-runtime/node_modules/@opengsd/gsd-core/bin/mcp.js'] },
    'sequential-thinking': { command: 'node', args: [config + '/mcp-runtime/node_modules/@modelcontextprotocol/server-sequential-thinking/dist/index.js'] },
    'chrome-devtools-mcp': { command: 'outdated', env: { PERSONAL_TOKEN: 'synthetic-personal' }, disabled: true },
  } }));
  put(path.join(home, 'projects/shop/.vscode/settings.json'), '{"project":true}');
  put(path.join(home, 'Library/Application Support/Code - Insiders/User/settings.json'), '{"separate":true}');
  put(path.join(home, '.config/gh/hosts.yml'), 'synthetic saved GitHub CLI login');
  return { home, app, user, cliData, workstation, config, workbench };
}
const options = ({ home, app }, mode) => ({ home, app, mode, node: '/opt/homebrew/bin/node', totalMemoryBytes: 16 * 1024 ** 3, log() {} });

test('macOS mode 2 applies the shared profile and keeps personal settings, shortcuts and MCP credentials', t => {
  const f = fixture(t);
  const result = run(options(f, '2'));
  const settings = read(path.join(f.user, 'settings.json'));
  const managed = read(path.join(repoRoot, 'config/settings.json'));
  assert.equal(settings['workbench.colorTheme'], 'Monokai');
  assert.equal(settings['my.personal'], 7);
  assert.equal(settings['files.autoSave'], 'afterDelay');
  assert.equal(settings['files.autoSaveDelay'], 1000);
  assert.equal(settings['editor.inlineSuggest.enabled'], false);
  assert.equal(settings['editor.fontLigatures'], managed['editor.fontLigatures']);
  assert.equal(settings['typescript.tsserver.maxTsServerMemory'], 4096);
  assert.equal(settings['typescript.preferences.jsxAttributeCompletionStyle'], managed['typescript.preferences.jsxAttributeCompletionStyle']);
  assert.equal(settings['editor.tabSize'], managed['editor.tabSize']);
  assert.ok(!Object.keys(settings).some(key => key.startsWith('jellyCursor.')));
  for (const key of ['terminal.integrated.profiles.windows', 'terminal.integrated.defaultProfile.windows', 'chat.tools.terminal.autoApprove', 'security.workspace.trust.untrustedFiles']) {
    assert.equal(Object.hasOwn(settings, key), false, key + ' is not written on macOS');
  }
  assert.equal(settings['editor.autoClosingBrackets'], 'always');
  for (const language of ['[javascript]', '[typescriptreact]']) assert.equal(settings[language]['editor.defaultFormatter'], 'esbenp.prettier-vscode');
  const bindings = read(path.join(f.user, 'keybindings.json'));
  assert.ok(bindings.some(binding => binding.command === 'my.command'));
  assert.ok(read(path.join(repoRoot, 'config/keybindings.json')).every(binding => bindings.some(item => JSON.stringify(item) === JSON.stringify(binding))));
  assert.equal(read(path.join(f.cliData, 'argv.json')).locale, 'en');
  assert.equal(fs.readFileSync(path.join(f.workstation, 'WORKSTATION.md'), 'utf8'), fs.readFileSync(path.join(repoRoot, 'rules/WORKSTATION.template.md'), 'utf8'));
  for (const skill of read(path.join(repoRoot, 'config/skill-inventory.json')).skills) {
    assert.ok(fs.existsSync(path.join(f.config, 'skills', skill, 'SKILL.md')), skill);
  }
  assert.ok(fs.existsSync(path.join(f.config, 'skills/my-skill/SKILL.md')));
  assert.ok(fs.existsSync(path.join(f.config, 'rules/workstation-unified-design.md')));
  assert.ok(fs.existsSync(path.join(f.config, 'workstation-unified/guides/design.md')));
  assert.ok(fs.existsSync(path.join(f.config, 'mcp-runtime/package-lock.json')));
  assert.equal(fs.existsSync(path.join(f.workstation, 'scripts/macos-setup.cjs')), false);
  const mcp = read(path.join(f.user, 'mcp.json'));
  assert.deepEqual(Object.keys(mcp.servers).sort(), ['chrome-devtools-mcp', 'mine', 'workstation-github-mcp']);
  assert.equal(mcp.servers.mine.env.TOKEN, 'synthetic');
  assert.equal(mcp.servers['chrome-devtools-mcp'].command, '/opt/homebrew/bin/node');
  assert.equal(mcp.servers['chrome-devtools-mcp'].env.PERSONAL_TOKEN, 'synthetic-personal');
  assert.equal(mcp.servers['chrome-devtools-mcp'].disabled, true);
  assert.equal(mcp.servers['chrome-devtools-mcp'].args[0], f.home.replace(/\\/g, '/') + '/.vscode-workstation/config/mcp-runtime/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js');
  assert.deepEqual(mcp.inputs, [{ id: 'mine', type: 'promptString' }]);
  const profile = read(path.join(f.config, 'workstation-setup/editor-profile.json'));
  assert.equal(profile.schema, 1);
  assert.match(profile.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(profile.onboardTheme, false);
  assert.equal(profile.locale, 'en');
  assert.equal(profile.settings['files.autoSave'], 'afterDelay');
  assert.ok(result.backup && fs.existsSync(path.join(result.backup, 'settings.json')));
  assert.equal(result.resetBackup, null);
  assert.equal(result.cli, path.join(f.app, 'Contents/Resources/app/bin/code'));
  for (const file of ['snippets/mine.code-snippets', 'workspaceStorage/test/chatSessions/test.json', 'globalStorage/state.vscdb']) {
    assert.ok(fs.existsSync(path.join(f.user, file)), file);
  }
  assert.equal(fs.readFileSync(path.join(f.home, 'projects/shop/.vscode/settings.json'), 'utf8'), '{"project":true}');
  assert.equal(fs.readFileSync(f.workbench, 'utf8'), '<html></html>');
  const again = run(options(f, '2'));
  assert.deepEqual(again.written, []);
  assert.equal(again.payload.changed, 0);
  assert.equal(again.backup, null);
});

for (const portable of [false, true]) {
  test(`macOS mode 1 archives the ${portable ? 'portable' : 'standard'} VS Code profile and writes a fresh profile`, t => {
    const f = fixture(t, { portable });
    const result = run(options(f, '1'));
    assert.ok(result.resetBackup.startsWith(path.join(f.workstation, 'backups/full-reset-')));
    const settings = read(path.join(f.user, 'settings.json'));
    assert.equal(Object.hasOwn(settings, 'my.personal'), false);
    assert.equal(settings['workbench.colorTheme'], read(path.join(repoRoot, 'config/settings.json'))['workbench.colorTheme']);
    assert.equal(read(path.join(f.user, 'keybindings.json')).some(binding => binding.command === 'my.command'), false);
    assert.equal(read(path.join(f.cliData, 'argv.json')).locale, 'ru');
    assert.equal(read(path.join(f.config, 'workstation-setup/editor-profile.json')).onboardTheme, true);
    assert.equal(fs.existsSync(path.join(f.config, 'skills/my-skill')), false);
    assert.deepEqual(Object.keys(read(path.join(f.user, 'mcp.json')).servers).sort(), ['chrome-devtools-mcp', 'workstation-github-mcp']);
    const archived = path.join(result.resetBackup, portable ? 'portable/user-data/User' : 'appdata/Code/User');
    assert.equal(fs.readFileSync(path.join(archived, 'workspaceStorage/test/chatSessions/test.json'), 'utf8'), 'test conversation');
    assert.equal(fs.readFileSync(path.join(archived, 'globalStorage/state.vscdb'), 'utf8'), 'test local state');
    assert.ok(fs.existsSync(path.join(archived, 'snippets/mine.code-snippets')));
    assert.equal(fs.existsSync(path.join(f.user, 'snippets')), false);
    assert.equal(fs.readFileSync(path.join(result.resetBackup, 'workstation/config/skills/my-skill/SKILL.md'), 'utf8'), 'personal skill');
    assert.equal(read(path.join(result.resetBackup, 'manifest.json')).state, 'complete');
    assert.equal(fs.readFileSync(path.join(f.home, 'projects/shop/.vscode/settings.json'), 'utf8'), '{"project":true}');
    assert.equal(fs.readFileSync(path.join(f.home, 'Library/Application Support/Code - Insiders/User/settings.json'), 'utf8'), '{"separate":true}');
    assert.equal(fs.readFileSync(path.join(f.home, '.config/gh/hosts.yml'), 'utf8'), 'synthetic saved GitHub CLI login');
  });
}

test('macOS accepts later Stable versions as unverified and honors the optional strict baseline', t => {
  const f = fixture(t, { version: '1.200.0' });
  const before = fs.readFileSync(path.join(f.user, 'settings.json'), 'utf8');
  assert.throws(() => run({ ...options(f, '1'), strictVersion: true }), /baseline is VS Code 1\.149\.0.*1\.200\.0.*No changes made/);
  assert.equal(fs.readFileSync(path.join(f.user, 'settings.json'), 'utf8'), before);
  assert.ok(fs.existsSync(path.join(f.user, 'workspaceStorage/test/chatSessions/test.json')));
  const accepted = run({ ...options(f, '2'), strictVersion: true, allowOtherVersion: true });
  assert.equal(accepted.ideVersion, '1.200.0');
  assert.equal(accepted.ideVersionTier, 'unverified');
  assert.equal(macPaths(f.home, f.app).version, '1.200.0');
  assert.deepEqual(parseArgs(['--app', f.app, '--mode', '2', '--node', '/opt/homebrew/bin/node', '--strict-version', '--no-launch']), {
    app: f.app, mode: '2', node: '/opt/homebrew/bin/node', strictVersion: true,
  });
});

test('macOS refuses to reset with an Insiders bundle or incomplete source', t => {
  const invalidApp = fixture(t, { quality: 'insider' });
  assert.throws(() => run(options(invalidApp, '1')), /VS Code Stable|Visual Studio Code Stable/);
  assert.ok(fs.existsSync(path.join(invalidApp.user, 'workspaceStorage/test/chatSessions/test.json')));
  const f = fixture(t);
  const before = fs.readFileSync(path.join(f.user, 'settings.json'));
  assert.throws(() => run({ ...options(f, '1'), repoRoot: path.join(f.home, 'incomplete-workstation') }), /ENOENT|source is incomplete/);
  assert.deepEqual(fs.readFileSync(path.join(f.user, 'settings.json')), before);
  assert.equal(fs.existsSync(path.join(f.workstation, 'backups')), false);
});

test('macOS update protects a malformed MCP file and keeps the existing profile', t => {
  const f = fixture(t);
  const malformed = '{"servers":[]}';
  put(path.join(f.user, 'mcp.json'), malformed);
  const before = fs.readFileSync(path.join(f.user, 'settings.json'));
  assert.throws(() => run(options(f, '2')), /Invalid MCP servers/);
  assert.deepEqual(fs.readFileSync(path.join(f.user, 'settings.json')), before);
  assert.equal(fs.readFileSync(path.join(f.user, 'mcp.json'), 'utf8'), malformed);
  assert.equal(fs.existsSync(path.join(f.workstation, 'backups')), false);
});
