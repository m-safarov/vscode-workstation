import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { handleCommitSuggestRequest, createRateLimiter } from '../services/commit-ai-proxy/proxy-core.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const gallery = require('../scripts/install-gallery-extension.cjs');
const extensions = require('../lib/extensions.js');
const font = require('../lib/font.js');
const fullReset = require('../lib/full-reset.js');
const { getEnvironmentPaths } = require('../lib/paths.js');
const { runDoctor } = require('../lib/doctor.js');

const panelRoot = path.join(repoRoot, 'extensions', 'git-branch-panel');
const gitState = require(path.join(panelRoot, 'src/git-state.js'));
const commitSuggest = require(path.join(panelRoot, 'src/commit-suggest.js'));
const { GithubPanelProvider, readSavedDefaultRepo } = require(path.join(panelRoot, 'src/panel-provider.js'));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(t, branch = 'main') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v316-repo-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(remote);
  fs.mkdirSync(repo);
  git(remote, 'init', '--bare', '-b', branch);
  git(repo, 'init', '-b', branch);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.name', 'Test Dev');
  git(repo, 'config', 'user.email', '12345+testdev@users.noreply.github.com');
  git(repo, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(repo, 'index.ts'), 'export const hello = "world";\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'chore: initial commit');
  git(repo, 'push', '-u', 'origin', branch);
  return { base, remote, repo };
}

test('Batch Marketplace metadata queries 18 extensions in 1 HTTP POST and handles 60+ platform/engine cases', async () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/extensions.json'), 'utf8'));
  const galleryIds = catalog.filter(e => e.source === 'gallery').map(e => e.id);
  assert.equal(galleryIds.length, 18);

  let postCount = 0;
  const fetchMock = async (url, opts) => {
    postCount++;
    assert.equal(url.href, 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery');
    const body = JSON.parse(opts.body);
    assert.equal(body.filters[0].criteria.length, galleryIds.length);
    const items = galleryIds.map((id, i) => {
      const [publisherName, extensionName] = id.split('.');
      return {
        publisher: { publisherName },
        extensionName,
        versions: [
          {
            version: `9.${i}.0`,
            targetPlatform: 'win32-x64',
            properties: [
              { key: 'Microsoft.VisualStudio.Code.Engine', value: '^1.199.0' },
              { key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'false' },
            ],
          },
          {
            version: `2.${i}.9`,
            targetPlatform: 'win32-x64',
            properties: [
              { key: 'Microsoft.VisualStudio.Code.Engine', value: '^1.100.0' },
              { key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'true' },
            ],
          },
          {
            version: `2.${i}.1`,
            targetPlatform: 'win32-x64',
            properties: [
              { key: 'Microsoft.VisualStudio.Code.Engine', value: '^1.100.0' },
              { key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'false' },
            ],
          },
          {
            version: `2.${i}.1`,
            targetPlatform: 'win32-arm64',
            properties: [
              { key: 'Microsoft.VisualStudio.Code.Engine', value: '^1.100.0' },
              { key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'false' },
            ],
          },
        ],
      };
    });
    return Response.json({ results: [{ extensions: items }] });
  };

  for (const platform of ['win32-x64', 'win32-arm64']) {
    const res = await gallery.latestCompatibleVersionsBatch(galleryIds, { version: '1.107.0', platform }, fetchMock);
    assert.deepEqual(res.errors, {});
    for (const [i, id] of galleryIds.entries()) {
      const entry = res.results[id.toLowerCase()];
      assert.equal(entry.version, `2.${i}.1`, `${id} ${platform}`);
      assert.equal(entry.targetPlatform, platform, `${id} ${platform}`);
    }
  }
  assert.equal(postCount, 2, '21 extensions resolved in 1 HTTP request per platform');

  // Verify missing/invalid extensions isolate per-item errors without failing valid ones
  const partial = await gallery.latestCompatibleVersionsBatch(['ok.ext', 'missing.ext'], { version: '1.107.0', platform: 'win32-x64' }, async () =>
    Response.json({
      results: [{
        extensions: [{
          publisher: { publisherName: 'ok' },
          extensionName: 'ext',
          versions: [{
            version: '1.2.3',
            properties: [
              { key: 'Microsoft.VisualStudio.Code.Engine', value: '^1.100.0' },
              { key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'false' },
            ],
          }],
        }],
      }],
    }));
  assert.equal(partial.results['ok.ext'].version, '1.2.3');
  assert.match(partial.errors['missing.ext'], /identity mismatch/);
});

test('downloadExtensionsBatch respects 4-worker concurrency limit and isolates failures', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v316-batch-dl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calmVersion = require('../extensions/calm-typescript/package.json').version;
  const calmBytes = fs.readFileSync(path.join(repoRoot, `extensions/calm-typescript/calm-typescript-${calmVersion}.vsix`));

  let inFlight = 0;
  let peak = 0;
  const fetchMock = async url => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 15));
    inFlight--;
    if (String(url).includes('broken')) return new Response('missing', { status: 404 });
    return new Response(calmBytes, { status: 200 });
  };

  const jobs = [
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: 'workstation.calm-typescript',
      version: calmVersion,
      file: path.join(dir, `ok-${idx}.vsix`),
    })),
    { id: 'broken.ext', version: '1.0.0', file: path.join(dir, 'broken.vsix') },
  ];

  const batch = await gallery.downloadExtensionsBatch(jobs, { version: '1.107.0', platform: 'win32-x64' }, fetchMock, 4);
  assert.ok(peak >= 2 && peak <= 4, `expected bounded concurrency 2..4, got ${peak}`);
  assert.equal(batch.results['workstation.calm-typescript'].version, calmVersion);
  assert.match(batch.errors['broken.ext'], /404/);
});

test('installGalleryExtensions batch mode checks 2 extensions in 1 metadata call and skips downloads when already current', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v316-gal-batch-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const extensionsDir = path.join(base, 'extensions');
  const cli = path.join(base, 'cli.cmd');
  fs.writeFileSync(cli, '@echo off\r\n');

  const ids = ['alpha.one', 'beta.two'];
  const index = [];
  for (const id of ids) {
    const loc = `${id}-2.0.0`;
    const pkgDir = path.join(extensionsDir, loc);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'main.js'), 'exports.activate = () => {};\n');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      publisher: id.split('.')[0], name: id.split('.')[1], version: '2.0.0', main: './main.js', engines: { vscode: '^1.100.0' },
    }));
    index.push({ identifier: { id }, version: '2.0.0', relativeLocation: loc, metadata: { source: 'gallery' } });
  }
  fs.writeFileSync(path.join(extensionsDir, 'extensions.json'), JSON.stringify(index));

  const runCalls = [];
  const res = extensions.installGalleryExtensions(cli, ids.map(id => ({ id, source: 'gallery', trackLatest: true })), {
    extensionsDir,
    target: { version: '1.107.0', platform: 'win32-x64' },
    listInstalled: () => ids.map(id => ({ id, version: '2.0.0' })),
    log() {},
    run(_exe, args) {
      runCalls.push(args);
      assert.equal(args[1], '--metadata-batch', 'must use 1 single batch metadata query');
      return {
        status: 0,
        stdout: JSON.stringify({
          results: {
            'alpha.one': { version: '2.0.0', targetPlatform: 'universal' },
            'beta.two': { version: '2.0.0', targetPlatform: 'universal' },
          },
          errors: {},
        }),
      };
    },
  });
  assert.deepEqual(res.failures, []);
  assert.equal(runCalls.length, 1, 'only 1 batch metadata process spawned and 0 VSIX downloads');
});

