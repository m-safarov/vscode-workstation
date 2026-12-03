[CmdletBinding()]
param([string]$ArtifactDirectory = '', [switch]$AppearanceOnly,
    [ValidatePattern('^1\.\d+\.\d+$')][string]$IdeVersion = '1.149.0')

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
    throw 'Run this VS Code test only on an isolated GitHub-hosted Windows runner.'
}

function Wait-ForNativeIdeExit([string]$Failure, [int]$TimeoutSeconds = 60) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while (Get-Process -Name 'Code' -ErrorAction SilentlyContinue) {
        if ([DateTime]::UtcNow -ge $deadline) { throw $Failure }
        Start-Sleep -Milliseconds 500
    }
}

function Invoke-LoggedProcess([string]$Label, [string]$File, [string[]]$Arguments, [int]$Timeout, [string]$WorkingDirectory = $repoRoot) {
    $stdout = Join-Path $ArtifactDirectory "$Label.log"
    $stderr = Join-Path $ArtifactDirectory "$Label-error.log"
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory $WorkingDirectory -RedirectStandardOutput $stdout -RedirectStandardError $stderr -NoNewWindow -PassThru
    $null = $process.Handle
    if (-not $process.WaitForExit($Timeout)) {
        & taskkill.exe /T /F /PID $process.Id 2>&1 | Out-Null
        throw "$Label did not finish within $($Timeout / 1000) seconds. Inspect $stdout and $stderr."
    }
    $output = @(Get-Content -LiteralPath $stdout) + @(Get-Content -LiteralPath $stderr)
    if ($process.ExitCode -ne 0) {
        $output | Select-Object -Last 150 | Write-Host
        throw "$Label exited with $($process.ExitCode). Inspect $stdout and $stderr."
    }
    return ($output -join [Environment]::NewLine)
}

function Get-ProfileSnapshot([object]$Paths) {
    $snapshot = @{}
    $profileFile = Join-Path $Paths.workstationConfigDir 'workstation-setup/editor-profile.json'
    foreach ($root in @($Paths.workstationDir, $Paths.extensionsDir, $Paths.settingsJson, $Paths.keybindingsJson, $Paths.argvJson)) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        Get-ChildItem -LiteralPath $root -File -Recurse | Sort-Object FullName | ForEach-Object {
            if ($_.FullName -eq $profileFile) {
                $profile = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json -AsHashtable
                $null = $profile.Remove('requestId')
                $bytes = [Text.Encoding]::UTF8.GetBytes(($profile | ConvertTo-Json -Depth 100 -Compress))
                $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
            } else { $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }
            $snapshot[$_.FullName] = $hash
        }
    }
    return $snapshot
}

function Test-RealEditorSettings([string]$Driver, [string]$Executable, [string]$Workspace, [string]$Artifact, [object]$Paths) {
    $signals = Join-Path $Workspace 'settings-audit-signals'
    [IO.Directory]::CreateDirectory($signals) | Out-Null
    $env:WORKSTATION_NATIVE_SMOKE_PHASE = 'readme-audit'
    $env:WORKSTATION_NATIVE_SMOKE_SIGNALS = $signals
    $report = Join-Path $signals 'readme-audit-ready.json'
    try {
        $null = Start-Process -FilePath $Executable -WindowStyle Hidden -ArgumentList @('--disable-workspace-trust',
            '--skip-welcome', ('--user-data-dir="' + $Paths.userDataDir + '"'), ('--extensions-dir="' + $Paths.extensionsDir + '"'),
            ('--extensionDevelopmentPath="' + $Driver + '"'), '--new-window', ('"' + $Workspace + '"')) -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(180)
        while (-not (Test-Path -LiteralPath $report)) {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'The settings audit did not report from VS Code' }
            Start-Sleep -Milliseconds 500
        }
    } finally {
        [IO.File]::WriteAllText((Join-Path $signals 'readme-audit-quit'), 'quit normally')
        Remove-Item Env:WORKSTATION_NATIVE_SMOKE_PHASE, Env:WORKSTATION_NATIVE_SMOKE_SIGNALS
    }
    Wait-ForNativeIdeExit 'The settings audit VS Code process did not close normally'
    Copy-Item -LiteralPath $report -Destination $Artifact
    $audit = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
    if (-not $audit.passed) { throw "VS Code settings audit failed: $(Get-Content -LiteralPath $report -Raw)" }
    Write-Host "PASS: $($audit.audit.checked) managed settings are registered and valid in VS Code"
}

