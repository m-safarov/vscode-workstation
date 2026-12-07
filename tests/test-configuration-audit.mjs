import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { scan, audit, inventoryValues, inventory } = require('../scripts/audit-configuration.cjs');

test('Configuration audit detects equivalent duplicate keys within each object, including JSONC', () => {
  const result = scan('{\n // comment\n "a": 1, "nest": {"a": [], "a": {}}, "\\u0061": 2,\n}');
  assert.deepEqual(result.duplicates, [{ path: '$["nest"]["a"]', firstLine: 3, line: 3 }, { path: '$["a"]', firstLine: 3, line: 3 }]);
  assert.deepEqual(result.empty, [{ path: '$["nest"]["a"]', type: 'array' }, { path: '$["nest"]["a"]', type: 'object' }]);
  assert.deepEqual(scan('{"a":1,"nested":{"a":2}}').duplicates, []);
  assert.throws(() => scan('{"missing":}'), /JSON/);
});

test('Inventory lists source JSON values and empty defaults without claiming runtime validation', () => {
  const report = inventory();
  assert.equal(report.files, audit().files);
  assert.equal(report.values, report.entries.length);
  assert.ok(report.values > 266);
  assert.ok(report.entries.every(entry => entry.runtimeValidation === 'NOT ASSESSED BY INVENTORY'));
  assert.ok(report.entries.some(entry => entry.file === 'config/settings.json' && entry.pointer === '/editor.tokenColorCustomizations' && entry.type === 'object' && entry.entries === 0));
  assert.ok(report.entries.some(entry => entry.file === 'config/settings.json' && entry.pointer === '/errorLens.excludeByMessage' && entry.type === 'array' && entry.entries === 0));
  assert.ok(report.entries.some(entry => entry.file === 'config/settings.json' && entry.pointer === '/editor.fontSize' && entry.type === 'number'));
  const example = inventoryValues('fixture.json', { 'a/b~c': [null, {}, []] });
  assert.deepEqual(example.map(entry => [entry.pointer, entry.type]), [['', 'object'], ['/a~1b~0c', 'array'], ['/a~1b~0c/0', 'null'], ['/a~1b~0c/1', 'object'], ['/a~1b~0c/2', 'array']]);
  const cli = JSON.parse(execFileSync(process.execPath, [require.resolve('../scripts/audit-configuration.cjs'), '--inventory'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  assert.deepEqual(cli, report);
});

test('Source configuration has no invalid JSON or duplicate keys; neutral defaults remain present', () => {
  const report = audit();
  assert.ok(report.files > 20);
  assert.deepEqual(report.invalid, []);
  assert.deepEqual(report.duplicates, []);
  for (const [file, key, type] of [
    ['config/settings.json', '$["editor.tokenColorCustomizations"]', 'object'],
    ['config/settings.json', '$["errorLens.excludeBySource"]', 'array'],
    ['config/settings.json', '$["errorLens.excludeByMessage"]', 'array'],
    ['config/mcp/active.template.json', '$["servers"]["chrome-devtools-mcp"]["env"]', 'object'],
  ]) assert.ok(report.empty.some(item => item.file === file && item.path === key && item.type === type), key);
});

test('v4.1.0 configuration ships Workspace Trust persistence, quiet Vitest/YAML defaults, crash-reporter opt-out, and untrustedWorkspaces support across all 4 local extensions', () => {
  const settings = require('../config/settings.json');
  const argv = require('../config/argv.json');
  const catalog = require('../config/extensions.json');

  assert.equal(settings['security.workspace.trust.enabled'], false);
  assert.equal(settings['security.workspace.trust.startupPrompt'], 'never');
  assert.equal(settings['security.workspace.trust.banner'], 'never');
  assert.equal(settings['security.workspace.trust.emptyWindow'], true);
  assert.equal(settings['security.workspace.trust.untrustedFiles'], 'open');

  assert.equal(settings['vitest.configSearchPatternInclude'], '**/.vitest.vscode-explicit.config.{ts,js,mjs,cjs,cts,mts}');
  for (const excluded of ['**/node_modules/**', '**/dist/**', '**/build/**', '**/out/**', '**/coverage/**', '**/.next/**', '**/.turbo/**', '**/.vercel/**']) {
    assert.ok(settings['vitest.configSearchPatternExclude'].includes(excluded), 'vitest exclude includes ' + excluded);
  }
  assert.equal(settings['vitest.disableWorkspaceWarning'], true);
  assert.equal(settings['vitest.logLevel'], 'info');
  assert.equal(settings['redhat.telemetry.enabled'], false);

  assert.equal(settings['editor.suggest.matchOnWordStartOnly'], true);
  assert.equal(settings['editor.suggest.localityBonus'], true);
  assert.equal(settings['editor.suggest.shareSuggestSelections'], true);
  assert.equal(settings['editor.suggestSelection'], 'recentlyUsedByPrefix');
  for (const selector of ['[javascript]', '[javascriptreact]', '[typescript]', '[typescriptreact]']) {
    assert.equal(settings[selector]['editor.snippetSuggestions'], 'inline', selector + ' ranks snippets inline');
  }

  assert.equal(argv['enable-crash-reporter'], false);
  assert.equal(argv.locale, 'ru');

  const localExtensionDirs = [
    ['workstation.aster-appearance', '../extensions/aster-appearance/package.json'],
    ['workstation.calm-typescript', '../extensions/calm-typescript/package.json'],
    ['workstation.git-branch-panel', '../extensions/git-branch-panel/package.json'],
    ['workstation.stability-helper', '../extensions/workstation-stability/package.json'],
  ];
  for (const [id, pkgPath] of localExtensionDirs) {
    const pkg = require(pkgPath);
    assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, true, id + ' must declare capabilities.untrustedWorkspaces.supported === true');
    const catalogEntry = catalog.find(item => item.id === id);
    assert.ok(catalogEntry, id + ' present in config/extensions.json');
    assert.equal(catalogEntry.version, pkg.version, id + ' version matches config/extensions.json');
  }
});
