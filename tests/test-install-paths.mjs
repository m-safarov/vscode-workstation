import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getEnvironmentPaths } = require('../lib/paths.js');
const { expectedSettings, homeTemplate } = require('../lib/profile-settings.js');
const { runInstaller } = require('../lib/installer.js');
const { installCustomGithubPanel } = require('../lib/extensions.js');
const repoRoot = path.resolve(import.meta.dirname, '..');

const STABLE_PRODUCT = { nameShort: 'Code', applicationName: 'code', dataFolderName: '.vscode', quality: 'stable' };

function windows(files, { located = [], running = [], registered = [], env = {}, content = {},
  gitWhere = 'D:\\Tools\\Git\\mingw64\\bin\\git.exe', gitExecPath = '', gitRegistry = '' } = {}) {
  const normalize = file => path.win32.normalize(file).toLowerCase();
  const present = new Set([...files, ...Object.keys(content)].map(normalize));
  const overrides = new Map(Object.entries(content).map(([file, text]) => [normalize(file), text]));
  for (const file of files) {
    const parent = path.win32.dirname(file);
    const root = path.win32.basename(parent) === 'bin' ? path.win32.dirname(parent) : parent;
    if (/^Microsoft VS Code$/i.test(path.win32.basename(root))) present.add(normalize(path.win32.join(root, 'resources/app/product.json')));
  }
  return {
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\Test User', APPDATA: 'C:\\Users\\Test User\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Test User\\AppData\\Local', ProgramFiles: 'C:\\Program Files', ...env },
    existsSync: file => present.has(normalize(file)),
    readFileSync(file) {
      if (overrides.has(normalize(file))) return overrides.get(normalize(file));
      if (!present.has(normalize(file)) || path.win32.basename(file) !== 'product.json') throw new Error('No fixture file at ' + file);
      return JSON.stringify(STABLE_PRODUCT);
    },
    readdirSync(root) {
      const prefix = normalize(root) + '\\';
      return [...new Set([...present].filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length).split('\\')[0]))];
    },
    execFileSync(command, args) {
      if (command === 'where.exe') return args[0] === 'git.exe' ? gitWhere : located.join('\r\n');
      if (args?.[0] === '--exec-path') {
        if (gitExecPath) return gitExecPath;
        throw new Error('no exec-path');
      }
      if (command === 'reg.exe') {
        if (gitRegistry) return `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    ${gitRegistry}\r\n`;
        throw new Error('registry key not found');
      }
      assert.equal(command, 'powershell.exe');
      return JSON.stringify([...running, ...registered]);
    },
  };
}

for (const drive of ['C', 'D']) {
  for (const launcher of ['bin/code.cmd', 'Code.exe']) {
    test(`Windows ${drive}: discovers ${launcher} and keeps the user profile separate`, () => {
      const root = `${drive}:\\Custom Apps\\Microsoft VS Code`;
      const cli = path.win32.join(root, launcher);
      const gitBash = 'D:\\Tools\\Git\\bin\\bash.exe';
      const io = windows([cli, gitBash], { located: [cli] });
      const env = getEnvironmentPaths({}, io);
      assert.equal(env.cliPath, cli);
      assert.equal(env.ideRoot, root);
      assert.equal(env.appRoot, path.win32.join(root, 'resources/app'));
      assert.equal(env.settingsJson, 'C:\\Users\\Test User\\AppData\\Roaming\\Code\\User\\settings.json');
      assert.equal(env.mcpJson, 'C:\\Users\\Test User\\AppData\\Roaming\\Code\\User\\mcp.json');
      assert.equal(env.gitBashPath, gitBash);
      const settings = expectedSettings(env);
      assert.ok(!Object.keys(settings).some(key => key.startsWith('jellyCursor.')), 'the retired extension gets no settings');
      assert.equal(settings['terminal.integrated.profiles.windows']['Git Bash'].path, gitBash);
      const mcp = JSON.parse(homeTemplate({ ...env, nodeExe: 'D:\\Node Runtime\\node.exe' }, 'config/mcp/active.template.json'));
      assert.equal(mcp.servers['chrome-devtools-mcp'].command, 'D:/Node Runtime/node.exe');
    });
  }
}