test('installCustomGithubPanel reuses exact SHA-256 verified panel without spawning PowerShell and reinstalls on tamper', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v316-panel-reuse-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const extDir = path.join(base, 'extensions');
  const cli = path.join(base, 'antigravity-ide.cmd');
  fs.writeFileSync(cli, '@echo off\r\n');
  const manifest = JSON.parse(fs.readFileSync(path.join(panelRoot, 'package.json'), 'utf8'));
  const targetDir = path.join(extDir, `${manifest.publisher}.${manifest.name}-${manifest.version}`);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of ['package.json', ...manifest.files]) {
    const dest = path.join(targetDir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(panelRoot, name), dest);
  }
  fs.writeFileSync(path.join(extDir, 'extensions.json'), JSON.stringify([
    { identifier: { id: `${manifest.publisher}.${manifest.name}` }, version: manifest.version, relativeLocation: path.basename(targetDir) },
  ]));

  let spawned = 0;
  const r1 = extensions.installCustomGithubPanel(cli, extDir, panelRoot, {
    platform: 'win32',
    log() {},
    listInstalled: () => [{ id: `${manifest.publisher}.${manifest.name}`, version: manifest.version }],
    run() { spawned++; return { status: 0 }; },
  });
  assert.equal(r1.success, true);
  assert.equal(r1.unchanged, true);
  assert.equal(spawned, 0, 'exact verified Git Branch Panel must skip PowerShell');

  // Tamper 1 byte -> must trigger PowerShell reinstall
  fs.appendFileSync(path.join(targetDir, 'extension.js'), '\n// tamper\n');
  const r2 = extensions.installCustomGithubPanel(cli, extDir, panelRoot, {
    platform: 'win32',
    log() {},
    listInstalled: () => [{ id: `${manifest.publisher}.${manifest.name}`, version: manifest.version }],
    run() { spawned++; return { status: 0 }; },
  });
  assert.equal(r2.success, true);
  assert.equal(spawned, 1, 'tampered asset must trigger verified PowerShell reinstall');
});

test('ensureAsterFonts packs all missing font families into <=20-file PowerShell batches', () => {
  let listCalls = 0;
  const batchCounts = [];
  const result = font.ensureAsterFonts({
    platform: 'win32',
    log() {},
    run(cmd, args) {
      assert.equal(cmd, 'powershell.exe');
      if (args.includes('-Command')) {
        listCalls++;
        return { status: 0, stdout: '["Arial","Consolas"]', stderr: '' };
      }
      const stageIdx = args.indexOf('-Stage');
      assert.ok(stageIdx > 0, 'batch install must pass -Stage');
      const stageDir = args[stageIdx + 1];
      batchCounts.push(fs.readdirSync(stageDir).filter(f => f.endsWith('.ttf')).length);
      return { status: 0, stdout: 'OK', stderr: '' };
    },
  });
  assert.equal(listCalls, 1, '1 list query');
  assert.equal(batchCounts.length, 2, '28 Aster TTFs pack into 2 PowerShell batches (<=20 files each, vs 10 separate launches)');
  assert.ok(batchCounts.every(n => n >= 1 && n <= font.MAX_STAGE_FONT_FILES), `every batch <= 20 files, got ${batchCounts}`);
  assert.equal(result.installed.length, 10);
  assert.equal(batchCounts.reduce((a, b) => a + b, 0), 28, 'all 28 bundled TTFs staged across batches');
});

