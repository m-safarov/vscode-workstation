'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJsonFile } = require('./jsonc');

const CONTRACT = 'workstation-setup-payload-v1';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function rootsFor(env) {
  return {
    rules: env.workstationRulesDir,
    skills: env.workstationSkillsDir,
    scripts: env.workstationScriptsDir,
    agents: path.join(env.workstationConfigDir, 'agents'),
    guides: path.join(env.workstationConfigDir, 'workstation-unified', 'guides'),
    'legacy-guides': path.join(env.workstationConfigDir, 'mansur-unified', 'guides'),
    'global-skills': path.join(env.workstationDir, 'skills'),
    'mcp-runtime': path.join(env.workstationConfigDir, 'mcp-runtime'),
  };
}

function guard(root, relative, verifiedDirs = null) {
  const absolute = path.resolve(root);
  if (typeof relative !== 'string' || !relative || /[\\:]/.test(relative) || relative.includes('\0')
    || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid setup-owned relative path');
  const target = path.resolve(absolute, relative);
  const distance = path.relative(absolute, target);
  if (!distance || distance.startsWith('..') || path.isAbsolute(distance)) throw new Error('Setup target outside its allowed root');
  let current = path.parse(target).root;
  const parts = target.slice(current.length).split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (verifiedDirs && i < parts.length - 1 && verifiedDirs.has(current)) continue;
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) throw new Error('Linked setup path is unsupported: ' + current);
    if (verifiedDirs && stat?.isDirectory()) verifiedDirs.add(current);
  }
  return target;
}

function statePath(env, verifiedDirs = null) {
  return guard(env.workstationConfigDir, 'workstation-setup/.installation.json', verifiedDirs);
}

function targetFor(roots, key, verifiedDirs = null) {
  const separator = key.indexOf('/');
  const area = key.slice(0, separator), relative = key.slice(separator + 1);
  if (separator < 1 || !Object.hasOwn(roots, area)) throw new Error('Invalid setup ownership area');
  return guard(roots[area], relative, verifiedDirs);
}

function read(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile()) throw new Error('Expected a setup-owned file: ' + file);
  return fs.readFileSync(file);
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, content); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function sourceTree(source, area, plans, verifiedDirs) {
  if (!fs.existsSync(source)) return;
  function visit(directory, relative = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (area === 'mcp-runtime' && !relative && entry.name === 'node_modules') continue;
      const name = relative ? relative + '/' + entry.name : entry.name;
      const file = guard(source, name, verifiedDirs);
      if (entry.isDirectory()) visit(file, name);
      else if (entry.isFile()) plans.push({ key: area + '/' + name, content: fs.readFileSync(file) });
      else throw new Error('Unsupported source entry: ' + file);
    }
  }
  visit(source);
}

function collectPayload(repoRoot, _displayName) {
  const plans = [];
  const verifiedDirs = new Set();
  const rules = path.join(repoRoot, 'rules');
  for (const name of fs.readdirSync(rules).sort()) {
    if (!name.endsWith('.template.md') || name === 'WORKSTATION.template.md') continue;
    let content = fs.readFileSync(guard(rules, name, verifiedDirs), 'utf8');
    plans.push({ key: 'rules/' + name.replace('.template.md', '.md'), content: Buffer.from(content) });
  }
  const skills = path.join(repoRoot, 'skills');
  for (const name of fs.readdirSync(skills).sort()) {
    if (fs.existsSync(path.join(skills, name, 'SKILL.md'))) sourceTree(path.join(skills, name), 'skills/' + name, plans, verifiedDirs);
  }
  const sourceAreas = [['agents', 'agents'], ['resources/guides', 'guides']];
  for (const [source, area] of sourceAreas) sourceTree(path.join(repoRoot, source), area, plans, verifiedDirs);
  sourceTree(path.join(repoRoot, 'resources', 'mcp-runtime'), 'mcp-runtime', plans, verifiedDirs);
  const scripts = path.join(repoRoot, 'scripts');
  const excludedScripts = [
    'bootstrap.ps1', 'package-stability.cjs', 'package-calm-typescript.cjs',
    'audit-powershell-syntax.ps1', 'audit-tracked-files.cjs', 'build-aster-icon.cjs', 'build-aster.cjs',
    'fetch-aster-fonts.cjs',  'migrate-aster-profile.cjs', 'package-aster.cjs', 'run-test-coverage.cjs',
    'audit-configuration.cjs', 'package-git-panel.cjs', 'build-aster-guide.cjs', 'vsix-zip.cjs', 'macos-setup.cjs',
  ];
  for (const name of fs.readdirSync(scripts).sort()) {
    if (!/\.(mjs|cjs|js|ps1)$/.test(name) || name.startsWith('install-') || excludedScripts.includes(name)) continue;
    plans.push({ key: 'scripts/' + name, content: fs.readFileSync(guard(scripts, name, verifiedDirs)) });
  }
  if (new Set(plans.map(plan => plan.key)).size !== plans.length) throw new Error('Duplicate setup payload destination');
  return plans;
}