test('The running D: editor wins over an older C: installation on PATH', () => {
  const current = 'D:\\Apps\\Microsoft VS Code', old = 'C:\\Program Files\\Microsoft VS Code';
  const executable = path.win32.join(current, 'Code.exe');
  const cli = path.win32.join(current, 'bin/code.cmd');
  const previous = path.win32.join(old, 'bin/code.cmd');
  const env = getEnvironmentPaths({}, windows([executable, cli, previous], { running: [executable], located: [previous] }));
  assert.equal(env.ideRoot, current);
  assert.equal(env.cliPath, cli);
});

test('A registered D: installation is found without PATH or the default C: directory', () => {
  const root = 'D:\\Installed Apps\\Microsoft VS Code';
  const cli = path.win32.join(root, 'bin/code.cmd');
  const env = getEnvironmentPaths({}, windows([cli], { registered: ['"' + path.win32.join(root, 'Code.exe') + '",0'] }));
  assert.equal(env.ideRoot, root);
  assert.equal(env.cliPath, cli);
});

test('A cold Windows editor and registry probe retries only its timeout with a bounded budget', () => {
  const root = 'D:\\Apps\\Microsoft VS Code';
  const cli = path.win32.join(root, 'bin/code.cmd');
  for (const permanent of [false, true]) {
    const io = windows([cli], { registered: [root] });
    const original = io.execFileSync;
    const budgets = [];
    io.execFileSync = (command, args, options) => {
      if (command === 'powershell.exe') {
        budgets.push(options.timeout);
        if (permanent || budgets.length === 1) throw Object.assign(new Error('cold registry'), { code: 'ETIMEDOUT' });
      }
      return original(command, args, options);
    };
    const result = getEnvironmentPaths({}, io);
    assert.deepEqual(budgets, [5000, 30000]);
    assert.equal(result.ideRoot, permanent ? null : root);
  }
});

test('An unrelated code.cmd wrapper on PATH is not mistaken for the registered editor on D:', () => {
  const wrapper = 'C:\\Tools\\bin\\code.cmd';
  const root = 'D:\\Apps\\Microsoft VS Code';
  const cli = path.win32.join(root, 'bin/code.cmd');
  const env = getEnvironmentPaths({}, windows([wrapper, cli], { located: [wrapper], registered: [root] }));
  assert.equal(env.cliPath, cli);
  assert.equal(env.ideRoot, root);
  assert.equal(getEnvironmentPaths({}, windows([wrapper], { located: [wrapper] })).cliPath, null);
});

test('A registered nested D: editor wins over an abandoned C: copy in the default folder and PATH', () => {
  const current = 'D:\\Барномаҳои ман\\Tools (current)\\My editor';
  const cli = path.win32.join(current, 'bin/code.cmd');
  const previous = 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd';
  const metadata = path.win32.join(current, 'resources/app/product.json');
  const env = getEnvironmentPaths({}, windows([cli, metadata, previous], { registered: [current], located: [previous] }));
  assert.equal(env.ideRoot, current);
  assert.equal(env.cliPath, cli);
});

test('Standard Program Files detection works on a relocated system drive', () => {
  const cli = 'D:\\Program Files\\Microsoft VS Code\\bin\\code.cmd';
  const env = getEnvironmentPaths({}, windows([cli], { env: { ProgramFiles: 'D:\\Program Files', SystemDrive: 'D:' } }));
  assert.equal(env.cliPath, cli);
  assert.equal(env.ideRoot, 'D:\\Program Files\\Microsoft VS Code');
});

test('A D: user profile and redirected APPDATA are honored with the IDE on C:', () => {
  const cli = 'C:\\Apps\\Microsoft VS Code\\bin\\code.cmd';
  const env = getEnvironmentPaths({}, windows([cli], { located: [cli], env: { USERPROFILE: 'D:\\Users\\Test User', APPDATA: 'D:\\Roaming', LOCALAPPDATA: 'D:\\Local' } }));
  assert.equal(env.settingsJson, 'D:\\Roaming\\Code\\User\\settings.json');
  assert.equal(env.extensionsDir, 'D:\\Users\\Test User\\.vscode\\extensions');
  assert.equal(env.backupsDir, 'D:\\Users\\Test User\\.vscode-workstation\\backups');
  assert.equal(env.ideRoot, 'C:\\Apps\\Microsoft VS Code');
});