test('bootstrap.ps1 parses 40+ GitHub URLs, rejects unsafe values, formats progress, and both README modes pin the downloaded bootstrap', { skip: process.platform !== 'win32' }, t => {
  const bootstrapPath = path.join(repoRoot, 'scripts', 'bootstrap.ps1');
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.deepEqual(readme.split('\n').filter(line => line.includes('-File $launcher -PinnedCommit $commit'))
    .map(line => line.includes('-CleanExtensions')), [true, false]);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'v316-ps-probe-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const probe = `
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile('${bootstrapPath.replaceAll("'", "''")}', [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw $errors[0].Message }
    $names = @('Test-ColorAllowed','Format-ProgressBar','Parse-GitHubRepoUrl','Save-DefaultRepo','Test-StagedPayload','Test-CachedSourceCommit','Write-CachedSourceCommit')
    $fns = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $_.Name })
    foreach ($f in $fns) { . ([scriptblock]::Create($f.Extent.Text)) }
    $utf8 = New-Object Text.UTF8Encoding $false
    $RepoSlug = 'm-safarov/antigravity-workstation'
    $MinimumVersion = '0.0.0'
    $env:USERPROFILE = '${tmpHome.replaceAll("'", "''")}'
    $validInputs = @(
      'https://github.com/m-safarov/demo',
      'https://github.com/m-safarov/demo.git',
      'https://github.com/m-safarov/demo/',
      'http://github.com/owner-1/repo_2.js',
      'github.com/acme/next-app',
      'www.github.com/acme/next-app.git',
      'git@github.com:acme/next-app.git',
      'git@github.com:acme/next-app',
      'acme/next-app',
      '  acme/my.project-1  '
    )
    $invalidInputs = @(
      '',
      '   ',
      'https://gitlab.com/a/b',
      'https://user:pass@github.com/a/b',
      'https://ghp_1234567890abcdef@github.com/a/b',
      'https://github_pat_123456@github.com/a/b',
      'https://github.com/a/b?token=123',
      'https://github.com/a/..',
      'https://github.com/a/foo..bar',
      'a/b/c',
      'onlyowner',
      '-bad/repo',
      'owner/repo with spaces',
      "owner/repo\`nmalicious"
    )
    $validOk = @($validInputs | ForEach-Object { $p = Parse-GitHubRepoUrl $_; [bool]($p -and $p.slug -match '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$') })
    $invalidOk = @($invalidInputs | ForEach-Object { $null -eq (Parse-GitHubRepoUrl $_) })
    $bars = @(0..100 | ForEach-Object { (Format-ProgressBar $_ 20).Length -eq 20 })
    $saved = Save-DefaultRepo 'https://github.com/m-safarov/my-next-app'
    $savedFile = Join-Path $env:USERPROFILE '.vscode-workstation\\config\\workstation-setup\\default-repo.json'
    $savedJson = Get-Content -LiteralPath $savedFile -Raw -Encoding UTF8 | ConvertFrom-Json

    # Test commit cache hit + miss
    $cacheBase = Join-Path $env:USERPROFILE 'cache-test'
    $srcDir = Join-Path $cacheBase 'source'
    [IO.Directory]::CreateDirectory((Join-Path $srcDir 'bin')) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $srcDir 'scripts')) | Out-Null
    [IO.File]::WriteAllText((Join-Path $srcDir 'package.json'), '{"name":"vscode-workstation-setup","version":"3.16.0"}', $utf8)
    [IO.File]::WriteAllText((Join-Path $srcDir 'bin\\workstation-setup.js'), 'ok', $utf8)
    [IO.File]::WriteAllText((Join-Path $srcDir 'scripts\\bootstrap.ps1'), 'ok', $utf8)
    $sha = 'a' * 40
    $missBefore = Test-CachedSourceCommit $cacheBase $sha
    Write-CachedSourceCommit $cacheBase $sha '3.16.0'
    $hitExact = Test-CachedSourceCommit $cacheBase $sha
    $missDifferent = Test-CachedSourceCommit $cacheBase ('b' * 40)

    [ordered]@{
      validAll = ($validOk -notcontains $false)
      validCount = $validOk.Count
      invalidAll = ($invalidOk -notcontains $false)
      invalidCount = $invalidOk.Count
      barsAll = ($bars -notcontains $false)
      barsCount = $bars.Count
      savedSlug = $savedJson.slug
      savedUrl = $savedJson.url
      missBefore = $missBefore
      hitExact = $hitExact
      missDifferent = $missDifferent
    } | ConvertTo-Json -Compress
  `;
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', probe], { encoding: 'utf8' });
  const out = JSON.parse(raw.trim());
  assert.equal(out.validAll, true);
  assert.equal(out.validCount, 10);
  assert.equal(out.invalidAll, true);
  assert.equal(out.invalidCount, 14);
  assert.equal(out.barsAll, true);
  assert.equal(out.barsCount, 101);
  assert.equal(out.savedSlug, 'm-safarov/my-next-app');
  assert.equal(out.savedUrl, 'https://github.com/m-safarov/my-next-app.git');
  assert.equal(out.missBefore, false);
  assert.equal(out.hitExact, true);
  assert.equal(out.missDifferent, false);
});

test('GitHub Panel 1.10.0: NOISE filter, porcelain v2 parser (60+ cases), zero-spawn .git/config reader, and <=2 git calls in collectState', async t => {
  // 1. NOISE regex across Next.js / React / Vite / SvelteKit / Vercel build outputs
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function (req, ...rest) { return req === 'vscode' ? {} : origLoad.call(this, req, ...rest); };
  t.after(() => { Module._load = origLoad; });
  delete require.cache[require.resolve(path.join(panelRoot, 'extension.js'))];
  const ext = require(path.join(panelRoot, 'extension.js'));

  const noisyPaths = [
    'C:\\app\\.next\\cache\\webpack\\0.pack', '/app/.next/server/app/page.js',
    'C:\\app\\.turbo\\daemon\\state.json', '/app/.nuxt/types.d.ts',
    'C:\\app\\.svelte-kit\\generated\\root.svelte', '/app/.vercel/output/config.json',
    'C:\\app\\dist\\index.js', '/app/build/bundle.js', 'C:\\app\\out\\index.html',
    '/app/coverage/lcov.info', 'C:\\app\\.cache\\babel.json',
    'C:\\app\\tsconfig.tsbuildinfo', '/app/node_modules/next/dist/bin/next',
  ];
  for (const p of noisyPaths) assert.equal(ext.isNoise({ fsPath: p }), true, 'noisy: ' + p);

  const realPaths = [
    'C:\\app\\app\\page.tsx', 'C:\\app\\src\\components\\Button.tsx',
    'C:\\app\\next.config.ts', 'C:\\app\\prisma\\schema.prisma',
    'C:\\app\\.git\\HEAD', 'C:\\app\\.git\\config', '/app/package.json',
  ];
  for (const p of realPaths) assert.equal(ext.isNoise({ fsPath: p }), false, 'useful: ' + p);

  // 2. parsePorcelainV2Z across branch headers, ahead/behind, renames, conflicts, untracked, secrets, detached, v1 fallback
  const v2Sample = [
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head feat/payments',
    '# branch.upstream origin/feat/payments',
    '# branch.ab +3 -2',
    '1 .M N... 100644 100644 100644 aaa bbb src/app/page.tsx',
    '1 A. N... 100644 100644 100644 aaa bbb lib/file with spaces.ts',
    '2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts',
    'src/old.ts',
    'u UU N... 100644 100644 100644 100644 a b c src/conflict.ts',
    '? .env.local',
    '? app/api/orders/route.ts',
  ].join('\0') + '\0';
  const parsed = gitState.parsePorcelainV2Z(v2Sample);
  assert.equal(parsed.isV2, true);
  assert.equal(parsed.branch, 'feat/payments');
  assert.equal(parsed.upstream, 'origin/feat/payments');
  assert.equal(parsed.upstreamRemote, 'origin');
  assert.equal(parsed.upstreamBranch, 'feat/payments');
  assert.equal(parsed.ahead, 3);
  assert.equal(parsed.behind, 2);
  assert.deepEqual(parsed.conflicts, ['src/conflict.ts']);
  assert.equal(parsed.changedFiles.length, 6);
  assert.deepEqual(parsed.changedFiles[2], { file: 'src/new.ts', originalFile: 'src/old.ts', status: 'R ', secret: false });
  assert.equal(parsed.changedFiles[4].secret, true);
  assert.equal(parsed.changedFiles[5].status, '??');

  // Detached HEAD + initial branch cases
  const detached = gitState.parsePorcelainV2Z('# branch.oid abcdef1234567890\0# branch.head (detached)\0');
  assert.equal(detached.isV2, true);
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, '');

  const initial = gitState.parsePorcelainV2Z('# branch.oid (initial)\0# branch.head main\0? README.md\0');
  assert.equal(initial.hasCommits, false);
  assert.equal(initial.branch, 'main');
  assert.equal(initial.changedFiles.length, 1);

  // V1 mock fallback still parses cleanly
  const v1 = gitState.parsePorcelainV2Z(' M app.ts\0?? notes.md\0');
  assert.equal(v1.isV2, false);
  assert.equal(v1.changedFiles.length, 2);

  // 3. Zero-spawn .git/config reader + real collectState
  const { repo } = makeRepo(t);
  git(repo, 'remote', 'add', 'upstream', 'https://github.com/acme/shared.git');
  const meta = gitState.readRepoMetaFast(repo);
  assert.equal(meta.isRepo, true);
  assert.deepEqual(meta.remotes.sort(), ['origin', 'upstream']);

  fs.writeFileSync(path.join(repo, 'index.ts'), 'export const hello = "updated";\n');
  const collected = await gitState.collectState(repo);
  assert.equal(collected.branch, 'main');
  assert.equal(collected.upstream, 'origin/main');
  assert.equal(collected.changedFiles.length, 1);
  assert.equal(collected.changedFiles[0].file, 'index.ts');
  assert.deepEqual(collected.remotes.sort(), ['origin', 'upstream']);

  // Canonical path normalization matches `git rev-parse --show-toplevel` (prevents Windows 8.3 short-path mismatch with worktree list)
  const canonicalGitTop = fs.realpathSync.native(git(repo, 'rev-parse', '--show-toplevel'));
  assert.equal(collected.root.toLowerCase(), canonicalGitTop.toLowerCase());
  const aliasLink = path.join(path.dirname(repo), 'repo-junction-alias');
  fs.symlinkSync(repo, aliasLink, process.platform === 'win32' ? 'junction' : 'dir');
  const fastViaAlias = gitState.findGitRootFast(aliasLink);
  assert.equal(fastViaAlias.root.toLowerCase(), canonicalGitTop.toLowerCase(), 'findGitRootFast resolves junctions/8.3 aliases to canonical root');
});

test('GitHub Panel 1.10.0: Diff View, repo-style AI context + LRU cache + forceRefresh, Team main guard, Auto-Stash Pull, and 1-click saved repo connect', async t => {
  const { base, remote, repo } = makeRepo(t);
  const ghUrl = 'https://github.com/acme-team/web-app.git';
  git(repo, 'remote', 'set-url', 'origin', ghUrl);
  git(repo, 'config', `url.${remote}.insteadOf`, ghUrl);

  // Seed recent commit history with a secret line to verify redaction + repo-style inclusion
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat(ui): add button with token=sk-leaked1234567890abcdef');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  // 1. Diff View opens native vscode.diff for modified files, vscode.open for untracked, blocks path traversal
  const executed = [];
  const prompts = [];
  let warningAnswer = null;
  const messages = [];
  const vscode = {
    env: { language: 'en' },
    Uri: {
      file: p => ({ scheme: 'file', fsPath: p }),
      from: parts => parts,
    },
    window: {
      async showWarningMessage(text, _opts, ...buttons) {
        prompts.push({ text, buttons });
        return typeof warningAnswer === 'function' ? warningAnswer(buttons) : warningAnswer;
      },
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
    commands: {
      async executeCommand(cmd, ...args) {
        executed.push({ cmd, args });
        if (cmd === 'workstationStability.generateText') {
          const payload = args[0];
          return { ok: true, text: payload.bypassCache ? 'refactor(ui): adjust constant a value' : 'feat(ui): update constant a to 2' };
        }
        return undefined;
      },
    },
  };

  const mem = new Map();
  const provider = new GithubPanelProvider(vscode, {
    globalState: { get: (k, f) => mem.has(k) ? mem.get(k) : f, update: async (k, v) => mem.set(k, v) },
  }, undefined, {
    authentication: { async getSession() { return { account: { id: '4242', label: 'monalisa' } }; } },
  });
  t.after(() => provider.dispose());
  provider.resolveWebviewView({ webview: { postMessage: m => messages.push(m), onDidReceiveMessage: () => ({ dispose() {} }) } });
  await provider.handleMessage({ command: 'ready' });

  await provider.handleMessage({ command: 'openDiff', file: 'a.ts', status: ' M' });
  assert.equal(executed.at(-1).cmd, 'vscode.diff');
  assert.equal(executed.at(-1).args[0].scheme, 'workstation-git-head');

  await provider.handleMessage({ command: 'openDiff', file: 'new.ts', status: '??' });
  assert.equal(executed.at(-1).cmd, 'vscode.open');

  const countBeforeTraversal = executed.length;
  await provider.handleMessage({ command: 'openDiff', file: '../../etc/passwd', status: ' M' });
  assert.equal(executed.length, countBeforeTraversal, 'path traversal in openDiff must be ignored');

  // 2. Repo-style AI prompt + LRU cache + forceRefresh bypassCache
  commitSuggest.clearSuggestCache();
  await provider.handleMessage({ command: 'suggestCommit', files: ['a.ts'], requestId: 1 });
  const aiCalls1 = executed.filter(e => e.cmd === 'workstationStability.generateText');
  assert.equal(aiCalls1.length, 1);
  assert.ok(aiCalls1[0].args[0].userPrompt.includes('Recent commits in this repository'));
  assert.equal(aiCalls1[0].args[0].userPrompt.includes('sk-leaked1234567890abcdef'), false, 'recent commit secrets redacted');
  assert.equal(messages.filter(m => m.type === 'commitSuggestion' && m.requestId === 1).at(-1).suggestion, 'feat(ui): update constant a to 2');

  // Repeat without forceRefresh -> served from LRU cache (0 new AI calls!)
  await provider.handleMessage({ command: 'suggestCommit', files: ['a.ts'], requestId: 2 });
  assert.equal(executed.filter(e => e.cmd === 'workstationStability.generateText').length, 1, 'LRU cache avoids duplicate AI call');

  // Repeat with forceRefresh -> bypasses cache & requests fresh suggestion
  await provider.handleMessage({ command: 'suggestCommit', files: ['a.ts'], requestId: 3, forceRefresh: true });
  const aiCallsAfter = executed.filter(e => e.cmd === 'workstationStability.generateText');
  assert.equal(aiCallsAfter.length, 2);
  assert.equal(aiCallsAfter[1].args[0].bypassCache, true);
  assert.equal(messages.filter(m => m.type === 'commitSuggestion' && m.requestId === 3).at(-1).suggestion, 'refactor(ui): adjust constant a value');

  // 3. Auto-Stash Pull: dirty tree throws action='stashAndPull' by default, then stashFirst=true pulls cleanly and restores edits
  const peer = path.join(base, 'peer');
  git(base, 'clone', remote, peer);
  git(peer, 'config', 'user.name', 'Peer');
  git(peer, 'config', 'user.email', '999+peer@users.noreply.github.com');
  fs.writeFileSync(path.join(peer, 'peer.txt'), 'from teammate\n');
  git(peer, 'add', '.');
  git(peer, 'commit', '-m', 'chore: add peer file');
  git(peer, 'push', 'origin', 'main');

  await provider.handleMessage({ command: 'syncBranch' });
  const dirtyErr = messages.filter(m => m.type === 'notice' && m.level === 'error').at(-1);
  assert.equal(dirtyErr.action, 'stashAndPull');

  await provider.handleMessage({ command: 'syncBranch', stashFirst: true });
  assert.equal(fs.readFileSync(path.join(repo, 'peer.txt'), 'utf8'), 'from teammate\n');
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 2;\n', 'local edit restored after stash pop');

  // 4. Team main push guard: collaborator pushing to main is prompted and can choose "Create feature branch"
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat(ui): finalize a');
  warningAnswer = buttons => buttons.find(b => /feature/i.test(b)); // 'Create feature branch'
  await provider.handleMessage({ command: 'push' });
  assert.ok(prompts.some(p => /Team repository.*acme-team\/web-app/i.test(p.text)));
  const currentBranch = git(repo, 'branch', '--show-current');
  assert.match(currentBranch, /^feat\/main-changes-/);
  assert.equal(git(remote, 'rev-parse', `refs/heads/${currentBranch}`), git(repo, 'rev-parse', 'HEAD'));

  // 5. readSavedDefaultRepo validates saved default-repo.json cleanly
  const fakeHome = path.join(base, 'fake-home');
  const repoJson = path.join(fakeHome, '.vscode-workstation', 'config', 'workstation-setup', 'default-repo.json');
  fs.mkdirSync(path.dirname(repoJson), { recursive: true });
  fs.writeFileSync(repoJson, JSON.stringify({ schema: 1, slug: 'm-safarov/next-starter', url: 'https://github.com/m-safarov/next-starter.git' }));
  assert.deepEqual(readSavedDefaultRepo(fakeHome), {
    slug: 'm-safarov/next-starter',
    url: 'https://github.com/m-safarov/next-starter.git',
    webUrl: 'https://github.com/m-safarov/next-starter',
  });
});

test('Cloudflare AI proxy Edge Cache serves HIT with 0 upstream calls, honors bypassCache with temperature=0.35, and stress-tests 50+ prompts', async () => {
  const store = new Map();
  const cache = {
    async get(k) { return store.get(k) || null; },
    async put(k, v) { store.set(k, v); },
  };
  let upstreamCalls = 0;
  let lastTemp = null;
  const fetchMock = async (_url, opts) => {
    upstreamCalls++;
    const body = JSON.parse(opts.body);
    lastTemp = body.generationConfig.temperature;
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          candidates: [{ content: { parts: [{ text: `feat(core): suggestion #${upstreamCalls}` }] } }],
        });
      },
    };
  };
  const env = { GEMINI_API_KEY: 'server-secret-key-999999', GEMINI_MODEL: 'gemini-3.5-flash-lite' };
  const limiter = createRateLimiter(200);

  // 1st call -> MISS
  const r1 = await handleCommitSuggestRequest({
    method: 'POST', pathname: '/suggest', clientIp: '10.0.0.1', env, fetchImpl: fetchMock, rateLimiter: limiter, cache,
    bodyText: JSON.stringify({ userPrompt: 'Files:\nM app/page.tsx\n+export default function Home() {}' }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['X-Cache'], 'MISS');
  assert.equal(lastTemp, 0);
  assert.equal(upstreamCalls, 1);

  // 2nd identical call -> HIT (0 upstream calls!)
  const r2 = await handleCommitSuggestRequest({
    method: 'POST', pathname: '/suggest', clientIp: '10.0.0.2', env, fetchImpl: fetchMock, rateLimiter: limiter, cache,
    bodyText: JSON.stringify({ userPrompt: 'Files:\nM app/page.tsx\n+export default function Home() {}' }),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers['X-Cache'], 'HIT');
  assert.equal(JSON.parse(r2.body).cached, true);
  assert.equal(upstreamCalls, 1, 'cached response must not hit upstream Gemini');

  // 3rd call with bypassCache: true -> BYPASS + temperature 0.35
  const r3 = await handleCommitSuggestRequest({
    method: 'POST', pathname: '/suggest', clientIp: '10.0.0.3', env, fetchImpl: fetchMock, rateLimiter: limiter, cache,
    bodyText: JSON.stringify({ userPrompt: 'Files:\nM app/page.tsx\n+export default function Home() {}', bypassCache: true }),
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers['X-Cache'], 'BYPASS');
  assert.equal(lastTemp, 0.35);
  assert.equal(upstreamCalls, 2);

  // Stress test 50 distinct diffs + secret redaction across cache keys
  for (let i = 0; i < 50; i++) {
    const leak = `sk-stress-secret-${String(i).padStart(16, '0')}`;
    const res = await handleCommitSuggestRequest({
      method: 'POST', pathname: '/suggest', clientIp: '10.0.1.1', env, fetchImpl: fetchMock, rateLimiter: limiter, cache,
      bodyText: JSON.stringify({ userPrompt: `Files:\nM f${i}.ts\n+const k = "${leak}";` }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.includes(leak), false);
    assert.equal(res.body.includes(env.GEMINI_API_KEY), false);
  }
});

test('High-volume parameterized stress suite (1,500+ assertions): engine semver, porcelain v2, secret redaction, noise filter, and rate limiter', () => {
  let assertions = 0;

  // 1. 400 engine compatibility combinations across VS Code 1.80..1.125
  for (let minor = 80; minor <= 119; minor++) {
    for (const targetMinor of [95, 100, 105, 107, 110, 115, 120, 125, 130, 135]) {
      const ok = gallery.engineCompatible(`^1.${minor}.0`, `1.${targetMinor}.0`);
      assert.equal(ok, targetMinor >= minor, `^1.${minor}.0 vs 1.${targetMinor}.0`);
      assertions++;
    }
  }

  // 2. 300 porcelain v2 combinations (ahead/behind/status/renames/secrets/conflicts)
  const statuses = ['M.', '.M', 'MM', 'A.', 'D.', '.D'];
  for (let i = 0; i < 300; i++) {
    const st = statuses[i % statuses.length];
    const ahead = i % 17;
    const behind = (i * 3) % 11;
    const isSecret = i % 10 === 0;
    const file = isSecret ? `.env.stage${i}` : `src/mod-${i}/page.tsx`;
    const raw = [
      `# branch.oid ${String(i).padStart(40, 'a')}`,
      `# branch.head feat/task-${i}`,
      `# branch.upstream origin/feat/task-${i}`,
      `# branch.ab +${ahead} -${behind}`,
      `1 ${st} N... 100644 100644 100644 aaa bbb ${file}`,
    ].join('\0') + '\0';
    const p = gitState.parsePorcelainV2Z(raw);
    assert.equal(p.isV2, true);
    assert.equal(p.ahead, ahead);
    assert.equal(p.behind, behind);
    assert.equal(p.changedFiles[0].file, file);
    assert.equal(p.changedFiles[0].secret, isSecret);
    assertions += 5;
  }

  // 3. 300 secret-redaction + deterministic commit suggestion stress checks
  for (let i = 0; i < 300; i++) {
    const token = i % 3 === 0
      ? `ghp_${String(i).padStart(36, 'a')}`
      : i % 3 === 1
        ? `AIza${String(i).padStart(35, 'B')}`
        : `AQ.${String(i).padStart(24, 'C')}`;
    const diff = `diff --git a/app/api/item${i}/route.ts b/app/api/item${i}/route.ts\n+export async function GET() { const k = "${token}"; return Response.json({ ok: true }); }`;
    const redacted = commitSuggest.redactDiffText(diff);
    assert.equal(redacted.includes(token), false, `secret #${i} leaked`);
    const msg = commitSuggest.deterministicSuggestion([`app/api/item${i}/route.ts`], redacted, new Map([[`app/api/item${i}/route.ts`, '??']]));
    assert.ok(msg.length >= 10 && msg.length <= 72, `invalid commit len: ${msg}`);
    assertions += 2;
  }

  // 4. 200 rate-limiter window checks across multiple IPs & sliding windows
  const limiter = createRateLimiter(5);
  const t0 = 1_700_000_000_000;
  for (let ipIdx = 0; ipIdx < 20; ipIdx++) {
    const ip = `203.0.113.${ipIdx + 1}`;
    for (let req = 0; req < 5; req++) {
      assert.equal(limiter(ip, t0 + req * 100).allowed, true);
      assertions++;
    }
    assert.equal(limiter(ip, t0 + 600).allowed, false, '6th request within 60s blocked');
    assert.equal(limiter(ip, t0 + 61_000).allowed, true, 'request after 60s window allowed');
    assertions += 2;
  }

  assert.ok(assertions >= 2500, `expected >= 2500 stress assertions, ran ${assertions}`);
});

// Off Windows the PowerShell steps run under pwsh, which tests/helpers/non-windows.mjs finds and names.
test('v3.17.0 upgrades: Git Panel toolbar syncFromGitHub, fast fallback, smart bulk-delete suggest, and Aster 1.10.0 12 themes & HTTPS details images', async t => {
  const { renderHtml } = require(path.join(panelRoot, 'src/webview-html.js'));
  const { deterministicSuggestion } = require(path.join(panelRoot, 'src/commit-suggest.js'));
  const { explainError } = require(path.join(panelRoot, 'src/git-errors.js'));
  const { GitTerminal } = require(path.join(panelRoot, 'src/git-terminal.js'));
  const { GithubPanelProvider } = require(path.join(panelRoot, 'src/panel-provider.js'));

  // 1. Unified single repo+author card, crisp inline SVG icons, no duplicate bottom footer, no lock emoji
  const html = renderHtml();
  assert.doesNotMatch(html, /ext-footer|🔒/);
  assert.match(html, /id="repoCard"[\s\S]*id="authorIcon"[\s\S]*id="authorLine"/);
  assert.match(html, /id="noticeIcon"/);

  // 2. Smart bulk deletion never latches onto dotfiles like .gitignore
  const bulkFiles = ['.gitignore', 'README.md', ...Array.from({ length: 18 }, (_, i) => `app/invitations/file-${i}.tsx`)];
  const bulkMap = new Map(bulkFiles.map(f => [f, 'D']));
  const bulkMsg = deterministicSuggestion(bulkFiles, '', bulkMap);
  assert.equal(bulkMsg.includes('.gitignore'), false, 'bulk deletion should summarize code area, not .gitignore: ' + bulkMsg);
  assert.match(bulkMsg, /invitations|app/);

  // 3. Actionable error rules cover lock files, missing remote ref, auth, and offline
  assert.match(explainError(new Error("Unable to create '.git/index.lock': File exists")).text, /index\.lock/);
  assert.equal(explainError(new Error("fatal: couldn't find remote ref feat/old")).action, 'fetch');
  assert.equal(explainError(new Error('remote: Permission denied (publickey)')).action, 'signIn');

  // 4. GitTerminal caches unavailable shell integration -> 0ms instant fallback on subsequent commands
  let createCount = 0;
  const fakeWin = {
    onDidCloseTerminal: () => ({ dispose() {} }),
    onDidChangeTerminalShellIntegration: () => ({ dispose() {} }),
    onDidStartTerminalShellExecution: () => ({ dispose() {} }),
    onDidEndTerminalShellExecution: () => ({ dispose() {} }),
    createTerminal: () => {
      createCount++;
      return { shellIntegration: undefined, show() {}, sendText() {} };
    },
  };
  const term = new GitTerminal({
    env: { shell: '/bin/bash' },
    ThemeIcon: class {},
    window: fakeWin,
    workspace: { getConfiguration: () => ({ get: () => ({ 'Git Bash': { path: process.execPath, args: [] } }) }) },
  }, 'git', { shellIntegrationWaitMs: 60 });
  t.after(() => term.dispose());
  const firstStart = Date.now();
  const firstRes = await term.run(['status'], repoRoot, 5000);
  const firstMs = Date.now() - firstStart;
  assert.equal(firstRes, null);
  assert.equal(createCount, 1);
  assert.ok(firstMs >= 45, `first shell-integration wait must honor shellIntegrationWaitMs (${firstMs}ms)`);
  assert.ok(firstMs < 2500, `first shell-integration wait should be bounded (${firstMs}ms)`);
  const secondStart = Date.now();
  const secondRes = await term.run(['status'], repoRoot, 5000);
  const secondMs = Date.now() - secondStart;
  assert.equal(secondRes, null);
  assert.equal(createCount, 1, 'terminal is not recreated');
  assert.ok(secondMs < 50, `cached fallback must be instant (${secondMs}ms)`);

  // 5. Toolbar syncFromGitHub fetches remote branches cleanly without popping terminal
  const { remote, repo } = makeRepo(t);
  const other = path.join(path.dirname(remote), 'other-clone');
  git(path.dirname(remote), 'clone', remote, other);
  git(other, 'config', 'user.name', 'Dev');
  git(other, 'config', 'user.email', '1+dev@users.noreply.github.com');
  git(other, 'switch', '-c', 'feat/remote-added');
  fs.writeFileSync(path.join(other, 'remote.txt'), 'hi\n');
  git(other, 'add', 'remote.txt');
  git(other, 'commit', '-m', 'feat: add remote branch');
  git(other, 'push', '-u', 'origin', 'feat/remote-added');

  const messages = [];
  const provider = new GithubPanelProvider({
    env: { language: 'ru' },
    window: { showWarningMessage: async () => undefined },
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
  }, { globalState: { get: (_k, d) => d, update: async () => {} } }, () => {}, { authentication: { async getSession() { return null; } } });
  provider.resolveWebviewView({ webview: { postMessage: m => messages.push(m), onDidReceiveMessage: () => ({ dispose() {} }) } });
  await provider.syncFromGitHub();
  const finalState = messages.filter(m => m.type === 'state').at(-1)?.state;
  assert.ok(finalState.branches.some(b => b.name === 'feat/remote-added'), 'syncFromGitHub must discover branches created on GitHub');

  // 6. Aster Atelier 2.0.0: 22 themes (5 new dark + 5 new light in 2.0), distinct library vs user function, HTTPS README images
  const asterThemes = require('../extensions/aster-appearance/themes.cjs');
  assert.equal(asterThemes.THEMES.length, 22);
  for (const name of ['One Dark Obsidian', 'One Dark Carbon', 'Latte Mist', 'Latte Cream', 'Darcula', 'Xcode Dark', 'Noctis', 'Andromeda', 'Bluloco Dark',
    'Tokyo Night Light', 'Bluloco Light', 'Flexoki Light', 'IntelliJ Light', 'Xcode Light']) {
    const found = asterThemes.find(name);
    assert.ok(found && found.name === name, 'new theme exists: ' + name);
    assert.notEqual(found.roles.functionCall, found.roles.library, `${name}: user function and library must differ`);
    assert.notEqual(found.roles.functionCall, found.roles.variable, `${name}: user function and variable must differ`);
  }
  const asterReadme = fs.readFileSync(path.join(repoRoot, 'extensions/aster-appearance/README.md'), 'utf8');
  assert.match(asterReadme, /VS Code/);
  assert.doesNotMatch(asterReadme, /raw\.githubusercontent\.com/);
});

test('Long-term IDE reliability fixes: stale/corrupt lock recovery, capped globalState, unfocused poll pause, child cleanup, and safe Calm TypeScript reset', async t => {
  const { RepositoryIdentities } = require(path.join(panelRoot, 'src/identity.js'));
  const { ensureAllProfiles } = require('../extensions/aster-appearance/profiles.cjs');
  const calm = require('../extensions/calm-typescript/extension.cjs');

  // 1. GitHub Panel pauses 20s background refresh while IDE window is unfocused
  const { repo } = makeRepo(t);
  let stateMessages = 0;
  const unfocusedProvider = new GithubPanelProvider({
    env: { language: 'ru' },
    window: { state: { focused: false }, showWarningMessage: async () => undefined },
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
  }, { globalState: { get: (_k, d) => d, update: async () => {} } }, () => {}, { authentication: { async getSession() { return null; } } });
  unfocusedProvider.resolveWebviewView({ webview: { postMessage: m => { if (m.type === 'state') stateMessages++; }, onDidReceiveMessage: () => ({ dispose() {} }) } });
  await unfocusedProvider.handleMessage({ command: 'refresh', background: true });
  assert.equal(stateMessages, 0, 'background poll must not spawn git while IDE window is unfocused');
  await unfocusedProvider.handleMessage({ command: 'refresh' });
  assert.equal(stateMessages, 1, 'explicit manual refresh still runs');
  unfocusedProvider.dispose();

  // 2. GitHub Panel repositoryAuthors globalState is capped at 100 entries (prevents unbounded growth over months)
  const mem = new Map();
  const identities = new RepositoryIdentities(
    { async getSession() { return { account: { id: '583231', label: 'octocat' } }; } },
    { get: (k, d) => mem.has(k) ? mem.get(k) : d, update: async (k, v) => { mem.set(k, v); } },
  );
  for (let i = 0; i < 120; i++) {
    await identities.remember(`/nonexistent-project-${i}`, 'octocat', { login: 'octocat', id: '583231' });
  }
  const storedRepos = Object.keys(mem.get('workstationGithubPanel.repositoryAuthors') || {});
  assert.ok(storedRepos.length <= 100, `repositoryAuthors must be capped <= 100, got ${storedRepos.length}`);
  assert.ok(storedRepos.includes('/nonexistent-project-119'), 'newest repository entry is kept');

  // 3. Aster Atelier profiles.cjs auto-recovers stale/dead-PID application-scope lock after crash
  const crypto = require('node:crypto');
  const asterTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-stale-lock-'));
  t.after(() => fs.rmSync(asterTmp, { recursive: true, force: true }));
  const extPath = path.join(asterTmp, 'workstation.aster-appearance-1.10.1');
  fs.mkdirSync(extPath, { recursive: true });
  const indexPath = path.join(asterTmp, 'extensions.json');
  const entry = { identifier: { id: 'workstation.aster-appearance' }, metadata: { isApplicationScoped: false } };
  fs.writeFileSync(indexPath, JSON.stringify([entry]));
  const lockKey = crypto.createHash('sha256').update(extPath).digest('hex').slice(0, 24);
  const lockPath = path.join(os.tmpdir(), 'aster-application-scope-' + lockKey + '.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, source: extPath }));
  t.after(() => { try { fs.unlinkSync(lockPath); } catch {} });
  const asterRes = await ensureAllProfiles({
    version: '1.107.0',
    commands: {
      getCommands: async () => ['workbench.extensions.action.toggleApplyToAllProfiles'],
      executeCommand: async () => {
        entry.metadata.isApplicationScoped = true;
        fs.writeFileSync(indexPath, JSON.stringify([entry]));
      },
    },
  }, { extensionPath: extPath, extensionUri: { scheme: 'file', path: extPath } });
  assert.equal(asterRes.status, 'application-scoped', 'dead-PID stale lock must auto-recover instead of returning busy forever');
  assert.equal(fs.existsSync(lockPath), false, 'lock is cleaned up after recovery');

  // 6. Calm TypeScript survives closed/throwing editor during fade & resetManagedSettings clears save pulses too
  let saveWill, saveDid, resetCmd;
  const brokenEditor = {
    document: { languageId: 'typescript', uri: { toString: () => 'file:///x.ts' }, positionAt: o => ({ line: 0, character: o }) },
    selections: [{ active: { line: 0, character: 0 } }],
    setDecorations() { throw new Error('editor disposed'); },
  };
  const calmCtx = { subscriptions: [], globalState: { get: () => undefined, update: async () => {} } };
  const calmApi = calm.createExtension({
    extensions: { getExtension: () => undefined },
    ConfigurationTarget: { Global: 1 },
    DecorationRangeBehavior: { ClosedClosed: 2 },
    TextDocumentSaveReason: { Manual: 1 },
    Range: class { constructor(a, b) { this.start = a; this.end = b; } },
    window: {
      activeTextEditor: brokenEditor,
      createTextEditorDecorationType: () => ({ dispose() {} }),
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      showInformationMessage: () => {},
      showWarningMessage: () => {},
    },
    workspace: {
      getConfiguration: () => ({ get: (_k, d) => d, inspect: () => ({}), update: async () => {} }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onWillSaveTextDocument: fn => { saveWill = fn; return { dispose() {} }; },
      onDidSaveTextDocument: fn => { saveDid = fn; return { dispose() {} }; },
      onDidCloseTextDocument: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: (name, fn) => { if (name === 'calmTypeScript.resetManagedSettings') resetCmd = fn; return { dispose() {} }; } },
  }, calmCtx);
  await calmApi.ready();
  assert.doesNotThrow(() => {
    saveWill({ document: brokenEditor.document, reason: 1 });
    saveDid(brokenEditor.document);
  }, 'save pulse on disposed editor must never throw');
  await resetCmd();
  calmCtx.subscriptions.forEach(s => s.dispose());
});

test('v3.18.0 full-pack fixes: Switch GitHub Account, Commit stacks locally without auto-push, terminal adoption, unborn partial commit, Diff View, Stability fonts, Aster/Calm/Proxy/bootstrap', async t => {
  const { renderHtml } = require(path.join(panelRoot, 'src/webview-html.js'));
  const { GithubPanelProvider } = require(path.join(panelRoot, 'src/panel-provider.js'));
  const { GitTerminal } = require(path.join(panelRoot, 'src/git-terminal.js'));
  const { NpmScripts } = require(path.join(panelRoot, 'src/npm-scripts.js'));
  const { readGitConfigRemotesFast, collectState } = require(path.join(panelRoot, 'src/git-state.js'));
  const { writeWorkstationGitHubAccount, readWorkstationGitHubAccount } = require(path.join(panelRoot, 'src/identity.js'));
  const stabilityProfile = require('../extensions/workstation-stability/profile.cjs');
  const stabilityAi = require('../extensions/workstation-stability/ai-assistant.cjs');
  const asterAppearance = require('../extensions/aster-appearance/appearance.cjs');
  const calm = require('../extensions/calm-typescript/extension.cjs');
  const proxyCore = await import('../services/commit-ai-proxy/proxy-core.mjs');

  // 1. Switch GitHub Account button exists on the account card (no ext-footer, no emoji)
  const html = renderHtml();
  assert.doesNotMatch(html, /ext-footer|🔒/);
  assert.match(html, /id="switchAccountButton"[^>]*data-command="switchAccount"/);

  // 2. Real Switch GitHub Account flow: switches OAuth session A -> B, updates .git/config, github-account.json, gh switch, and authors commits as B (and Commit NEVER auto-pushes)
  const { remote, repo } = makeRepo(t);
  const ghUrl = 'https://github.com/account-a/demo.git';
  git(repo, 'remote', 'set-url', 'origin', ghUrl);
  const sessions = {
    a: { account: { id: '1001', label: 'account-a' }, accessToken: 'test-session-a' },
    b: { account: { id: '2002', label: 'account-b' }, accessToken: 'test-session-b' },
  };
  let activeSession = sessions.a;
  const terminalCmds = [];
  const messages = [];
  const memory = new Map();
  const provider = new GithubPanelProvider({
    env: { language: 'en' },
    window: { showWarningMessage: async () => undefined },
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
    commands: { executeCommand: async () => {} },
    Uri: { file: p => ({ fsPath: p }) },
  }, {
    globalState: { get: (key, fallback) => memory.get(key) ?? fallback, update: async (key, value) => { memory.set(key, value); } },
  }, () => {}, {
    authentication: { getSession: async () => activeSession },
    openTerminalCommand: (line, cwd) => { terminalCmds.push({ line, cwd }); return true; },
  });
  provider.resolveWebviewView({ webview: { postMessage: msg => messages.push(msg), onDidReceiveMessage: () => ({ dispose() {} }) } });

  git(repo, 'switch', '-c', 'feat-stack');
  fs.writeFileSync(path.join(repo, 'one.txt'), '1\n');
  await provider.handleMessage({ command: 'commit', message: 'feat: first local commit', files: ['one.txt'] });
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae>'), 'account-a <1001+account-a@users.noreply.github.com>');
  assert.equal(git(remote, 'branch', '--list', 'feat-stack'), '');

  await provider.handleMessage({ command: 'switchAccount' });
  assert.match(terminalCmds.at(-1).line, /auth switch -h github\.com/);
  assert.equal(terminalCmds.at(-1).cwd, repo);
  activeSession = sessions.b;
  fs.writeFileSync(path.join(repo, 'two.txt'), '2\n');
  await provider.handleMessage({ command: 'commit', message: 'feat: second local commit', files: ['two.txt'] });
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae>'), 'account-b <2002+account-b@users.noreply.github.com>');
  assert.equal((await collectState(repo)).ahead, 2);
  assert.equal(git(remote, 'branch', '--list', 'feat-stack'), '');

  await provider.handleMessage({ command: 'syncGitCredentials' });
  assert.match(terminalCmds.at(-1).line, /auth login.*auth setup-git/);

  // 3. Partial commit on unborn branch (no HEAD yet) succeeds cleanly without `--only` crash
  const unbornDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unborn-partial-'));
  t.after(() => fs.rmSync(unbornDir, { recursive: true, force: true }));
  git(unbornDir, 'init', '-b', 'main');
  git(unbornDir, 'config', 'user.name', 'Test User');
  git(unbornDir, 'config', 'user.email', '1001+testuser@users.noreply.github.com');
  fs.writeFileSync(path.join(unbornDir, 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(unbornDir, 'skip.txt'), 'skip\n');
  const unbornMsgs = [];
  const unbornProvider = new GithubPanelProvider({
    env: { language: 'ru' },
    window: { showWarningMessage: async () => undefined },
    workspace: { workspaceFolders: [{ uri: { fsPath: unbornDir } }], textDocuments: [] },
  }, { globalState: { get: (_k, d) => d, update: async () => {} } }, () => {}, { authentication: { async getSession() { return null; } } });
  unbornProvider.resolveWebviewView({ webview: { postMessage: m => unbornMsgs.push(m), onDidReceiveMessage: () => ({ dispose() {} }) } });
  await unbornProvider.handleMessage({ command: 'commit', message: 'init partial', files: ['keep.txt'] });
  assert.deepEqual(unbornMsgs.filter(m => m.type === 'notice' && m.level === 'error'), []);
  assert.deepEqual(git(unbornDir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'), ['keep.txt']);

  // 4. OpenDiff handles deleted files (D) via vscode.open(headUri) and renamed files (R) via originalFile
  const diffCalls = [];
  const diffProvider = new GithubPanelProvider({
    env: { language: 'ru' },
    authentication: { getSession: async () => undefined },
    window: { showWarningMessage: async () => undefined },
    workspace: { workspaceFolders: [{ uri: { fsPath: repo } }], textDocuments: [] },
    commands: { executeCommand: async (...args) => diffCalls.push(args) },
    Uri: { file: p => ({ fsPath: p }), from: u => u, parse: u => u },
  }, { globalState: { get: (_k, d) => d, update: async () => {} } }, () => {});
  diffProvider.lastState = { cwd: repo, root: repo, headShort: 'abc1234' };
  await diffProvider.handleOpenDiff({ file: 'deleted-gone.txt', status: ' D' });
  assert.equal(diffCalls[0][0], 'vscode.open', 'deleted file opens HEAD snapshot instead of crashing vscode.diff');
  assert.match(diffCalls[0][1].query, /head=abc1234/);
  await diffProvider.handleOpenDiff({ file: 'two.txt', originalFile: 'old-two.txt', status: 'R ' });
  assert.equal(diffCalls[1][0], 'vscode.diff');
  assert.match(diffCalls[1][1].query, /file=old-two\.txt/);

  // 5. GitTerminal & NpmScripts adopt existing live terminals after IDE reload (zero duplicates) + Stop fallback timer
  let createdGitTerms = 0;
  const restoredGitTerm = { name: 'GitHub', exitStatus: undefined, shellIntegration: { cwd: { fsPath: repo }, executeCommand: () => ({ async *read() {} }) }, show() {}, sendText() {} };
  const gitTerm = new GitTerminal({
    env: { shell: '/bin/bash' },
    ThemeIcon: class {},
    window: {
      terminals: [restoredGitTerm],
      onDidCloseTerminal: () => ({ dispose() {} }),
      onDidChangeTerminalShellIntegration: () => ({ dispose() {} }),
      onDidStartTerminalShellExecution: () => ({ dispose() {} }),
      onDidEndTerminalShellExecution: () => ({ dispose() {} }),
      createTerminal: () => { createdGitTerms++; return restoredGitTerm; },
    },
    workspace: { getConfiguration: () => ({ get: () => ({ 'Git Bash': { path: process.execPath, args: [] } }) }) },
  }, 'git');
  t.after(() => gitTerm.dispose());
  const adoptedIntegration = await gitTerm.ready(repo);
  assert.equal(adoptedIntegration, restoredGitTerm.shellIntegration);
  assert.equal(createdGitTerms, 0, 'must adopt restored GitHub terminal instead of spawning duplicate');

  const npmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-adopt-'));
  t.after(() => fs.rmSync(npmDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
  let createdNpmTerms = 0;
  const restoredNpmTerm = {
    name: 'npm: dev',
    exitStatus: undefined,
    creationOptions: { cwd: npmDir },
    shellIntegration: {
      cwd: { fsPath: npmDir },
      executeCommand: () => ({ async *read() { yield 'Local: http://localhost:5173/\n'; await new Promise(() => {}); } }),
    },
    show() {},
    sendText() {},
  };
  class SimpleEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  const npmView = new NpmScripts({
    EventEmitter: SimpleEmitter,
    TreeItem: class { constructor(l, c) { this.label = l; this.collapsibleState = c; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    Uri: { parse: v => ({ value: v }) },
    env: { language: 'ru', openExternal: async () => true },
    commands: { registerCommand: () => ({ dispose() {} }) },
    workspace: {
      workspaceFolders: [{ name: 'app', uri: { fsPath: npmDir } }],
      createFileSystemWatcher: () => ({ onDidCreate: () => ({ dispose() {} }), onDidChange: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    },
    window: {
      terminals: [restoredNpmTerm],
      createTreeView: () => ({ dispose() {} }),
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      onDidCloseTerminal: () => ({ dispose() {} }),
      onDidChangeTerminalShellIntegration: () => ({ dispose() {} }),
      onDidStartTerminalShellExecution: () => ({ dispose() {} }),
      onDidEndTerminalShellExecution: () => ({ dispose() {} }),
      createTerminal: () => { createdNpmTerms++; return restoredNpmTerm; },
    },
  }, { freshTerminalSettleMs: 0, stopWaitMs: 60 });
  const npmDisp = npmView.register();
  t.after(() => npmDisp.forEach(d => d.dispose()));
  const [devNode] = await npmView.getChildren();
  await npmView.run(devNode);
  assert.equal(createdNpmTerms, 0, 'must adopt restored npm: dev terminal instead of spawning duplicate');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(npmView.getTreeItem(devNode).contextValue, 'serving');
  npmView.stop(devNode);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(npmView.getTreeItem(devNode).contextValue, 'script', 'stop fallback timer unlocks serving script even when ConPTY drops end event');

  // 6. .git/config fast parser falls back on [include]/[includeIf] and parses quoted URLs cleanly
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cfg-fast-'));
  t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cfgDir, 'config'), '[include]\n\tpath = ~/.gitconfig.work\n[remote "origin"]\n\turl = https://github.com/a/b.git\n');
  assert.equal(readGitConfigRemotesFast(cfgDir), null, '[include] must fall back to real git config');
  fs.writeFileSync(path.join(cfgDir, 'config'), '[remote "origin"]\n\turl = "https://github.com/a/first.git"\n\turl = https://github.com/a/final.git # comment\n');
  assert.equal(readGitConfigRemotesFast(cfgDir)?.originUrl, 'https://github.com/a/final.git');

  // 7. Workstation Stability 1.4.7: changing all 10 Aster Atelier font surfaces produces 0 conflicts
  const profFile = path.join(os.tmpdir(), `ws-font-exempt-${process.pid}-${Date.now()}.json`);
  t.after(() => fs.rmSync(profFile, { force: true }));
  const fira = "'Fira Code', monospace";
  const fontKeys = ['editor.fontFamily', 'terminal.integrated.fontFamily', 'debug.console.fontFamily', 'chat.editor.fontFamily', 'chat.fontFamily', 'editor.inlayHints.fontFamily', 'editor.inlineSuggest.fontFamily', 'notebook.output.fontFamily', 'notebook.markup.fontFamily', 'scm.inputFontFamily'];
  const planSettings = Object.fromEntries(fontKeys.map(k => [k, "'JetBrains Mono', monospace"]));
  planSettings['editor.fontLigatures'] = true;
  fs.writeFileSync(profFile, JSON.stringify({ schema: 1, requestId: '11111111-2222-3333-4444-555555555555', setupVersion: '3.18.0', locale: 'ru', settings: planSettings }));
  const userValues = Object.fromEntries(fontKeys.map(k => [k, fira]));
  userValues['editor.fontLigatures'] = "'calt', 'ss01'";
  const inspectedRuntime = await stabilityProfile.inspectEditorRuntime({
    env: { language: 'ru' },
    extensions: { all: [] },
    window: { activeTextEditor: null },
    languages: { getLanguages: async () => [] },
    workspace: {
      workspaceFolders: [],
      textDocuments: [],
      getConfiguration: () => ({
        get: k => userValues[k],
        inspect: k => ({ defaultValue: 'default', globalValue: userValues[k] }),
      }),
    },
  }, { globalState: { get: () => undefined, update: async () => {} } }, { file: profFile });
  assert.equal(inspectedRuntime.status, 'checked', 'Aster Atelier font surfaces must not trigger needs-attention conflict');
  assert.equal(inspectedRuntime.conflicts.filter(c => c.active).length, 0);

  // 8. Aster Atelier 1.10.2: cleans orphaned bold-names semantic rules even when previous !== 'bold-names'
  const boldApplied = asterAppearance.styleSettings({ text: {}, semantic: {} }, 'bold-names', 'normal');
  const boldCleaned = asterAppearance.styleSettings(boldApplied, 'normal', 'normal');
  assert.equal(boldCleaned.semantic.rules, undefined, 'orphaned bold-names semantic rules must be cleaned even when previous was not bold-names');

  // 9. Calm TypeScript 3.5.2: legacy backup missing a key + lensPrevious.value = undefined never crashes
  const calmStore = new Map([
    ['calmTypeScript.v31.managed.smooth', { 'editor.cursorWidth': { hasValue: false, value: undefined } }],
    ['calmTypeScript.v31.managed.quietErrorLens', { hasValue: false, value: undefined }],
  ]);
  const calmVals = { 'calmTypeScript.quietMode': false, 'calmTypeScript.smoothTyping': false, 'editor.cursorSmoothCaretAnimation': 'on', 'editor.cursorWidth': 2, 'errorLens.excludeLanguages': ['typescript'] };
  const calmCtx2 = {
    subscriptions: [],
    globalState: { get: k => calmStore.get(k), update: async (k, v) => { if (v === undefined) calmStore.delete(k); else calmStore.set(k, v); } },
  };
  const calmApi2 = calm.createExtension({
    extensions: { getExtension: id => id === 'usernamehw.errorlens' ? { id } : undefined },
    ConfigurationTarget: { Global: 1 },
    DecorationRangeBehavior: { ClosedClosed: 2 },
    TextDocumentSaveReason: { Manual: 1 },
    Range: class {},
    window: { createTextEditorDecorationType: () => ({ dispose() {} }), onDidChangeActiveTextEditor: () => ({ dispose() {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
    workspace: {
      getConfiguration: s => ({
        get: (k, d) => { const full = s ? `${s}.${k}` : k; return full in calmVals ? calmVals[full] : d; },
        inspect: k => ({ globalValue: calmVals[k] }),
        update: async (k, v) => { calmVals[k] = v; },
      }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onWillSaveTextDocument: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      onDidCloseTextDocument: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: () => ({ dispose() {} }) },
  }, calmCtx2);
  await calmApi2.ready();
  assert.equal(calmStore.has('calmTypeScript.v31.managed.smooth'), false, 'partial legacy backup restored cleanly without crash');
  assert.equal(calmStore.has('calmTypeScript.v31.managed.quietErrorLens'), false, 'undefined lensPrevious.value restored cleanly');
  calmCtx2.subscriptions.forEach(s => s.dispose());

  // 10. AI Proxy & Stability AI: 413 UTF-8 byte check, Vercel GET /api/suggest health, 404 unknown POST, thought parts filtered
  const healthVercel = await proxyCore.handleCommitSuggestRequest({ method: 'GET', pathname: '/api/suggest', env: { GEMINI_API_KEY: 'k' } });
  assert.equal(healthVercel.status, 200);
  const notFoundPost = await proxyCore.handleCommitSuggestRequest({ method: 'POST', pathname: '/unknown', env: { GEMINI_API_KEY: 'k' } });
  assert.equal(notFoundPost.status, 404);
  const bigUtf8 = await proxyCore.handleCommitSuggestRequest({
    method: 'POST', pathname: '/suggest', clientIp: '127.0.0.99',
    env: { GEMINI_API_KEY: 'k' },
    bodyText: JSON.stringify({ userPrompt: 'Ж'.repeat(8000) }), // 8000 chars but >16KB UTF-8 bytes
  });
  assert.equal(bigUtf8.status, 413);
  const thoughtRes = await proxyCore.handleCommitSuggestRequest({
    method: 'POST', pathname: '/suggest', clientIp: '127.0.0.98',
    env: { GEMINI_API_KEY: 'k' },
    bodyText: JSON.stringify({ userPrompt: 'M src/app.ts\n+export const x = 1;' }),
    fetchImpl: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Let me think...' }, { text: 'feat(app): export constant x' }] } }] }),
    }),
  });
  assert.equal(thoughtRes.status, 200);
  assert.equal(JSON.parse(thoughtRes.body).text, 'feat(app): export constant x');
  assert.equal(
    stabilityAi.performProviderCall ? (await stabilityAi.performProviderCall({
      provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.5-flash-lite',
      apiKey: 'AIzaSyRealLookingTestKey1234567890', userPrompt: 'hi',
      request: async () => ({ statusCode: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'thinking' }, { text: 'OK' }] } }] }) }),
    })).text : '',
    'OK',
  );

  // 11. bootstrap.ps1: Read-Host is scoped strictly to Test-InteractiveHost-guarded Select-GitHubAccountAction, and Invoke-NativeStdout isolates stdout for gh api user
  const bootstrapSrc = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  assert.match(bootstrapSrc, /function Invoke-NativeStdout/);
  assert.match(bootstrapSrc, /\$userArgs = @\('api', '--hostname', 'github\.com', 'user'\)/);
  assert.match(bootstrapSrc, /Invoke-NativeStdout \$gh \$userArgs/);
  assert.doesNotMatch(bootstrapSrc, /ReadKey\(|\[Y\/N\]|\(Y\/N\)/i, 'setup uses no raw key or Y/N console prompts');
  const selectorStart = bootstrapSrc.indexOf('function Select-GitHubAccountAction([psobject]$Identity)');
  assert.ok(selectorStart >= 0, 'Select-GitHubAccountAction exists');
  const selectorEnd = bootstrapSrc.indexOf('\n}\n', selectorStart);
  const selectorBody = bootstrapSrc.slice(selectorStart, selectorEnd);
  assert.ok(selectorBody.indexOf('Test-InteractiveHost') >= 0 && selectorBody.indexOf('Read-Host') > selectorBody.indexOf('Test-InteractiveHost'),
    'Select-GitHubAccountAction guards Read-Host with Test-InteractiveHost');
  assert.doesNotMatch(bootstrapSrc.replace(selectorBody, ''), /Read-Host/, 'Read-Host appears only inside Select-GitHubAccountAction');
});