function loadRegistry(env, roots, verifiedDirs = null) {
  const current = statePath(env, verifiedDirs);
  const legacy = guard(env.workstationConfigDir, 'mansur-setup/.installation.json', verifiedDirs);
  const registry = fs.existsSync(current) ? current : legacy;
  const bytes = read(registry);
  if (!bytes) return null;
  const state = readJsonFile(registry);
  if (!state || typeof state !== 'object') throw new Error('Invalid full setup ownership registry: ' + registry + '; no changes made');
  if (state.schema !== 1 || ![CONTRACT, 'mansur-setup-payload-v1'].includes(state.contract) || !Array.isArray(state.files)
    || state.files.some(file => !file || typeof file.key !== 'string' || !/^[a-f0-9]{64}$/.test(file.hash))
    || new Set(state.files.map(file => file.key)).size !== state.files.length) throw new Error('Invalid full setup ownership registry: ' + registry + '; no changes made');
  if (state.contract === 'mansur-setup-payload-v1') {
    state.files = state.files.map(file => ({ ...file, key: file.key.startsWith('guides/') ? 'legacy-guides/' + file.key.slice(7) : file.key }));
  }
  for (const file of state.files) targetFor(roots, file.key, verifiedDirs);
  Object.defineProperty(state, 'sourceRegistry', { value: registry });
  return state;
}

function validateSourcePayload(repoRoot, precollectedPlans = null) {
  const plans = Array.isArray(precollectedPlans) ? precollectedPlans : collectPayload(repoRoot);
  const files = new Map(plans.map(plan => [plan.key, plan.content]));
  const fail = key => { throw new Error('Downloaded setup source is incomplete or damaged: ' + key + '; no setup changes made. Download a fresh source copy.'); };
  for (const plan of plans) if (!plan.content.toString('utf8').trim()) fail(plan.key);
  for (const area of ['rules', 'skills', 'scripts', 'guides', 'mcp-runtime']) {
    if (!plans.some(plan => plan.key.startsWith(area + '/'))) fail(area);
  }
  for (const key of ['rules/workstation-unified-design.md', 'rules/workstation-unified-full-stack.md', 'guides/design.md', 'guides/full-stack.md']) {
    if (!files.has(key)) fail(key);
  }
  const globalFile = guard(repoRoot, 'rules/WORKSTATION.template.md');
  if (!fs.existsSync(globalFile) || !fs.readFileSync(globalFile, 'utf8').trim()) fail('rules/WORKSTATION.template.md');
  const inventory = readJsonFile(guard(repoRoot, 'config/skill-inventory.json'));
  if (!Array.isArray(inventory.skills) || !inventory.skills.length || new Set(inventory.skills).size !== inventory.skills.length) fail('config/skill-inventory.json');
  for (const name of inventory.skills) {
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name) || !files.has('skills/' + name + '/SKILL.md')) fail('skills/' + name + '/SKILL.md');
  }
  return plans.length;
}