test('An unregistered installation can use an explicit root without falling back to another drive', () => {
  const cli = 'D:\\Portable Apps\\Microsoft VS Code\\bin\\code.cmd';
  const io = windows([cli], { env: { VSCODE_INSTALL_DIR: 'D:\\Portable Apps\\Microsoft VS Code' } });
  assert.equal(getEnvironmentPaths({}, io).cliPath, cli);
  io.env.VSCODE_INSTALL_DIR = 'D:\\Missing App';
  assert.throws(() => getEnvironmentPaths({}, io), /VS Code Stable executable not found/);
});

for (const drive of ['C', 'D', 'E']) {
  for (const discovery of ['running', 'located', 'registered', 'explicit']) {
    test(`${discovery} discovery accepts a nested ${drive}: application and spaces or Tajik letters`, () => {
      const root = `${drive}:\\Барномаҳои ман\\Tools (current)\\Editor build\\My editor`;
      const cli = path.win32.join(root, 'bin/code.cmd');
      const executable = path.win32.join(root, 'Code.exe');
      const active = 'f001122334';
      const inactive = '0011223344';
      const appRoot = path.win32.join(root, active, 'resources/app');
      const options = { content: { [cli]: `%~dp0..\\${active}\\resources\\app\\out\\cli.js` } };
      if (discovery === 'running') options.running = [executable];
      if (discovery === 'located') options.located = [cli];
      if (discovery === 'registered') options.registered = ['"' + executable + '",0'];
      if (discovery === 'explicit') options.env = { VSCODE_INSTALL_DIR: root };
      const files = [cli, executable, path.win32.join(appRoot, 'product.json'), path.win32.join(root, inactive, 'resources/app/product.json')];
      const env = getEnvironmentPaths({}, windows(files, options));
      assert.equal(env.ideRoot, root);
      assert.equal(env.cliPath, cli);
      assert.equal(env.appRoot, appRoot, 'the active launcher wins over an older versioned bundle');
      assert.equal(env.settingsJson, 'C:\\Users\\Test User\\AppData\\Roaming\\Code\\User\\settings.json');
      assert.equal(env.extensionsDir, 'C:\\Users\\Test User\\.vscode\\extensions');
      assert.equal(env.argvJson, 'C:\\Users\\Test User\\.vscode\\argv.json');
    });
  }
}

test('An explicit relative or missing VS Code folder never silently selects another installation', () => {
  const cli = 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd';
  for (const invalid of ['relative/Editor', 'D:Editor', '\\Apps\\Editor']) {
    assert.throws(() => getEnvironmentPaths({}, windows([cli], { env: { VSCODE_INSTALL_DIR: invalid } })), /absolute installation folder/);
  }
  assert.throws(() => getEnvironmentPaths({}, windows([cli], { env: { VSCODE_INSTALL_DIR: 'D:\\Absent Editor' } })), /executable not found/);
});

test('An interrupted versioned VS Code update does not use the older application bundle', () => {
  const root = 'D:\\Nested\\Broken Install';
  const cli = path.win32.join(root, 'bin/code.cmd');
  const oldProduct = path.win32.join(root, '0011223344/resources/app/product.json');
  const io = windows([cli, oldProduct], { env: { VSCODE_INSTALL_DIR: root },
    content: { [cli]: '%~dp0..\\f001122334\\resources\\app\\out\\cli.js' } });
  assert.throws(() => getEnvironmentPaths({}, io), /VS Code Stable executable not found/);
});

test('Closed editor discovery also queries Windows App Paths registration', () => {
  const root = 'D:\\Custom nested apps\\Муҳит\\My editor';
  const cli = path.win32.join(root, 'bin/code.cmd');
  const address = path.win32.join(root, 'Code.exe');
  const io = windows([cli, path.win32.join(root, 'resources/app/product.json')], { registered: [address] });
  const original = io.execFileSync;
  io.execFileSync = (command, args, options) => {
    if (command === 'powershell.exe') {
      assert.match(args.at(-1), /App Paths\\Code\.exe/);
      assert.match(args.at(-1), /\$key\.GetValue\(''\)/);
    }
    return original(command, args, options);
  };
  assert.equal(getEnvironmentPaths({}, io).cliPath, cli);
});

