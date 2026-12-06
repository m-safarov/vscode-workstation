'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawnSync, execFile } = require('node:child_process');
const { parseJsonc } = require('../lib/jsonc');

const root = path.resolve(__dirname, '..');

function stripShebang(source) {
  return source.startsWith('#!') ? '//' + source.slice(2) : source;
}

function checkCjsSyntax(source, filename) {
  const wrapped = '(function (exports, require, module, __filename, __dirname) {\n' + stripShebang(source) + '\n});';
  new vm.Script(wrapped, { filename });
}

function checkWithNode(target) {
  return new Promise(resolve => {
    execFile(process.execPath, ['--check', target], { cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) resolve({ ok: true });
      else resolve({ ok: false, message: stderr || error.message });
    });
  });
}

async function main() {
  const listing = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (listing.status !== 0) throw new Error(listing.stderr);
  const tracked = listing.stdout.split('\0').filter(Boolean);
  const files = Array.from({ length: tracked.length });
  const issueSlots = Array.from({ length: tracked.length });
  const asyncChecks = [];

  for (let i = 0; i < tracked.length; i++) {
    const file = tracked[i];
    const target = path.join(root, file);
    const stat = fs.lstatSync(target);
    if (!stat.isFile()) {
      files[i] = { file, kind: stat.isSymbolicLink() ? 'symlink' : 'other' };
      continue;
    }
    const bytes = fs.readFileSync(target);
    const entry = { file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), checks: [] };
    const localIssues = [];
    if (!bytes.length) localIssues.push({ file, issue: 'empty-file-needs-review' });
    if (/\.(json|jsonc)$/.test(file)) {
      try { parseJsonc(bytes.toString('utf8')); entry.checks.push('json-parse'); }
      catch (error) { localIssues.push({ file, issue: 'json-parse', message: error.message }); }
    }
    if (/\.(js|cjs|mjs)$/.test(file)) {
      if (file.endsWith('.mjs')) {
        asyncChecks.push({ index: i, file, target, entry });
      } else {
        try {
          checkCjsSyntax(bytes.toString('utf8'), target);
          entry.checks.push('javascript-syntax');
        } catch (error) {
          // Could be an ESM .js file or a genuine syntax error; verify with node --check for exact parity.
          asyncChecks.push({ index: i, file, target, entry, fallbackError: error.message });
        }
      }
    }
    files[i] = entry;
    issueSlots[i] = localIssues;
  }

  if (asyncChecks.length) {
    const concurrency = Math.max(2, Math.min(asyncChecks.length, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4));
    let cursor = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < asyncChecks.length) {
        const job = asyncChecks[cursor++];
        const res = await checkWithNode(job.target);
        if (res.ok) job.entry.checks.push('javascript-syntax');
        else issueSlots[job.index].push({ file: job.file, issue: 'javascript-syntax', message: res.message || job.fallbackError });
      }
    }));
  }

  const issues = [];
  for (const slot of issueSlots) if (slot && slot.length) issues.push(...slot);
  process.stdout.write(JSON.stringify({
    scope: 'Every tracked file is inventoried and hashed; applicable JSON and JavaScript syntax is checked. This is not a claim of semantic review or live behavior verification of every file.',
    files: files.length,
    checks: files.reduce((n, item) => n + (item.checks?.length || 0), 0),
    issues,
    inventory: files,
  }, null, 2) + '\n');
  if (issues.length) process.exitCode = 1;
}

main().catch(error => { console.error(error?.message || error); process.exitCode = 1; });
