import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const catalog = require('../config/extensions.json');
const { EXTENSION_PROFILES, selectExtensions } = require('../lib/extension-profiles');

test('Default full extension profile keeps the complete catalog and installs every entry', () => {
  const selected = selectExtensions(catalog);
  assert.deepEqual(selected, catalog);
  assert.notStrictEqual(selected, catalog);
  for (let i = 0; i < catalog.length; i++) assert.strictEqual(selected[i], catalog[i]);
  assert.deepEqual(selectExtensions(catalog, 'full'), catalog);
  assert.equal(selected.some(extension => extension.optional), false, 'no catalog entry is skipped');
  assert.equal(catalog.length, 22, '17 Marketplace extensions and 4 local Workstation VSIX');
  assert.deepEqual(catalog.filter(extension => extension.source === 'local-vsix').map(extension => extension.id).sort(),
    ['workstation.aster-appearance', 'workstation.calm-typescript', 'workstation.git-branch-panel', 'workstation.stability-helper']);
});

test('Lite selects nine catalog entries with Aster replacing the managed One Dark Pro dependency', () => {
  const selected = selectExtensions(catalog, 'lite');
  assert.equal(selected.length, 9, 'the IDE completes paths and packages itself, so Path/npm IntelliSense left lite with the catalog');
  assert.deepEqual(selected.map(extension => extension.id), catalog.filter(extension => EXTENSION_PROFILES.lite.include.includes(extension.id)).map(extension => extension.id));
  assert.deepEqual(selected.filter(extension => extension.source === 'local-vsix'),
    catalog.filter(extension => extension.source === 'local-vsix'));
  for (const id of ['esbenp.prettier-vscode', 'pkief.material-icon-theme', 'workstation.aster-appearance', 'ms-ceintl.vscode-language-pack-ru']) {
    assert.ok(selected.some(extension => extension.id === id), id);
  }
  for (const id of ['dsznajder.es7-react-js-snippets', 'dbaeumer.vscode-eslint']) {
    assert.ok(!selected.some(extension => extension.id === id), id);
    assert.ok(catalog.some(extension => extension.id === id), id + ' remains available in full');
  }
});

test('Selecting lite neither mutates nor narrows the source catalog', () => {
  const before = structuredClone(catalog);
  const selected = selectExtensions(catalog, 'lite');
  assert.deepEqual(catalog, before);
  selected.pop();
  assert.deepEqual(catalog, before);
  assert.ok(Object.isFrozen(EXTENSION_PROFILES.lite.include));
});

test('Unknown extension profiles and invalid or duplicate catalog identifiers fail before installation', () => {
  for (const profile of ['minimal', '', null, 'constructor', '__proto__']) {
    assert.throws(() => selectExtensions(catalog, profile), /Unknown extension profile/);
  }
  assert.throws(() => selectExtensions(null), /catalog must be an array/);
  assert.throws(() => selectExtensions([{ id: 'bad/id' }]), /Invalid extension identifier/);
  assert.throws(() => selectExtensions([catalog[0], { ...catalog[0], id: catalog[0].id.toUpperCase() }]),
    /Duplicate extension identifier/);
});

test('A profile cannot silently omit an unavailable required catalog entry', () => {
  const missing = 'workstation.stability-helper';
  assert.throws(() => selectExtensions(catalog.filter(extension => extension.id !== missing), 'lite'),
    new RegExp('references missing catalog entry: ' + missing.replaceAll('.', '\\.')));
  assert.deepEqual(selectExtensions([], 'full'), []);
});