if (-not $ArtifactDirectory) { $ArtifactDirectory = Join-Path $env:RUNNER_TEMP 'workstation-native-smoke-artifacts' }
$directory = Join-Path $env:RUNNER_TEMP ('ws-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
New-Item -ItemType Directory -Path $directory, $ArtifactDirectory -Force | Out-Null
$repoRoot = Split-Path $PSScriptRoot -Parent
$architecture = (& node -p 'process.arch').Trim()
if ($architecture -notin @('arm64', 'x64')) { throw "Unexpected runner architecture: $architecture" }
$installer = Join-Path $directory "VSCodeUserSetup-$architecture-$IdeVersion.exe"
$url = "https://update.code.visualstudio.com/$IdeVersion/win32-$architecture-user/stable"
$stage = 'download and verify official Microsoft installer'
$started = [DateTime]::UtcNow.ToString('o')
try {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try { Invoke-WebRequest -Uri $url -OutFile $installer -TimeoutSec 180; break }
        catch { if ($attempt -eq 3) { throw }; Start-Sleep -Seconds (2 * $attempt) }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)CN=Microsoft Corporation(?:,|$)') {
        throw "Microsoft installer signature validation failed: $($signature.Status)"
    }
    @{ state = 'running'; startedAt = $started; architecture = $architecture; version = $IdeVersion;
        installerSha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $ArtifactDirectory 'run.json')

    $stage = 'install pinned VS Code Stable'
    # The official installer hits MAX_PATH when its bundled files are nested under a long target.
    $ideRoot = Join-Path $directory 'Apps\Муҳит (CI)'
    $installLog = Join-Path $ArtifactDirectory 'installer.log'
    $process = Start-Process -FilePath $installer -WindowStyle Hidden -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES',
        '/NORESTART', '/CURRENTUSER', '/NOICONS', '/MERGETASKS=!runcode', '/copilotcli=none', ('/DIR="' + $ideRoot + '"'),
        ('/LOG="' + $installLog + '"')) -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Official installer failed with exit $($process.ExitCode)" }
    $executable = Join-Path $ideRoot 'Code.exe'
    $cli = Join-Path $ideRoot 'bin\code.cmd'
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf) -or -not (Test-Path -LiteralPath $cli -PathType Leaf)) {
        throw 'Official installer did not produce Code.exe and bin/code.cmd'
    }
    $versionLines = @(& $cli --version)
    if ($LASTEXITCODE -ne 0 -or $versionLines[0] -cne $IdeVersion -or $versionLines[-1] -cne $architecture) {
        throw "Expected VS Code $IdeVersion $architecture, received $($versionLines -join ' ')"
    }
    Wait-ForNativeIdeExit 'VS Code installer left an editor process running'
    $env:WORKSTATION_VSCODE_PATH = $executable
    if ($AppearanceOnly) {
        $stage = 'actual VS Code themes and appearance'
        $env:ASTER_ARTIFACT_DIRECTORY = $ArtifactDirectory
        & node (Join-Path $PSScriptRoot 'aster-editor.cjs')
        if ($LASTEXITCODE -ne 0) { throw 'Actual VS Code appearance test failed; inspect the renderer report' }
        return
    }

    $stage = 'discover the registered VS Code installation'
    $discoveryReport = Join-Path $ArtifactDirectory 'installation-paths.json'
    & node (Join-Path $PSScriptRoot 'windows-native-smoke/verify-installation-paths.cjs') $ideRoot $discoveryReport
    if ($LASTEXITCODE -ne 0) { throw "Registered VS Code discovery failed. Inspect $discoveryReport" }

    $stage = 'actual Ctrl+Space and Enter auto-imports in JS, JSX, TS and TSX'
    $env:WORKSTATION_PROFILE_RESULT = Join-Path $ArtifactDirectory 'auto-imports.json'
    & node (Join-Path $PSScriptRoot 'calm-typescript-editor.cjs') --auto-imports
    if ($LASTEXITCODE -ne 0) { throw 'Actual editor auto-import verification failed' }
    Remove-Item Env:WORKSTATION_PROFILE_RESULT
    Wait-ForNativeIdeExit 'Auto-import fixture did not close normally'

    $stage = 'register mandatory extensions through the VS Code CLI'
    & node (Join-Path $PSScriptRoot 'windows-native-smoke/full-catalog.cjs') $ideRoot $executable $directory $ArtifactDirectory 2>&1 |
        Tee-Object -FilePath (Join-Path $ArtifactDirectory 'full-catalog.log')
    if ($LASTEXITCODE -ne 0) { throw 'Full-catalog CLI registration failed; inspect full-catalog-result.json' }

    $stage = 'open and reopen VS Code with the installed extensions'
    $env:WORKSTATION_IDE_EXE = $executable
    $env:WORKSTATION_IDE_TEST_EXTENSIONS = Join-Path $directory 'Full catalog fixture\User with spaces\.vscode\extensions'
    $env:WORKSTATION_IDE_REPORT = Join-Path $ArtifactDirectory 'editor-profile.json'
    & node (Join-Path $PSScriptRoot 'ide-profile/controller.cjs')
    if ($LASTEXITCODE -ne 0) { throw 'Full editor open and reopen verification failed' }
    Remove-Item Env:WORKSTATION_IDE_EXE, Env:WORKSTATION_IDE_TEST_EXTENSIONS, Env:WORKSTATION_IDE_REPORT
    Wait-ForNativeIdeExit 'Full editor fixture did not close normally'

    $stage = 'run literal README commands against an isolated VS Code profile'
    $env:VSCODE_INSTALL_DIR = $ideRoot
    $env:USERPROFILE = Join-Path $directory 'local README fixture'
    $env:HOME = $env:USERPROFILE
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
    if ((& git -C $repoRoot rev-parse HEAD).Trim() -cne $env:GITHUB_SHA) { throw 'README commands must run the workflow commit' }
    $env:WORKSTATION_SOURCE_COMMIT = $env:GITHUB_SHA
    $commandDirectory = Join-Path $directory 'Run README outside the checkout'
    [IO.Directory]::CreateDirectory($commandDirectory) | Out-Null
    $paths = (& node -e "console.log(JSON.stringify(require('./lib/paths').getEnvironmentPaths()))" | ConvertFrom-Json)
    if ($LASTEXITCODE -ne 0) { throw 'README profile paths unavailable' }
    [IO.Directory]::CreateDirectory((Split-Path $paths.settingsJson -Parent)) | Out-Null
    $existingSettings = @{
        'workstation.readmePersonalFixture' = 'preserve-this-value'
        'workbench.colorCustomizations' = @{
            'errorLens.warningForeground' = '#fbbf248c'
            'errorLens.warningForegroundLight' = '#d977068c'
        }
    } | ConvertTo-Json -Depth 5
    [IO.File]::WriteAllText($paths.settingsJson, $existingSettings)

    $readme = Get-Content -LiteralPath (Join-Path $repoRoot 'README.md') -Raw
    $commands = [regex]::Matches($readme, '(?ms)^(?:~~~|```)powershell\r?\n(.*?)^(?:~~~|```)')
    if ($commands.Count -ne 2) { throw 'README Code 1 and Code 2 were not found' }
    $results = @(); $previousSnapshot = $null
    foreach ($number in @(2, 2, 1)) {
        $label = 'readme-' + ($results.Count + 1) + '-command-' + $number
        $commandFile = Join-Path $directory ($label + '.ps1')
        $commandText = $commands[$number - 1].Groups[1].Value
        [IO.File]::WriteAllText($commandFile, ($commandText + [Environment]::NewLine + 'exit 0'), [Text.UTF8Encoding]::new($true))
        if ($number -eq 1) {
            $markers = @((Join-Path $paths.workstationConfigDir 'skills\personal-fixture\SKILL.md'),
                (Join-Path $paths.userSettingsDir 'snippets\personal-fixture.code-snippets'),
                (Join-Path $paths.userSettingsDir 'workspaceStorage\personal-fixture\workspace.json'))
            foreach ($marker in $markers) {
                [IO.Directory]::CreateDirectory((Split-Path $marker -Parent)) | Out-Null
                [IO.File]::WriteAllText($marker, 'personal fixture')
            }
        }
        $output = Invoke-LoggedProcess $label 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $commandFile + '"')) 900000 $commandDirectory
        if ($output -notmatch ('commit ' + [regex]::Escape($env:GITHUB_SHA)) -or $output -notmatch 'Doctor: 0 failures') { throw "$label did not install the published workflow revision" }
        $doctor = Invoke-LoggedProcess "$label-doctor" 'node' @('bin/workstation-setup.js', 'doctor') 120000
        if ($doctor -notmatch 'Doctor Summary:.*\b0 Failures\.') { throw "$label Doctor did not report zero failures" }
        $personal = & node -e "console.log(require('./lib/jsonc').readJsonFile(process.argv[1],{jsonc:true})['workstation.readmePersonalFixture'])" $paths.settingsJson
        $expected = if ($number -eq 1) { 'undefined' } else { 'preserve-this-value' }
        if ($LASTEXITCODE -ne 0 -or "$personal".Trim() -cne $expected) { throw "$label handled the personal setting incorrectly: $personal" }
        if ($number -eq 1) {
            $backup = Get-ChildItem -LiteralPath $paths.backupsDir -Directory -Filter 'full-reset-*' | Sort-Object Name | Select-Object -Last 1
            if (-not $backup) { throw "$label left no full-reset backup" }
            foreach ($marker in $markers) { if (Test-Path -LiteralPath $marker) { throw "$label left $marker in place" } }
            $kept = @(Get-ChildItem -LiteralPath $backup.FullName -Recurse -File | Where-Object { $_.FullName -like '*personal-fixture*' })
            if ($kept.Count -ne $markers.Count) { throw "$label backup holds $($kept.Count) of $($markers.Count) fixtures" }
            $manifest = Get-Content -LiteralPath (Join-Path $backup.FullName 'manifest.json') -Raw | ConvertFrom-Json
            if ($manifest.state -cne 'complete') { throw "$label backup manifest is $($manifest.state)" }
        }
        $snapshot = Get-ProfileSnapshot $paths
        $snapshot | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ArtifactDirectory "$label-snapshot.json")
        if ($results.Count -eq 1) {
            $changed = @(@($snapshot.Keys) + @($previousSnapshot.Keys) | Sort-Object -Unique | Where-Object {
                -not $snapshot.ContainsKey($_) -or -not $previousSnapshot.ContainsKey($_) -or $snapshot[$_] -cne $previousSnapshot[$_]
            })
            if ($changed.Count) { throw ('Repeated Code 2 changed files: ' + ($changed -join '; ')) }
        }
        $previousSnapshot = $snapshot
        $results += @{ ideVersion = $IdeVersion; command = $number; commit = $env:GITHUB_SHA; doctorFailures = 0; personalPreserved = ($number -ne 1) }
        $results | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ArtifactDirectory 'readme-results.json')
    }

    $stage = 'open VS Code and verify effective settings after Code 1'
    $driver = Join-Path $PSScriptRoot 'windows-native-smoke'
    Test-RealEditorSettings $driver $executable $directory (Join-Path $ArtifactDirectory 'settings-audit.json') $paths
    @{ passed = $true; version = $IdeVersion; architecture = $architecture; commit = $env:GITHUB_SHA;
        completedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $ArtifactDirectory 'result.json')
} catch {
    $failure = @{ passed = $false; stage = $stage; startedAt = $started; completedAt = [DateTime]::UtcNow.ToString('o'); error = $_.Exception.Message }
    $failure | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ArtifactDirectory 'orchestration-failure.json')
    $failure | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ArtifactDirectory 'result.json')
    throw
}