test('Standalone and Insiders product metadata cannot redirect the Stable profile', () => {
  const other = 'D:\\Apps\\VS Code Preview';
  const otherCli = path.win32.join(other, 'bin/code.cmd');
  const root = 'C:\\Program Files\\Microsoft VS Code';
  const cli = path.win32.join(root, 'bin/code.cmd');
  for (const product of [{ ...STABLE_PRODUCT, quality: 'insider' }, { nameShort: 'Other editor', applicationName: 'other', dataFolderName: '.other', quality: 'stable' }]) {
    const io = windows([otherCli, cli], { located: [otherCli], running: [path.win32.join(other, 'Code.exe')], registered: [other],
      content: { [path.win32.join(other, 'resources/app/product.json')]: JSON.stringify(product) } });
    const env = getEnvironmentPaths({}, io);
    assert.equal(env.cliPath, cli);
    assert.equal(env.userDataName, 'Code');
    assert.equal(env.argvJson, 'C:\\Users\\Test User\\.vscode\\argv.json');
  }
});

test('Portable VS Code uses its own data, extensions, argv and MCP; tests can explicitly isolate the profile', () => {
  const root = 'D:\\Portable Apps\\Microsoft VS Code';
  const cli = path.win32.join(root, 'bin/code.cmd');
  const data = path.win32.join(root, 'data');
  const io = windows([cli, data], { env: { VSCODE_INSTALL_DIR: root } });
  const env = getEnvironmentPaths({}, io);
  assert.equal(env.portableData, data);
  assert.equal(env.settingsJson, path.win32.join(data, 'user-data/User/settings.json'));
  assert.equal(env.mcpJson, path.win32.join(data, 'user-data/User/mcp.json'));
  assert.equal(env.extensionsDir, path.win32.join(data, 'extensions'));
  assert.equal(env.argvJson, path.win32.join(data, 'argv.json'));
  const isolated = getEnvironmentPaths({ cliPath: cli, userProfile: 'C:\\Sandbox' }, io);
  assert.equal(isolated.portableData, null);
  assert.equal(isolated.settingsJson, 'C:\\Sandbox\\AppData\\Roaming\\Code\\User\\settings.json');
});

for (const drive of ['C', 'D']) test(`Real filesystem install uses an IDE root on drive-${drive} and user files on drive-C`, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workstation-install-drive-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ide = path.join(base, 'drive-' + drive, 'Барномаҳои ман', 'Tools (current)', 'My editor');
  const userProfile = path.join(base, 'drive-C', 'Users', 'Test User');
  const cliPath = path.join(ide, 'Code.exe');
  const gitBashPath = path.join(base, 'Git with spaces', 'bin', 'bash.exe');
  const workbench = path.join(ide, 'resources/app/out/vs/code/electron-browser/workbench/workbench.html');
  for (const [file, text] of [[cliPath, 'fixture'], [gitBashPath, 'fixture'], [workbench, '<html></html>'],
    [path.join(ide, 'resources/app/product.json'), JSON.stringify(STABLE_PRODUCT)], [path.join(ide, 'resources/app/package.json'), '{"version":"1.149.0"}']]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const customRoots = { userProfile, cliPath, gitBashPath };
  const env = getEnvironmentPaths(customRoots);
  assert.equal(env.ideRoot, ide);
  const options = { customRoots, skipExtensions: true, skipAgentBrowser: true, skipFont: true, skipPermissions: true, log() {} };
  const result = runInstaller(options);
  assert.equal(result.success, true, result.failures.join('; '));
  const settings = JSON.parse(fs.readFileSync(env.settingsJson, 'utf8'));
  assert.equal(fs.readFileSync(workbench, 'utf8'), '<html></html>', 'native VS Code assets remain unmodified');
  assert.ok(!Object.keys(settings).some(key => key.startsWith('jellyCursor.')));
  assert.equal(settings['typescript.validate.enable'], true);
  assert.ok(fs.existsSync(env.mcpJson));
  assert.equal(fs.existsSync(path.join(env.localAppData, 'Programs/Microsoft VS Code')), false);
  assert.equal(runInstaller(options).success, true);
});

