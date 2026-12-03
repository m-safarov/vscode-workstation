'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJsonFile } = require('./jsonc');
const { guard } = require('./owned-files');
const { createBackup, restoreBackup } = require('./backup');
const { version } = require('../package.json');

const INLINE_KEY = 'editor.inlineSuggest.enabled';
const LANGUAGES = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact'];

function quietSettings(current = {}) {
  const result = { [INLINE_KEY]: false };
  const scopes = new Set([...LANGUAGES.map(language => '[' + language + ']'),
    ...Object.keys(current).filter(key => /^(?:\[[^\]]+\])+$/.test(key))]);
  for (const key of scopes) result[key] = { [INLINE_KEY]: false };
  return result;
}
// Every language block of the result turns ghost text off, including the managed
// blocks a profile adds, so a repeated install finds nothing new to write.
function mergeQuietSettings(current, managed = quietSettings(current)) {
  const result = { ...current, ...managed };
  for (const key of Object.keys(result)) {
    const value = current[key];
    if (/^(?:\[[^\]]+\])+$/.test(key) && (value === undefined || (value && typeof value === 'object' && !Array.isArray(value)))) {
      result[key] = { ...value, ...managed[key], [INLINE_KEY]: false };
    }
  }
  return result;
}
function snapshot(file) {
  guard(path.dirname(file), path.basename(file));
  if (!fs.existsSync(file)) return { file, bytes: null, value: {} };
  const bytes = fs.readFileSync(file);
  const value = readJsonFile(file, { jsonc: true, emptyValue: {} });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid quiet-completion settings object: ' + file);
  return { file, bytes, value };
}
function atomicWrite(file, bytes) {
  guard(path.dirname(file), path.basename(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, bytes, { mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}
function applyQuietCompletion(env, options = {}) {
  const settings = snapshot(env.settingsJson);
  const profile = snapshot(path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json'));
  const desired = quietSettings(settings.value);
  const merged = mergeQuietSettings(settings.value, desired);
  // Keep the full profile from the last install (personal fonts, gallery updates) and only add the quiet keys.
  const hasProfile = profile.value?.schema === 1 && profile.value.settings
    && typeof profile.value.settings === 'object' && !Array.isArray(profile.value.settings);
  const base = hasProfile ? profile.value : { settings: {} };
  const plan = {
    ...base, schema: 1, requestId: crypto.randomUUID(), setupVersion: version,
    locale: base.locale || 'ru', settings: { ...base.settings, ...desired },
  };
  const settingsChanged = JSON.stringify(settings.value) !== JSON.stringify(merged);
  const profileChanged = profile.value.schema !== 1 || typeof profile.value.requestId !== 'string'
    || !/^[a-f0-9-]{36}$/.test(profile.value.requestId) || profile.value.setupVersion !== version
    || profile.value.locale !== plan.locale || JSON.stringify(profile.value.settings) !== JSON.stringify(plan.settings);
  const changes = [settingsChanged && { ...settings, next: merged }, profileChanged && { ...profile, next: plan }].filter(Boolean);
  let backup;
  if (!options.dryRun && changes.length) {
    backup = createBackup(env, 'quiet-completion').backupDir;
    for (const change of changes) {
      const current = fs.existsSync(change.file) ? fs.readFileSync(change.file) : null;
      if (change.bytes === null ? current !== null : !current?.equals(change.bytes)) throw new Error('Editor preferences changed concurrently; rerun quiet-completion');
    }
    try {
      for (const change of changes) atomicWrite(change.file, JSON.stringify(change.next, null, 2));
    } catch (error) {
      restoreBackup(backup, env);
      throw error;
    }
  }
  return { success: true, dryRun: Boolean(options.dryRun),
    editor: { saved: !options.dryRun, changed: changes.length > 0, backup, inlineSuggestionsEnabled: false,
      settingsFile: settings.file, profileFile: profile.file, runtimeVerified: false } };
}
function verifyQuietCompletion(env) {
  const failures = [];
  for (const file of [env.settingsJson, path.join(env.workstationConfigDir, 'workstation-setup/editor-profile.json')]) {
    try {
      const current = snapshot(file);
      if (!current.bytes) { failures.push('Missing completion settings: ' + file); continue; }
      const values = file === env.settingsJson ? current.value : current.value.settings;
      if (!values || typeof values !== 'object' || Array.isArray(values)) { failures.push('Invalid completion settings: ' + file); continue; }
      for (const key of Object.keys(quietSettings(values))) {
        if ((key === INLINE_KEY ? values[key] : values[key]?.[INLINE_KEY]) !== false) failures.push('AI inline suggestions not disabled: ' + key + ' in ' + file);
      }
    } catch (error) { failures.push(error.message); }
  }
  return { ok: failures.length === 0, scope: 'quiet-completion', failures, runtimeVerified: false };
}
module.exports = { INLINE_KEY, quietSettings, mergeQuietSettings, applyQuietCompletion, verifyQuietCompletion };