function planPayload(env, repoRoot, displayName, options = {}) {
  const verifiedDirs = new Set();
  const roots = rootsFor(env);
  const plans = Array.isArray(options.plans) ? options.plans : collectPayload(repoRoot, displayName);
  const previous = loadRegistry(env, roots, verifiedDirs);
  const legacyFile = path.join(repoRoot, 'config', 'migrations', 'legacy-payload.json');
  const legacy = fs.existsSync(legacyFile) ? readJsonFile(legacyFile) : { files: {}, templates: {} };
  if (legacy.schema !== undefined && legacy.schema !== 1) throw new Error('Invalid legacy payload catalog');
  const previousFiles = new Map((previous?.files || []).map(file => [file.key, file.hash]));
  const writes = [], removals = [], preserved = [];
  const nextFiles = [];
  for (const plan of plans) {
    const target = targetFor(roots, plan.key, verifiedDirs), current = read(target);
    const expected = plan.hash || digest(plan.content);
    nextFiles.push({ key: plan.key, hash: expected });
    const sameBytes = current !== null && current.equals(plan.content);
    if (sameBytes) continue;
    const currentHash = current && digest(current);
    const oldHash = previousFiles.get(plan.key);
    const text = current?.toString('utf8'), sourceText = plan.content.toString('utf8');
    const equivalentText = current !== null && Buffer.from(text).equals(current) && Buffer.from(sourceText).equals(plan.content)
      && text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') === sourceText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    if (current !== null && currentHash !== expected && currentHash !== oldHash && !equivalentText) {
      const known = [...(legacy.files?.[plan.key] || [])];
      const storedTemplates = legacy.templates?.[plan.key];
      const templates = Array.isArray(storedTemplates) ? storedTemplates : [storedTemplates];
      for (const template of templates) {
        if (typeof template !== 'string') continue;
        const rendered = template.replaceAll('{{DISPLAY_NAME}}', displayName).replace(/\r\n/g, '\n');
        known.push(digest(Buffer.from(rendered)), digest(Buffer.from(rendered.replace(/\n/g, '\r\n'))));
      }
      if (previous || !known.includes(currentHash)) throw new Error('Setup conflict: edited or unregistered ' + target + '; preserve and reconcile it before updating');
    }
    if (currentHash !== expected) writes.push({ ...plan, hash: expected, target, before: current });
  }
  const active = new Set(plans.map(plan => plan.key));
  const candidates = previous ? previous.files : Object.entries(legacy.files || {}).map(([key, hashes]) => ({ key, hashes }));
  for (const item of candidates) {
    if (active.has(item.key)) continue;
    if (!previous && !Object.hasOwn(roots, item.key.split('/')[0])) continue;
    const target = targetFor(roots, item.key, verifiedDirs), current = read(target);
    if (current === null) continue;
    const known = item.hash ? [item.hash] : item.hashes;
    if (known.includes(digest(current))) removals.push({ key: item.key, target, before: current });
    else preserved.push(target);
  }
  const next = { schema: 1, contract: CONTRACT, files: nextFiles };
  const registry = statePath(env, verifiedDirs), registryBytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
  const oldRegistry = read(registry);
  if (!oldRegistry?.equals(registryBytes)) writes.push({ key: 'registry', target: registry, content: registryBytes, before: oldRegistry });
  if (previous?.sourceRegistry !== undefined && previous.sourceRegistry !== registry) {
    removals.push({ key: 'legacy-registry', target: previous.sourceRegistry, before: read(previous.sourceRegistry) });
    for (const name of ['editor-profile.json', 'install-options.json']) {
      const target = guard(path.dirname(previous.sourceRegistry), name, verifiedDirs), before = read(target);
      if (before !== null) {
        readJsonFile(target);
        removals.push({ key: 'legacy-' + name, target, before });
      }
    }
  }
  return { writes, removals, preserved, roots, expectedCount: plans.length, plans };
}

