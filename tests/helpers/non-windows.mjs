// Loaded before every test file (`node --import`, see the "test" script in
// package.json). The setup itself runs on Windows only, so a test run on Linux
// or macOS (a cloud session) needs the Windows tools it calls:
// System32\tar.exe, which unpacks the bundled VSIX files, npm.cmd (Doctor),
// powershell.exe (pwsh, where it is installed) and Git Bash (GIT_BASH_PATH,
// the system bash). They are stood in for in a temporary folder that is removed
// when the run ends; on Windows nothing changes. Node 24 is checked first, so an
// older Node gives one clear message instead of dozens of failing tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 24) {
  const hint = fs.existsSync('/opt/node24/bin/node') ? ' Run: PATH=/opt/node24/bin:$PATH npm test' : '';
  console.error('The tests need Node.js 24 or newer; this is ' + process.version + '.' + hint);
  process.exit(1);
}

if (process.platform !== 'win32' && !process.env.WORKSTATION_FAKE_WINDOWS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-fake-windows-'));
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  const script = (file, target) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\nexec ' + target + ' "$@"\n', { mode: 0o755 });
  };
  const unzip = fileURLToPath(new URL('./unzip-stdin.cjs', import.meta.url));
  script(path.join(root, 'System32', 'tar.exe'), quote(process.execPath) + ' ' + quote(unzip));
  const executable = file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } };
  const find = name => (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, name)).find(executable);
  const npm = find('npm'), pwsh = find('pwsh'), bash = find('bash');
  if (npm) script(path.join(root, 'bin', 'npm.cmd'), quote(npm));
  if (pwsh) {
    script(path.join(root, 'bin', 'powershell.exe'), quote(pwsh));
    process.env.WORKSTATION_POWERSHELL = pwsh;
  }
  if (bash && !process.env.GIT_BASH_PATH) process.env.GIT_BASH_PATH = bash;
  // Test files run in child processes and inherit these values.
  process.env.SystemRoot = root;
  process.env.PATH = path.join(root, 'bin') + path.delimiter + (process.env.PATH || '');
  process.env.WORKSTATION_FAKE_WINDOWS = root;
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
}