test('GitHub Panel installation receives the resolved D: CLI and C: extension directory', () => {
  const cli = 'D:\\Apps\\Microsoft VS Code\\bin\\code.cmd';
  const destination = 'C:\\Users\\Test User\\.vscode\\extensions';
  const source = path.join(repoRoot, 'extensions/git-branch-panel');
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  let launched = false;
  const result = installCustomGithubPanel(cli, destination, source, {
    platform: 'win32', log() {},
    run(command, args) {
      launched = true;
      assert.equal(command, 'powershell.exe');
      assert.equal(args[args.indexOf('-CliPath') + 1], cli);
      assert.equal(args[args.indexOf('-ExtensionsDir') + 1], destination);
      return { status: 0 };
    },
    listInstalled(received) {
      assert.equal(received, cli);
      return [{ id: manifest.publisher + '.' + manifest.name, version: manifest.version }];
    },
  });
  assert.equal(launched, true);
  assert.equal(result.success, true);
});

test('README gives exactly two Windows PowerShell commands for VS Code Stable, with quiet completion in both modes', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const entry = fs.readFileSync(path.join(repoRoot, 'bin/workstation-setup.js'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  assert.match(entry, /quietCompletion:\s*false/);
  assert.match(readme, /Windows PowerShell/);
  assert.match(readme, /Visual Studio Code Stable/);
  const commands = [...readme.matchAll(/^(~{3}|`{3})powershell[^\S\r\n]*\r?\n([\s\S]*?)^\1[^\S\r\n]*$/gm)].map(match => match[2]);
  assert.deepEqual(commands.map(command => command.includes('-CleanExtensions')), [true, false]);
  for (const command of commands) {
    assert.match(command, /https:\/\/api\.github\.com\/repositories\/1482672623/);
    assert.match(command, /\/commits\/main/);
    assert.match(command, /\/contents\/scripts\/bootstrap\.ps1\?ref=\$commit/);
    assert.match(command, /powershell\.exe -NoProfile -ExecutionPolicy Bypass -File \$launcher -PinnedCommit \$commit/);
    assert.doesNotMatch(command, /-LocalSource|Invoke-Expression/);
  }
  assert.match(bootstrap, /'install', '--quiet-completion'/);
  assert.match(bootstrap, /if \(\$CleanExtensions\) \{ '--clean-extensions', '--reset-profile' \} else \{ '--apply-profile' \}/);
  assert.match(bootstrap, /TERM_PROGRAM/);
  assert.doesNotMatch(bootstrap, /\[switch\]\$(?:QuietCompletion|RulesOnly)/);
  assert.doesNotMatch(readme, /bootstrap-macos|bootstrap\.sh/);
});

test('README documents shared terminal GitHub login and the order of the two installation modes', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  const clean = readme.indexOf('КОД 1 — чистая установка');
  assert.ok(clean > 0 && clean < readme.indexOf('КОД 2 — обновление'));
  assert.match(readme, /GitHub CLI/);
  assert.match(readme, /gh auth switch --hostname github\.com/);
  assert.match(readme, /-SkipGitHubConnect/);
  assert.match(bootstrap, /auth login --hostname github\.com --git-protocol https --web/);
  assert.ok(/auth setup-git|'auth',\s*'setup-git'/.test(bootstrap));
  const login = bootstrap.indexOf('$connectedGitHub = Connect-GitHubOnce');
  assert.ok(login > 0 && login < bootstrap.indexOf('$script:source = Sync-Source $base'));
  assert.ok(login < bootstrap.indexOf("'Install the VS Code Workstation profile'"));
});

test('Command 1 archives the active profile before installation and requires explicit reset confirmation', () => {
  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  const entry = fs.readFileSync(path.join(repoRoot, 'bin/workstation-setup.js'), 'utf8');
  const reset = bootstrap.indexOf("Invoke-Logged 'reset' @($entry, 'full-reset', '--confirm-full-reset')");
  assert.ok(reset > 0 && reset < bootstrap.indexOf("'Install the VS Code Workstation profile'"));
  assert.match(entry, /--confirm-full-reset/);
  assert.match(entry, /isVsCodeRunning\(\)\) throw new Error\('Close every VS Code window first/);
  assert.doesNotMatch(bootstrap, /Initialize-Ide|Stop-Process -Force/, 'install writes the configuration without launching or force-closing the editor');
});

test('A running VS Code window closes normally or setup stops at its deadline before modifying the profile', () => {
  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  const body = name => { const start = bootstrap.indexOf('function ' + name + ' {'); assert.ok(start >= 0, name); return bootstrap.slice(start, bootstrap.indexOf('\n}\n', start)); };
  const ready = body('Test-ReadyToRun');
  assert.match(ready, /\$running = @\(Get-IdeProcesses\)/);
  assert.match(ready, /Stop-Ide 20/);
  assert.match(ready, /TERM_PROGRAM/);
  assert.match(ready, /PAUSED: VS Code is still running\./);
  const stop = body('Stop-Ide([int]$Seconds)');
  const wait = stop.indexOf('while (($processes = @(Get-IdeProcesses)).Count)');
  const close = stop.indexOf('.CloseMainWindow()');
  assert.ok(wait > 0 && close > wait && close > stop.indexOf('if ($now -ge $deadline)'));
  assert.equal(stop.split('.CloseMainWindow()').length, 2);
  assert.match(stop, /\$nextRequest = \$now\.AddSeconds\(5\)/);
  assert.match(stop, /if \(\$now -ge \$deadline\) \{ return \$false \}/);
  assert.match(body('Get-IdeProcesses'), /Get-Process -Name 'Code'[\s\S]*\$_\.SessionId -eq \$session/);
});

test('Bootstrap and README use official VS Code WinGet and Windows PowerShell-compatible source', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/bootstrap.ps1'), 'utf8');
  assert.match(readme, /WinGet/);
  assert.match(bootstrap, /Install-Prerequisite 'Microsoft\.VisualStudioCode'/);
  assert.match(bootstrap, /VSCODE_INSTALL_DIR/);
  assert.doesNotMatch(bootstrap, /[^\x00-\x7f]/, 'PowerShell 5.1 can read the script without a BOM');
});

test('Windows Git Bash discovery handles per-user Git, Scoop/shim --exec-path, deep git-core, registry, and GIT_BASH_PATH', () => {
  // 1. Per-user Git for Windows (%LOCALAPPDATA%\Programs\Git\bin\bash.exe) when PATH only has MinGit
  const perUserBash = 'C:\\Users\\Test User\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
  assert.equal(getEnvironmentPaths({}, windows([perUserBash], { gitWhere: 'C:\\MinGit\\cmd\\git.exe' })).gitBashPath, perUserBash);

  // 2. Scoop/Chocolatey/WinGet shim resolved through git.exe --exec-path
  const shim = 'C:\\Users\\Test User\\scoop\\shims\\git.exe';
  const scoopBash = 'C:\\Users\\Test User\\scoop\\apps\\git\\2.47.1\\bin\\bash.exe';
  assert.equal(getEnvironmentPaths({}, windows([shim, scoopBash], {
    gitWhere: shim,
    gitExecPath: 'C:/Users/Test User/scoop/apps/git/2.47.1/mingw64/libexec/git-core',
  })).gitBashPath, scoopBash);

  // 3. Deep mingw64\libexec\git-core\git.exe (4 levels below Git root)
  const deepGit = 'D:\\Dev\\Git\\mingw64\\libexec\\git-core\\git.exe';
  const deepBash = 'D:\\Dev\\Git\\usr\\bin\\bash.exe';
  assert.equal(getEnvironmentPaths({}, windows([deepGit, deepBash], { gitWhere: deepGit })).gitBashPath, deepBash);

  // 4. Git for Windows registry fallback when PATH has MinGit without bash.exe
  const regBash = 'E:\\CustomTools\\Git\\bin\\bash.exe';
  assert.equal(getEnvironmentPaths({}, windows([regBash], {
    gitWhere: 'C:\\VisualStudio\\MinGit\\cmd\\git.exe',
    gitRegistry: 'E:\\CustomTools\\Git',
  })).gitBashPath, regBash);

  // 5. Explicit GIT_BASH_PATH environment variable (exported by bootstrap.ps1 or user)
  const explicitBash = 'D:\\My Custom Shell\\bin\\bash.exe';
  assert.equal(getEnvironmentPaths({}, windows([explicitBash], {
    gitWhere: '',
    env: { GIT_BASH_PATH: explicitBash },
  })).gitBashPath, explicitBash);
});