function applyPayload(env, plan, options = {}) {
  const changed = [...plan.writes, ...plan.removals].map(item => item.target);
  if (options.dryRun || !changed.length) return { changed, removed: plan.removals.map(item => item.target), preserved: plan.preserved, backup: null, dryRun: !!options.dryRun };
  const verifiedDirs = new Set();
  const backup = guard(env.backupsDir, 'setup-payload-' + Date.now() + '-' + crypto.randomUUID(), verifiedDirs);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const changes = [...plan.writes.filter(item => item.key !== 'registry'), ...plan.removals, ...plan.writes.filter(item => item.key === 'registry')];
  const beforeHashes = new Map();
  for (const item of changes) {
    guard(path.dirname(item.target), path.basename(item.target), verifiedDirs);
    const current = read(item.target);
    const sameAsBefore = item.before === null ? current === null : current !== null && current.equals(item.before);
    if (!sameAsBefore) throw new Error('Setup file changed during installation: ' + item.target);
    beforeHashes.set(item, item.before === null ? null : digest(item.before));
  }
  const records = changes.map((item, index) => {
    if (item.before !== null) fs.writeFileSync(path.join(backup, index + '.bak'), item.before, { mode: 0o600 });
    const beforeHash = beforeHashes.get(item);
    const afterHash = item.content ? (item.hash || digest(item.content)) : null;
    return { file: index + '.bak', target: item.target, beforeHash, afterHash };
  });
  fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify({ schema: 1, contract: CONTRACT, status: 'pending', records }, null, 2));
  const completed = [];
  try {
    for (const item of changes) {
      guard(path.dirname(item.target), path.basename(item.target), verifiedDirs);
      const current = read(item.target);
      const sameAsBefore = item.before === null ? current === null : current !== null && current.equals(item.before);
      if (!sameAsBefore) throw new Error('Setup file changed before replacement: ' + item.target);
      if (item.content === undefined) fs.unlinkSync(item.target);
      else atomicWrite(item.target, item.content);
      completed.push(item);
    }
    atomicWrite(path.join(backup, 'manifest.json'), Buffer.from(JSON.stringify({ schema: 1, contract: CONTRACT, status: 'complete', records }, null, 2)));
  } catch (error) {
    try {
      for (const item of completed.reverse()) {
        const current = read(item.target);
        const matchesInstalled = item.content === undefined ? current === null : current !== null && current.equals(item.content);
        if (!matchesInstalled) throw new Error('User edit preserved during rollback: ' + item.target);
        if (item.before === null) { if (fs.existsSync(item.target)) fs.unlinkSync(item.target); }
        else atomicWrite(item.target, item.before);
      }
    } catch (rollbackError) { throw new Error('Setup payload rollback incomplete; backup: ' + backup + '; ' + error.message + '; ' + rollbackError.message); }
    throw new Error('Setup payload failed and was rolled back; backup: ' + backup + '; ' + error.message);
  }
  return { changed, removed: plan.removals.map(item => item.target), preserved: plan.preserved, backup, dryRun: false };
}

function restorePayloadExtras(env, backupDir, options = {}) {
  const verifiedDirs = new Set();
  const roots = rootsFor(env), current = loadRegistry(env, roots, verifiedDirs);
  if (!current) return { removed: [], preserved: [] };
  const removed = [], preserved = [], removals = [];
  for (const file of current.files) {
    const target = targetFor(roots, file.key, verifiedDirs);
    const oldFile = guard(backupDir, file.key, verifiedDirs);
    if (fs.existsSync(oldFile) || !fs.existsSync(target)) continue;
    if (digest(fs.readFileSync(target)) === file.hash) { removals.push(target); removed.push(target); }
    else preserved.push(target);
  }
  if (!options.dryRun) for (const file of removals) fs.unlinkSync(file);
  return { removed, preserved };
}

module.exports = { collectPayload, validateSourcePayload, planPayload, applyPayload, guard, digest, statePath, restorePayloadExtras };
