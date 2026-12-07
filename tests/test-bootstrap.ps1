# Runs scripts/bootstrap.ps1 end to end against a local Git fixture: both README modes, the automatic IDE close,
# download cleanup, local source, source refresh, editor-terminal pause, VS Code packaging and failure diagnostics.
param()
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$bootstrap = Join-Path $repoRoot 'scripts\bootstrap.ps1'
$version = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$git = (Get-Command git.exe -ErrorAction Stop).Source
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('workstation-bootstrap-test-' + [guid]::NewGuid().ToString('N'))
$fixture = Join-Path $testRoot 'fixture'
$remote = Join-Path $testRoot 'remote.git'
$download = Join-Path $testRoot 'Download root with spaces'
$utf8 = New-Object Text.UTF8Encoding $false
$passed = 0

function Invoke-Quiet([string[]]$Arguments) {
    $saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $output = & $git @Arguments 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $saved }
    if ($LASTEXITCODE -ne 0) { throw "git $($Arguments -join ' ') failed: $output" }
    ($output -join "`n").Trim()
}
function Write-Fixture([string]$Relative, [string]$Text) {
    $file = Join-Path $fixture $Relative
    [IO.Directory]::CreateDirectory((Split-Path $file -Parent)) | Out-Null
    [IO.File]::WriteAllText($file, $Text, $utf8)
}
function Publish-Fixture([string]$Message) {
    $null = Invoke-Quiet @('-C', $fixture, 'add', '-A')
    $null = Invoke-Quiet @('-C', $fixture, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', $Message)
    $null = Invoke-Quiet @('-C', $fixture, 'push', '--quiet', '--force', $remote, 'HEAD:refs/heads/main')
    Invoke-Quiet @('-C', $fixture, 'rev-parse', 'HEAD')
}
function New-Ide([string]$Version, [string]$Commit = '', [string]$ApplicationName = 'code') {
    $root = Join-Path $testRoot ('IDE ' + $Version + ' with spaces')
    $productLocation = if ($Commit) { "$Commit\" } else { '' }
    $app = Join-Path $root "${productLocation}resources\app"
    [IO.Directory]::CreateDirectory($app) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $root 'bin')) | Out-Null
    [IO.File]::WriteAllText((Join-Path $root 'Code.exe'), 'fixture', $utf8)
    [IO.File]::WriteAllText((Join-Path $root 'bin\code.cmd'), ('"%~dp0..\Code.exe" "%~dp0..\' + $productLocation + 'resources\app\out\cli.js" %*'), $utf8)
    [IO.File]::WriteAllText((Join-Path $app 'product.json'), ('{"applicationName":"' + $ApplicationName + '","quality":"stable"}'), $utf8)
    [IO.File]::WriteAllText((Join-Path $app 'package.json'), ('{"name":"Code","version":"' + $Version + '"}'), $utf8)
    $root
}
function Invoke-Scenario([string]$Name, [string]$Mode = '', [string]$Fail = '', [string]$Launcher = $bootstrap, [switch]$IdeOpen, [switch]$IdeCloses, [switch]$OtherSession, [switch]$InsidersOpen, [string]$Ide = $stableIde, [string]$AppData = $appData, [string]$Terminal = 'none', [string]$ExtensionProfile = 'full', [switch]$LocalSource) {
    $log = Join-Path $testRoot ($Name + '.calls')
    $result = Join-Path $testRoot ($Name + '.result.json')
    $wrapper = Join-Path $testRoot 'wrapper.ps1'
    [IO.File]::WriteAllText($wrapper, @'
param([string]$Launcher, [string]$Remote, [string]$Download, [string]$Log, [string]$Fail, [string]$Mode, [string]$Result, [string]$IdeOpen, [string]$Ide, [string]$AppData, [string]$Terminal, [string]$ExtensionProfile, [string]$Local)
if ($Fail -eq 'none') { $Fail = '' }
if ($Mode -eq 'none') { $Mode = '' }
Remove-Item Env:TERM_PROGRAM, Env:VSCODE_PID, Env:VSCODE_INJECTION -ErrorAction SilentlyContinue
if ($Terminal -ne 'none') { $env:TERM_PROGRAM = $Terminal }
$env:VSCODE_INSTALL_DIR = $Ide
$env:APPDATA = $AppData
$env:USERPROFILE = Join-Path (Split-Path $Download -Parent) 'Test profile'
$env:WORKSTATION_BOOTSTRAP_TEST_LOG = $Log
$env:WORKSTATION_BOOTSTRAP_TEST_FAIL = $Fail
$env:LOCALAPPDATA = Split-Path $Download -Parent
function Get-Process {
    param([string[]]$Name, [object]$ErrorAction)
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($IdeOpen -eq 'yes' -and ($Name -contains 'Code')) { [pscustomobject]@{ ProcessName = 'Code'; Id = 4242; SessionId = $session; Path = 'C:\Fixture IDE\Code.exe' } }
    if ($IdeOpen -eq 'closes' -and ($Name -contains 'Code') -and -not $global:FixtureIdeClosed) {
        $process = [pscustomobject]@{ ProcessName = 'Code'; Id = 4242; SessionId = $session; Path = 'C:\Fixture IDE\Code.exe' }
        $process | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value { $global:FixtureIdeClosed = $true; $true }
        $process
    }
    if ($IdeOpen -eq 'other' -and ($Name -contains 'Code')) { [pscustomobject]@{ ProcessName = 'Code'; Id = 4343; SessionId = $session + 1; Path = $null } }
    if ($IdeOpen -eq 'insiders' -and ($Name -contains 'Code - Insiders')) { [pscustomobject]@{ ProcessName = 'Code - Insiders'; Id = 2632; SessionId = $session; Path = 'C:\Fixture IDE\Code - Insiders.exe' } }
}
function Stop-Process { throw 'The bootstrap must leave unsaved editor windows intact.' }
# Setup asks nothing; a question would wait here, so every answer is counted as a failure.
function Read-Host { param([string]$Prompt) Add-Content -LiteralPath $Log -Value (@{ command = 'read-host'; args = @($Prompt) } | ConvertTo-Json -Compress) -Encoding UTF8; 'n' }
function Start-Sleep { param([int]$Seconds, [int]$Milliseconds) [Threading.Thread]::Sleep(10) }
function Start-Process {
    param([string]$FilePath, [switch]$PassThru)
    Add-Content -LiteralPath $Log -Value (@{ command = 'start-ide'; args = @($FilePath) } | ConvertTo-Json -Compress) -Encoding UTF8
    throw 'VS Code must not need a first launch to write its settings.'
}
function Set-Clipboard { param([string]$Value) throw 'fixture clipboard unavailable' }
function Get-FileHash { throw 'fixture optional hash cmdlet unavailable' }
$switches = @{}
if ($Mode) { $switches[$Mode] = $true }
if ($Local -eq 'yes') { $switches['LocalSource'] = $true }
else { $switches['SourceUrl'] = $Remote }
& $Launcher -Name 'povilitel' -DownloadRoot $Download -ResultFile $Result -ExtensionProfile $ExtensionProfile -SkipGitHubConnect @switches
exit $LASTEXITCODE
'@, $utf8)
    $saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wrapper -Launcher $Launcher -Remote $remote -Download $download -Log $log -Fail $(if ($Fail) { $Fail } else { 'none' }) -Mode $(if ($Mode) { $Mode } else { 'none' }) -Result $result -IdeOpen $(if ($IdeOpen) { 'yes' } elseif ($IdeCloses) { 'closes' } elseif ($OtherSession) { 'other' } elseif ($InsidersOpen) { 'insiders' } else { 'no' }) -Ide $Ide -AppData $AppData -Terminal $Terminal -ExtensionProfile $ExtensionProfile -Local $(if ($LocalSource) { 'yes' } else { 'no' }) 2>&1 | ForEach-Object { "$_" }
    $exit = $LASTEXITCODE
    $ErrorActionPreference = $saved
    $calls = @(if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json } })
    $summary = if (Test-Path -LiteralPath $result) { Get-Content -LiteralPath $result -Raw -Encoding UTF8 | ConvertFrom-Json }
    [pscustomobject]@{ Exit = $exit; Output = ($output -join "`n"); Calls = $calls; Result = $summary }
}
function Assert-True([bool]$Condition, [string]$Message, [object]$Run) {
    if (-not $Condition) { if ($Run) { Write-Host $Run.Output }; throw $Message }
    $script:passed++
}

try {
    [IO.Directory]::CreateDirectory($fixture) | Out-Null
    $tokens = $null; $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($bootstrap, [ref]$tokens, [ref]$parseErrors)
    $pathFunction = $ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq 'Update-SessionPath' }
    . ([scriptblock]::Create($pathFunction.Extent.Text))
    $savedPath = $env:Path
    $selectedTools = Join-Path $testRoot 'selected runtime'
    try {
        $env:Path = $selectedTools + ';' + $savedPath
        Update-SessionPath
        $afterFirst = $env:Path
        Assert-True ($afterFirst.StartsWith($selectedTools + ';')) 'Refreshing PATH must preserve the selected runtime ahead of older system tools'
        Update-SessionPath
        Assert-True ($env:Path -eq $afterFirst) 'Repeated PATH refreshes across bootstrap re-entry must deduplicate instead of bloating PATH'
        Update-SessionPath -AfterInstall
        $firstMachine = @(([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';') | ForEach-Object { $_.Trim() } | Where-Object { $_ })[0]
        $selectedIndex = $env:Path.IndexOf($selectedTools, [StringComparison]::OrdinalIgnoreCase)
        Assert-True ($env:Path.StartsWith($firstMachine + ';', [StringComparison]::OrdinalIgnoreCase) -and $selectedIndex -gt 0) 'After prerequisite installation the refreshed installed tool paths must take precedence'
    } finally { $env:Path = $savedPath }

    # The editor can save and close normally. An editor still open after the wait pauses setup.
    $readyFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
        @('Test-ReadyToRun', 'Stop-Ide', 'Write-Box', 'Write-Ok') -contains $_.Name })
    Assert-True ($readyFunctions.Count -eq 4) 'Bootstrap must define Test-ReadyToRun, Stop-Ide, Write-Box and Write-Ok'
    $cases = @(
        @{ Name = 'VS Code accepts the close request'; Open = $true; Closes = $true; Ready = $true },
        @{ Name = 'VS Code ignores the close request and is left open'; Open = $true; Closes = $false; Ready = $false },
        @{ Name = 'VS Code is already closed'; Open = $false; Closes = $true; Ready = $true })
    foreach ($case in $cases) {
        $probe = @{ Open = $case.Open; Closes = $case.Closes; Asked = 0; Stopped = 0
            Lines = New-Object Collections.Generic.List[string] }
        $savedTerminal = @($env:TERM_PROGRAM, $env:VSCODE_PID, $env:VSCODE_INJECTION)
        Remove-Item Env:TERM_PROGRAM, Env:VSCODE_PID, Env:VSCODE_INJECTION -ErrorAction SilentlyContinue
        try {
            $ready = @(& {
                foreach ($function in $readyFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
                $fake = [pscustomobject]@{ ProcessName = 'Code'; Id = 4242; Path = 'C:\Fixture IDE\Code.exe' }
                $fake | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value { if ($probe.Closes) { $probe.Open = $false }; $true }
                function Get-IdeProcesses { if ($probe.Open) { $fake } }
                function Read-Host { param([string]$Prompt) $probe.Asked = $probe.Asked + 1; 'y' }
                function Stop-Process { param([Parameter(ValueFromPipeline = $true)][object]$InputObject, [switch]$Force) process { $probe.Stopped = $probe.Stopped + 1 } }
                function Start-Sleep { param([int]$Seconds, [int]$Milliseconds) [Threading.Thread]::Sleep(50) }
                function Write-Line { param([string]$Text, [string]$Color) $probe.Lines.Add($Text) }
                Test-ReadyToRun
            })
        } finally { $env:TERM_PROGRAM = $savedTerminal[0]; $env:VSCODE_PID = $savedTerminal[1]; $env:VSCODE_INJECTION = $savedTerminal[2] }
        $text = $probe.Lines -join "`n"
        Assert-True ($ready.Count -eq 1 -and $ready[0] -eq $case.Ready) "Test-ReadyToRun ($($case.Name)) must return only $($case.Ready); got: $($ready -join ', '); $text"
        Assert-True ($probe.Asked -eq 0 -and $probe.Stopped -eq 0) "Test-ReadyToRun ($($case.Name)) must not prompt or kill the editor; asked $($probe.Asked) and stopped $($probe.Stopped); $text"
        if ($case.Open) {
            Assert-True ($text -match 'Closing VS Code \(1 processes\)') "Test-ReadyToRun ($($case.Name)) must say that it closes the editor; $text"
            Assert-True (($text -match 'PAUSED: VS Code is still running') -ne $case.Ready) "Test-ReadyToRun ($($case.Name)) pauses exactly when it does not continue; $text"
        }
        if (-not $case.Ready) {
            Assert-True ($text -match 'PID 4242  C:\\Fixture IDE\\Code\.exe') "Test-ReadyToRun ($($case.Name)) must name the process, PID and path it could not close; $text"
        }
    }
    $nativeSmokePath = Join-Path $PSScriptRoot 'test-windows-native-smoke.ps1'
    $nativeSmoke = [Management.Automation.Language.Parser]::ParseFile($nativeSmokePath, [ref]$null, [ref]$null)
    $waitForIde = $nativeSmoke.EndBlock.Statements | Where-Object {
        $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq 'Wait-ForNativeIdeExit'
    }
    Assert-True ($null -ne $waitForIde) 'Native smoke must wait for asynchronous IDE shutdown before running README commands'
    $probe = @{ Exiting = $true; Sleeps = 0 }
    $failure = & {
        . ([scriptblock]::Create($waitForIde.Extent.Text))
        function Get-Process { param($Name, $ErrorAction) if ($probe.Exiting) { [pscustomobject]@{ Id = 4242 } } }
        function Start-Sleep { param($Milliseconds) $probe.Sleeps++; $probe.Exiting = $false }
        Wait-ForNativeIdeExit 'IDE still running'
        $probe.Exiting = $true
        try { Wait-ForNativeIdeExit 'IDE still running' -TimeoutSeconds 0 } catch { $_.Exception.Message }
    }
    Assert-True ($probe.Sleeps -eq 1 -and $failure -eq 'IDE still running') 'Native smoke must wait for shutdown and report a process that stays open'

    # Get-GitBash and Get-GitExecutable: respect GIT_BASH_PATH and resolve git.exe beside bash.exe when not on PATH.
    $gitFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
        @('Get-GitBash', 'Get-GitExecutable') -contains $_.Name })
    Assert-True ($gitFunctions.Count -eq 2) 'Bootstrap must define Get-GitBash and Get-GitExecutable'
    $fakeGitRoot = Join-Path $testRoot 'Custom Git Root'
    $fakeGitBash = Join-Path $fakeGitRoot 'bin\bash.exe'
    $fakeGitExe = Join-Path $fakeGitRoot 'cmd\git.exe'
    [IO.Directory]::CreateDirectory((Split-Path $fakeGitBash -Parent)) | Out-Null
    [IO.Directory]::CreateDirectory((Split-Path $fakeGitExe -Parent)) | Out-Null
    [IO.File]::WriteAllText($fakeGitBash, 'fixture', $utf8)
    [IO.File]::WriteAllText($fakeGitExe, 'fixture', $utf8)
    $savedGitBash = $env:GIT_BASH_PATH
    try {
        $env:GIT_BASH_PATH = $fakeGitBash
        $resolvedGit = & {
            foreach ($function in $gitFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
            function Get-Command { param([string]$Name, [switch]$All, [string]$CommandType, [object]$ErrorAction) $null }
            $bash = Get-GitBash
            [pscustomobject]@{ Bash = $bash; Git = (Get-GitExecutable $bash) }
        }
        Assert-True ($resolvedGit.Bash -eq $fakeGitBash) "Get-GitBash must honor GIT_BASH_PATH; got: $($resolvedGit.Bash)"
        Assert-True ($resolvedGit.Git -eq $fakeGitExe) "Get-GitExecutable must find cmd\git.exe beside Git Bash when PATH omits git.exe; got: $($resolvedGit.Git)"
    } finally {
        if ($null -eq $savedGitBash) { Remove-Item Env:GIT_BASH_PATH -ErrorAction SilentlyContinue } else { $env:GIT_BASH_PATH = $savedGitBash }
    }

    $githubFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
        @('Select-GitHubAccountAction', 'Connect-GitHubOnce', 'Parse-GitHubIdentityJson', 'Save-GitHubAccount') -contains $_.Name })
    Assert-True ($githubFunctions.Count -eq 4) 'Bootstrap must define Select-GitHubAccountAction, Connect-GitHubOnce, Parse-GitHubIdentityJson and Save-GitHubAccount'
    foreach ($hasLogin in $true, $false) {
        $probe = @{ Saved = $hasLogin; Calls = New-Object Collections.Generic.List[string]; Prompts = 0 }
        $account = & {
            foreach ($function in $githubFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
            function Find-GitHubCli { 'Invoke-FixtureGitHub' }
            function Test-InteractiveHost { $true }
            function Read-Host { param([string]$Prompt) $probe.Prompts = $probe.Prompts + 1; '' }
            function Write-Line {}
            function Write-Ok {}
            function Invoke-FixtureGitHub {
                if ($env:GH_TOKEN -or $env:GITHUB_TOKEN -or $env:GH_DEBUG) { throw 'Temporary tokens and tracing must not affect the saved GitHub login.' }
                $probe.Calls.Add(($args -join ' '))
                $probe.Saved = $true
                $global:LASTEXITCODE = 0
            }
            function Invoke-NativeStdout($File, $Arguments) {
                if ($env:GH_TOKEN -or $env:GITHUB_TOKEN -or $env:GH_DEBUG) { throw 'Temporary tokens and tracing must not affect the saved GitHub login.' }
                $probe.Calls.Add(($Arguments -join ' '))
                @{ Text = $(if ($probe.Saved) { '{"id":42,"login":"fixture-user","name":"Fixture User","email":"public@example.invalid"}' }) }
            }
            function Invoke-Native($File, $Arguments) {
                $probe.Calls.Add(($Arguments -join ' '))
                @{ Code = $(if ($Arguments[1] -eq 'status' -and -not $probe.Saved) { 1 } else { 0 }) }
            }
            $previousToken = $env:GH_TOKEN
            $previousDebug = $env:GH_DEBUG
            try {
                $env:GH_TOKEN = 'temporary-fixture-token'
                $env:GH_DEBUG = 'api'
                $connected = Connect-GitHubOnce
                if ($env:GH_TOKEN -ne 'temporary-fixture-token' -or $env:GH_DEBUG -ne 'api') { throw 'The setup must restore the environment after GitHub sign-in.' }
                $connected
            } finally { $env:GH_TOKEN = $previousToken; $env:GH_DEBUG = $previousDebug }
        }
        $expectedLoginCalls = if ($hasLogin) { 0 } else { 1 }
        $expectedPrompts = if ($hasLogin) { 1 } else { 0 }
        Assert-True ($account.login -eq 'fixture-user' -and $account.name -eq 'Fixture User' -and $account.email -eq '42+fixture-user@users.noreply.github.com') 'Bootstrap must use the saved profile and the same GitHub noreply address as Git Branch Panel'
        Assert-True (@($probe.Calls | Where-Object { $_ -match '^auth login .*--web .*--scopes repo,workflow,' }).Count -eq $expectedLoginCalls) 'Bootstrap should use one official sign-in for a new account and reuse a saved account'
        Assert-True ($probe.Prompts -eq $expectedPrompts) 'Bootstrap must prompt only when a saved GitHub account exists and skip Read-Host when signing in fresh'
        Assert-True ($probe.Calls[$probe.Calls.Count - 1] -eq 'auth setup-git --hostname github.com') 'Bootstrap must connect the saved GitHub account to Git HTTPS'
    }
    $selectorCases = @(
        @{ Name = 'saved-enter'; Saved = $true; Interactive = $true; Answer = ''; ExpectedAction = 'keep'; ExpectedLogin = 'fixture-user'; ExpectedLogins = 0; ExpectedPrompts = 1 },
        @{ Name = 'saved-switch'; Saved = $true; Interactive = $true; Answer = '2'; ExpectedAction = 'new'; ExpectedLogin = 'second-user'; ExpectedLogins = 1; ExpectedPrompts = 1 },
        @{ Name = 'saved-noninteractive'; Saved = $true; Interactive = $false; Answer = '2'; ExpectedAction = 'keep'; ExpectedLogin = 'fixture-user'; ExpectedLogins = 0; ExpectedPrompts = 0 },
        @{ Name = 'no-saved-login'; Saved = $false; Interactive = $true; Answer = ''; ExpectedAction = 'keep'; ExpectedLogin = 'second-user'; ExpectedLogins = 1; ExpectedPrompts = 0 }
    )
    foreach ($sc in $selectorCases) {
        $probe = @{
            Saved = $sc.Saved
            Switched = $false
            Prompts = 0
            Calls = New-Object Collections.Generic.List[string]
        }
        $res = & {
            foreach ($function in $githubFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
            function Find-GitHubCli { 'Invoke-FixtureGitHub' }
            function Test-InteractiveHost { $sc.Interactive }
            function Read-Host { param([string]$Prompt) $probe.Prompts = $probe.Prompts + 1; $sc.Answer }
            function Write-Line {}
            function Write-Ok {}
            function Invoke-FixtureGitHub {
                $probe.Calls.Add(($args -join ' '))
                $probe.Saved = $true
                $probe.Switched = $true
                $global:LASTEXITCODE = 0
            }
            function Invoke-NativeStdout($File, $Arguments) {
                $probe.Calls.Add(($Arguments -join ' '))
                $json = ''
                if ($probe.Saved) {
                    if ($probe.Switched) { $json = '{"id":99,"login":"second-user","name":"Second User"}' }
                    else { $json = '{"id":42,"login":"fixture-user","name":"Fixture User"}' }
                }
                @{ Text = $json }
            }
            function Invoke-Native($File, $Arguments) {
                $probe.Calls.Add(($Arguments -join ' '))
                @{ Code = $(if ($Arguments[1] -eq 'status' -and -not $probe.Saved) { 1 } else { 0 }) }
            }
            $directPrompts = 0
            $directAction = 'keep'
            if ($sc.Saved) {
                $directAction = Select-GitHubAccountAction ([pscustomobject]@{ login = 'fixture-user'; name = 'Fixture User' })
                $directPrompts = $probe.Prompts
                $probe.Prompts = 0
            }
            $connected = Connect-GitHubOnce
            [pscustomobject]@{ Action = $directAction; DirectPrompts = $directPrompts; Account = $connected }
        }
        Assert-True ($res.Action -eq $sc.ExpectedAction) "Select-GitHubAccountAction ($($sc.Name)) must return $($sc.ExpectedAction); got: $($res.Action)"
        if ($sc.Saved) {
            Assert-True ($res.DirectPrompts -eq $sc.ExpectedPrompts) "Select-GitHubAccountAction ($($sc.Name)) must call Read-Host $($sc.ExpectedPrompts) time(s); got: $($res.DirectPrompts)"
        }
        Assert-True ($res.Account.login -eq $sc.ExpectedLogin) "Connect-GitHubOnce ($($sc.Name)) must connect $($sc.ExpectedLogin); got: $($res.Account.login)"
        Assert-True (@($probe.Calls | Where-Object { $_ -match '^auth login .*--web .*--scopes repo,workflow,' }).Count -eq $sc.ExpectedLogins) "Connect-GitHubOnce ($($sc.Name)) login call count mismatch"
        Assert-True ($probe.Prompts -eq $sc.ExpectedPrompts) "Connect-GitHubOnce ($($sc.Name)) must call Read-Host $($sc.ExpectedPrompts) time(s); got: $($probe.Prompts)"
        Assert-True ($probe.Calls[$probe.Calls.Count - 1] -eq 'auth setup-git --hostname github.com') "Connect-GitHubOnce ($($sc.Name)) must run auth setup-git"
    }
    & {
        foreach ($function in $githubFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
        $savedUserProfile = $env:USERPROFILE
        try {
            $env:USERPROFILE = Join-Path $testRoot 'GitHub profile'
            $accountFile = Join-Path $env:USERPROFILE '.vscode-workstation\config\workstation-setup\github-account.json'
            $account = Parse-GitHubIdentityJson '{"id":42,"login":"fixture-user","name":"Fixture User"}'
            Save-GitHubAccount $account
            $first = [IO.File]::ReadAllText($accountFile)
            Save-GitHubAccount $account
            Assert-True ([IO.File]::ReadAllText($accountFile) -ceq $first) 'Reusing the saved GitHub CLI account must leave its record stable'
            Save-GitHubAccount (Parse-GitHubIdentityJson '{"id":23,"login":"other-user"}')
            $replacement = [IO.File]::ReadAllText($accountFile) | ConvertFrom-Json
            Assert-True ($replacement.login -eq 'other-user' -and $replacement.email -eq '23+other-user@users.noreply.github.com') 'A changed account must replace the metadata safely'
        } finally { $env:USERPROFILE = $savedUserProfile }
    }

    # Without winget, GitHub CLI comes from the official release zip after a SHA-256 check.
    $ghReleaseFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
        @('Install-GitHubCliFromRelease', 'Get-GitHubCliReleaseTag', 'Get-SourceHash') -contains $_.Name })
    Assert-True ($ghReleaseFunctions.Count -eq 3) 'Bootstrap must define Install-GitHubCliFromRelease, Get-GitHubCliReleaseTag and Get-SourceHash'
    $fallbackProbe = @{ Installed = $false; Release = 0; Winget = 0 }
    $fallbackAccount = & {
        foreach ($function in $githubFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
        function Find-GitHubCli { if ($fallbackProbe.Installed) { 'Invoke-FixtureGitHub' } else { '' } }
        function Get-Command { param([string]$Name, [object]$ErrorAction) $null }
        function Install-Prerequisite { param([string]$Id) $fallbackProbe.Winget = $fallbackProbe.Winget + 1 }
        function Install-GitHubCliFromRelease { $fallbackProbe.Release = $fallbackProbe.Release + 1; $fallbackProbe.Installed = $true }
        function Test-InteractiveHost { $false }
        function Write-Line {}
        function Write-Ok {}
        function Invoke-FixtureGitHub { $global:LASTEXITCODE = 0 }
        function Invoke-NativeStdout($File, $Arguments) { @{ Text = '{"id":42,"login":"fixture-user","name":"Fixture User"}' } }
        function Invoke-Native($File, $Arguments) { @{ Code = 0 } }
        Connect-GitHubOnce
    }
    Assert-True ($fallbackProbe.Release -eq 1 -and $fallbackProbe.Winget -eq 0) 'Without winget, setup must install GitHub CLI from the official release instead of stopping'
    Assert-True ($fallbackAccount.login -eq 'fixture-user') 'After the release install, setup must connect the GitHub account'

    $ghFixtureRoot = Join-Path $testRoot 'gh release'
    [IO.Directory]::CreateDirectory($ghFixtureRoot) | Out-Null
    $ghFixtureZip = Join-Path $ghFixtureRoot 'fixture.zip'
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $zipStream = [IO.File]::Open($ghFixtureZip, [IO.FileMode]::Create)
    try {
        $zipArchive = New-Object IO.Compression.ZipArchive($zipStream, [IO.Compression.ZipArchiveMode]::Create)
        try {
            $writer = New-Object IO.StreamWriter($zipArchive.CreateEntry('bin/gh.exe').Open())
            try { $writer.Write('fixture gh executable') } finally { $writer.Dispose() }
            $writer = New-Object IO.StreamWriter($zipArchive.CreateEntry('LICENSE').Open())
            try { $writer.Write('fixture license') } finally { $writer.Dispose() }
        } finally { $zipArchive.Dispose() }
    } finally { $zipStream.Dispose() }
    foreach ($releaseCase in @(@{ Name = 'verified'; Valid = $true }, @{ Name = 'tampered'; Valid = $false })) {
        $localAppData = Join-Path $ghFixtureRoot ('LocalAppData ' + $releaseCase.Name)
        $installedGh = Join-Path $localAppData 'Programs\GitHub CLI\gh.exe'
        $releaseResult = & {
            foreach ($function in $ghReleaseFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
            function Get-GitHubCliReleaseTag { 'v9.8.7' }
            function Write-Line {}
            function Write-Ok {}
            function Invoke-StreamDownload([string]$Url, [string]$Destination, [string]$ItemLabel) {
                if ($Url -like '*/gh_9.8.7_checksums.txt') {
                    $hash = (Get-SourceHash $ghFixtureZip).Replace('-', '').ToLowerInvariant()
                    if (-not $releaseCase.Valid) { $hash = '0' * 64 }
                    [IO.File]::WriteAllText($Destination, "$hash  gh_9.8.7_windows_amd64.zip`n$('1' * 64)  gh_9.8.7_windows_arm64.zip`n")
                } elseif ($Url -like '*/v9.8.7/gh_9.8.7_windows_amd64.zip') {
                    Copy-Item -LiteralPath $ghFixtureZip -Destination $Destination
                } else { throw "Unexpected download: $Url" }
            }
            $savedLocalAppData = $env:LOCALAPPDATA
            $savedPath = $env:Path
            $savedArch = $script:arch
            try {
                $env:LOCALAPPDATA = $localAppData
                $script:arch = 'x64'
                try { Install-GitHubCliFromRelease; 'installed' } catch { $_.Exception.Message }
            } finally { $env:LOCALAPPDATA = $savedLocalAppData; $env:Path = $savedPath; $script:arch = $savedArch }
        }
        if ($releaseCase.Valid) {
            Assert-True ($releaseResult -eq 'installed') "A verified GitHub CLI release must install; got: $releaseResult"
            Assert-True ((Test-Path -LiteralPath $installedGh -PathType Leaf) -and [IO.File]::ReadAllText($installedGh) -eq 'fixture gh executable') 'gh.exe must land where setup and Git Branch Panel look for GitHub CLI'
        } else {
            Assert-True ($releaseResult -match 'SHA-256') "A tampered GitHub CLI download must be refused; got: $releaseResult"
            Assert-True (-not (Test-Path -LiteralPath $installedGh)) 'A tampered GitHub CLI download must not leave gh.exe behind'
        }
    }
    $bootstrapFunction = $ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq 'Invoke-Bootstrap' }
    Assert-True ($bootstrapFunction.Extent.Text.IndexOf('Connect-GitHubOnce') -lt $bootstrapFunction.Extent.Text.IndexOf('Sync-Source')) 'GitHub sign-in must run before downloading the workstation source'

    & {
        $authorFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
            @('Parse-GitHubIdentityJson', 'Save-GitHubAccount', 'Set-GitHubDefaultAuthor', 'Invoke-Native', 'Invoke-NativeStdout') -contains $_.Name })
        foreach ($function in $authorFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
        $okLines = New-Object Collections.Generic.List[string]
        function Write-Line {}
        function Write-Ok([string]$Text) { $okLines.Add($Text) }
        $previousGit = $script:git
        $previousGlobal = $env:GIT_CONFIG_GLOBAL
        $previousAuthorProfile = $env:USERPROFILE
        $previousManaged = $script:managedGitAuthor
        try {
            $script:git = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
            $env:USERPROFILE = Join-Path $testRoot 'git-author-profile'
            $authorAccountFile = Join-Path $env:USERPROFILE '.vscode-workstation\config\workstation-setup\github-account.json'
            $env:GIT_CONFIG_GLOBAL = Join-Path $testRoot 'git-author-settings'
            [IO.File]::WriteAllText($env:GIT_CONFIG_GLOBAL, '', $utf8)
            $author = Parse-GitHubIdentityJson '{"id":42,"login":"fixture-user","name":"Fixture User"}'
            Set-GitHubDefaultAuthor $author
            Assert-True ($script:managedGitAuthor -eq $true) 'Initial managed global Git author marks managedGitAuthor true'
            Save-GitHubAccount $author -ManagedGitAuthor:$script:managedGitAuthor
            Assert-True ((& $script:git config --global --get user.name) -ceq 'Fixture User') 'A new terminal uses the verified full GitHub author name'
            Assert-True ((& $script:git config --global --get user.email) -ceq '42+fixture-user@users.noreply.github.com') 'A new terminal uses the accounts GitHub address'
            $savedFirst = [IO.File]::ReadAllText($authorAccountFile) | ConvertFrom-Json
            Assert-True ($savedFirst.managedGitAuthor.login -ceq 'fixture-user' -and $savedFirst.managedGitAuthor.name -ceq 'Fixture User' -and $savedFirst.managedGitAuthor.email -ceq '42+fixture-user@users.noreply.github.com') 'Save-GitHubAccount persists managedGitAuthor metadata'
            $original = [IO.File]::ReadAllText($env:GIT_CONFIG_GLOBAL)
            Set-GitHubDefaultAuthor $author
            Assert-True ([IO.File]::ReadAllText($env:GIT_CONFIG_GLOBAL) -ceq $original) 'Repeated setup leaves the global Git author stable'
            & $script:git config --global user.name 'fixture-user'
            Set-GitHubDefaultAuthor $author
            Assert-True ((& $script:git config --global --get user.name) -ceq 'Fixture User') 'A stored login used as Git author is upgraded to the full name for the same account'
            $switchedAuthor = Parse-GitHubIdentityJson '{"id":99,"login":"second-user","name":"Second Developer"}'
            Set-GitHubDefaultAuthor $switchedAuthor
            Assert-True ($script:managedGitAuthor -eq $true) 'Account switch keeps managedGitAuthor true'
            Save-GitHubAccount $switchedAuthor -ManagedGitAuthor:$script:managedGitAuthor
            Assert-True ((& $script:git config --global --get user.name) -ceq 'Second Developer') 'Account switch updates managed global Git user.name to the new user'
            Assert-True ((& $script:git config --global --get user.email) -ceq '99+second-user@users.noreply.github.com') 'Account switch updates managed global Git user.email to the new user'
            $savedSwitched = [IO.File]::ReadAllText($authorAccountFile) | ConvertFrom-Json
            Assert-True ($savedSwitched.login -ceq 'second-user' -and $savedSwitched.managedGitAuthor.login -ceq 'second-user' -and $savedSwitched.managedGitAuthor.name -ceq 'Second Developer' -and $savedSwitched.managedGitAuthor.email -ceq '99+second-user@users.noreply.github.com') 'Account switch updates managedGitAuthor in github-account.json to the new user'
            [IO.File]::WriteAllText($authorAccountFile, '{"schema":1,"login":"fixture-user","id":"42","email":"42+fixture-user@users.noreply.github.com","source":"gh-oauth"}', $utf8)
            & $script:git config --global user.name 'Legacy Full Name'
            & $script:git config --global user.email '42+fixture-user@users.noreply.github.com'
            Set-GitHubDefaultAuthor $switchedAuthor
            Assert-True ($script:managedGitAuthor -eq $true) 'v4.0.4 upgrade account switch keeps managedGitAuthor true'
            Assert-True ((& $script:git config --global --get user.name) -ceq 'Second Developer') 'v4.0.4 upgrade account switch updates user.name'
            Assert-True ((& $script:git config --global --get user.email) -ceq '99+second-user@users.noreply.github.com') 'v4.0.4 upgrade account switch updates user.email'
            [IO.File]::WriteAllText($env:GIT_CONFIG_GLOBAL, '', $utf8)
            & $script:git config --global user.name 'Personal Dev'
            $okLines.Clear()
            Set-GitHubDefaultAuthor $switchedAuthor
            Assert-True ($script:managedGitAuthor -eq $false) 'Half-configured global Git with custom user.name sets managedGitAuthor false'
            Assert-True ((& $script:git config --global --get user.name) -ceq 'Personal Dev') 'Half-configured global Git preserves existing user.name'
            Assert-True ((& $script:git config --global --get user.email) -ceq '99+second-user@users.noreply.github.com') 'Half-configured global Git fills missing user.email from GitHub account'
            Assert-True (($okLines -join "`n") -match 'Personal Dev' -and ($okLines -join "`n") -notmatch 'Second Developer') 'Half-configured global Git logs the effective kept user.name'
            & $script:git config --global user.name 'Other Person'
            & $script:git config --global user.email 'other@example.invalid'
            $other = [IO.File]::ReadAllText($env:GIT_CONFIG_GLOBAL)
            Set-GitHubDefaultAuthor $author
            Assert-True ($script:managedGitAuthor -eq $false) 'Deliberately configured unrelated author clears managedGitAuthor'
            Assert-True ([IO.File]::ReadAllText($env:GIT_CONFIG_GLOBAL) -ceq $other) 'A deliberately configured global Git identity must be preserved'
        } finally {
            $script:git = $previousGit
            $script:managedGitAuthor = $previousManaged
            $env:USERPROFILE = $previousAuthorProfile
            if ($null -eq $previousGlobal) { Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue }
            else { $env:GIT_CONFIG_GLOBAL = $previousGlobal }
        }
    }

    $stableIde = New-Ide '1.149.0' -Commit 'fd90a6deb0'
    $olderLayout = New-Ide '1.120.0'
    $insiders = New-Ide '1.150.0' -ApplicationName 'code-insiders'
    $portable = New-Ide '1.147.0'
    [IO.Directory]::CreateDirectory((Join-Path $portable 'data')) | Out-Null
    $installFunctions = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and
        @('Test-Ide', 'Install-Prerequisite') -contains $_.Name })
    $probe = @{ Installed = $false; Winget = @() }
    $savedEditorOverride = $env:VSCODE_INSTALL_DIR
    try {
        Remove-Item Env:VSCODE_INSTALL_DIR -ErrorAction SilentlyContinue
        $installReady = & {
            $DryRun = $false; $PreviewChanges = $false; $script:arch = 'arm64'
            foreach ($function in $installFunctions) { . ([scriptblock]::Create($function.Extent.Text)) }
            function Write-Line {}
            function Write-Ok {}
            function Update-SessionPath { param([switch]$AfterInstall) }
            function Get-Command { param($Name, $ErrorAction) if ($Name -eq 'winget.exe') { @{ Source = 'Invoke-FixtureWinget' } } }
            function Invoke-FixtureWinget { $probe.Winget = $args; $probe.Installed = $true; $global:LASTEXITCODE = 0 }
            function Find-Ide { if ($probe.Installed) { [pscustomobject]@{ Root = $stableIde; Version = '1.149.0' } } }
            Test-Ide $null
        }
        Assert-True ($installReady -and $env:VSCODE_INSTALL_DIR -eq $stableIde) 'When VS Code is missing, setup must select the verified installation after winget finishes'
        Assert-True (($probe.Winget -join ' ') -match '^install --id Microsoft\.VisualStudioCode.* --architecture arm64 .* --scope user --custom /copilotcli=none$') 'VS Code installation must use the native user-scope package without an additional CLI'
    } finally { $env:VSCODE_INSTALL_DIR = $savedEditorOverride }
    $missingIde = Join-Path $testRoot 'Missing IDE Folder'
    $appData = Join-Path $testRoot 'AppData Roaming'
    $emptyAppData = Join-Path $testRoot 'AppData never started'
    $savedSettings = Join-Path $appData 'Code\User\settings.json'
    [IO.Directory]::CreateDirectory((Split-Path $savedSettings -Parent)) | Out-Null
    [IO.Directory]::CreateDirectory($emptyAppData) | Out-Null
    [IO.File]::WriteAllText($savedSettings, '{"editor.fontSize":19}', $utf8)
    $null = Invoke-Quiet @('init', '--quiet', '--bare', $remote)
    $null = Invoke-Quiet @('init', '--quiet', $fixture)
    Write-Fixture 'package.json' ('{"name":"vscode-workstation-setup","version":"' + $version + '"}')
    Write-Fixture 'bin/workstation-setup.js' @'
const fs = require('fs');
fs.appendFileSync(process.env.WORKSTATION_BOOTSTRAP_TEST_LOG, JSON.stringify({ command: process.argv[2], args: process.argv.slice(3), entry: process.argv[1], ide: process.env.VSCODE_INSTALL_DIR, gitBash: process.env.GIT_BASH_PATH }) + '\n');
if (process.env.WORKSTATION_BOOTSTRAP_TEST_FAIL === process.argv[2]) {
  console.error('Setup incomplete: fixture ' + process.argv[2] + ' failure: \u041e\u0448\u0438\u0431\u043a\u0430 \u2717');
  process.exit(7);
}
if (process.argv[2] === 'full-reset') {
  const path = require('node:path');
  const data = path.join(process.env.APPDATA, 'Code');
  const backup = path.join(process.env.APPDATA, 'fixture-full-reset-backup');
  if (fs.existsSync(data)) {
    fs.renameSync(data, backup);
    console.log('Full reset backup: ' + backup);
  }
}
console.log('fixture ' + process.argv[2] + ' ok: \u0413\u043e\u0442\u043e\u0432\u043e');
'@
    Write-Fixture 'scripts/bootstrap.ps1' ([IO.File]::ReadAllText($bootstrap))
    $first = Publish-Fixture 'first'

    $run = Invoke-Scenario 'install'
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 2 -and $run.Calls[0].command -eq 'install' -and $run.Calls[1].command -eq 'doctor') 'Command 2 must install and then run Doctor' $run
    Assert-True ($run.Calls[0].args -notcontains '--clean-extensions' -and $run.Calls[0].args -notcontains '--reset-profile' -and $run.Calls[0].args -contains 'povilitel') 'Command 2 must keep other extensions and forward the name' $run
    Assert-True ($run.Calls[0].args -contains '--apply-profile') 'Command 2 must set every profile value again, not keep values of older setups' $run
    Assert-True ($run.Calls[0].args -contains '--quiet-completion' -and $run.Calls[0].args -notcontains '--auto-approve' -and $run.Calls[0].args -notcontains '--allow-portable-fallback') 'Command 2 keeps normal completion and uses no editor internals' $run
    Assert-True ($run.Calls[0].ide -eq $stableIde -and $run.Calls[1].ide -eq $stableIde -and $run.Output -match 'VS Code 1\.149\.0:') 'Install and Doctor must use the active commit-based VS Code installation' $run
    Assert-True ([IO.File]::ReadAllText($savedSettings) -eq '{"editor.fontSize":19}') 'Command 2 does not reset the existing VS Code profile' $run
    Assert-True ($run.Calls[0].gitBash -and (Test-Path -LiteralPath $run.Calls[0].gitBash -PathType Leaf) -and $run.Calls[1].gitBash -eq $run.Calls[0].gitBash) 'Install and Doctor must receive the verified Git Bash path' $run
    Assert-True ($run.Output -match [regex]::Escape($first) -and $run.Result.state -eq 'stages-complete' -and $run.Output -match '\[6/6\]') 'Command 2 must report the synced commit, six steps and the result' $run
    Assert-True ($run.Output.Contains("fixture install ok: $([char]0x0413)")) 'UTF-8 installer output must reach the console intact' $run
    $downloadBase = Join-Path $download 'vscode-workstation-1482672623'
    $source = Join-Path $downloadBase 'source'
    Assert-True (-not (Test-Path -LiteralPath $downloadBase) -and (Test-Path -LiteralPath $download) -and $run.Output -match 'Downloaded setup files removed') 'A successful command must delete its downloaded setup files and keep the chosen download root' $run
    Assert-True ($run.Output -match 'MANCHO SETTING VS CODE') 'Installer output must show the VS Code title' $run
    Assert-True (([regex]::Matches($run.Output, 'Previous step: \d').Count -eq 5) -and ([regex]::Matches($run.Output, 'Final step: \d').Count -eq 1)) 'Each of the six completed steps must print exactly one duration' $run
    $run = Invoke-Scenario 'install-lite' -ExtensionProfile lite
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 2 -and ($run.Calls[0].args -join ' ') -match '--extension-profile lite' -and ($run.Calls[1].args -join ' ') -match '--extension-profile lite') 'Lite update must select the same profile for installation and Doctor' $run

    $run = Invoke-Scenario 'clean' 'CleanExtensions'
    Assert-True ($run.Exit -eq 0 -and ((@($run.Calls | ForEach-Object { $_.command })) -join ',') -eq 'full-reset,install,doctor') 'Command 1 must reset, install and run Doctor without launching the editor' $run
    Assert-True ($run.Calls[0].args -contains '--confirm-full-reset' -and $run.Calls[1].ide -eq $stableIde) 'Command 1 must confirm the reset and use the checked VS Code installation' $run
    foreach ($flag in '--clean-extensions', '--reset-profile', '--quiet-completion') {
        Assert-True ($run.Calls[1].args -contains $flag) "Command 1 must forward $flag" $run
    }
    Assert-True ($run.Calls[1].args -notcontains '--apply-profile') 'Command 1 starts from an empty profile and needs no apply-profile' $run
    Assert-True ($run.Result.resetBackup -eq (Join-Path $appData 'fixture-full-reset-backup') -and $run.Output -match 'Command 1 = clean install' -and $run.Output -match '\[1/7\]' -and $run.Output -match '\[7/7\]') 'Command 1 must report the backup and seven steps' $run
    Assert-True ((-not (Test-Path -LiteralPath $savedSettings)) -and [IO.File]::ReadAllText((Join-Path $run.Result.resetBackup 'User\settings.json')) -eq '{"editor.fontSize":19}') 'Command 1 preserves existing profile settings in its backup' $run
    Assert-True (-not (Test-Path -LiteralPath $downloadBase) -and $run.Output -match 'Downloaded setup files removed') 'Command 1 must delete its downloaded setup files too' $run

    $freshAppData = Join-Path $testRoot 'AppData new computer'
    [IO.Directory]::CreateDirectory($freshAppData) | Out-Null
    $run = Invoke-Scenario 'clean-new-computer' 'CleanExtensions' -AppData $freshAppData
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 3 -and $run.Calls[1].command -eq 'install') 'Command 1 must work before the editor has ever opened' $run

    $run = Invoke-Scenario 'reset-fail' 'CleanExtensions' 'full-reset'
    Assert-True ($run.Exit -eq 7 -and $run.Calls.Count -eq 1 -and $run.Result.state -eq 'failed' -and $run.Output -match 'Stage: Clean install') 'A failed reset must stop before the IDE start and the install' $run

    foreach ($mode in 'CleanExtensions', '') {
        $closes = Invoke-Scenario ('closes-' + $mode) $mode -IdeCloses
        Assert-True ($closes.Exit -eq 0 -and $closes.Output -match 'VS Code closed' -and @($closes.Calls | Where-Object { $_.command -eq 'install' }).Count -eq 1 -and @($closes.Calls | Where-Object { $_.command -eq 'read-host' }).Count -eq 0) 'Both commands must close a running editor normally and continue' $closes
        $run = Invoke-Scenario ('open-' + $mode) $mode -IdeOpen
        Assert-True ($run.Exit -eq 3 -and $run.Calls.Count -eq 0 -and $run.Result.state -eq 'paused' -and $run.Output -match 'PAUSED: VS Code is still running') 'Both commands must pause without changes while VS Code is open' $run
        Assert-True ($run.Output -match 'Code  PID 4242  C:\\Fixture IDE\\Code\.exe') 'The pause must name the blocking process, its PID and path' $run
        $other = Invoke-Scenario ('insiders-' + $mode) $mode -InsidersOpen
        Assert-True ($other.Exit -eq 0 -and $other.Calls.Count -ge 2) 'VS Code Insiders must not block either command for VS Code Stable' $other
    }
    $run = Invoke-Scenario 'other-session' -OtherSession
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 2 -and $run.Calls[0].command -eq 'install') 'VS Code in another Windows session must not block this user' $run
    $run = Invoke-Scenario 'ide-terminal' -Terminal 'vscode'
    Assert-True ($run.Exit -eq 3 -and $run.Calls.Count -eq 0 -and $run.Output -match 'terminal of an editor') 'An editor terminal must pause and point to Windows PowerShell' $run
    $run = Invoke-Scenario 'missing-ide' -Ide $missingIde
    Assert-True ($run.Exit -eq 4 -and $run.Calls.Count -eq 0 -and $run.Result.state -eq 'ide-not-ready' -and $run.Output -match 'VS Code Stable installation is unavailable' -and $run.Output -match 'code\.visualstudio\.com/download') 'Invalid explicit installation must stop with the official download link' $run
    $run = Invoke-Scenario 'legacy-code-packaging' -Ide $olderLayout
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 2 -and $run.Calls[0].ide -eq $olderLayout -and $run.Output -match 'VS Code 1\.120\.0:') 'VS Code with an unversioned resources path remains supported' $run
    $run = Invoke-Scenario 'wrong-product' -Ide $insiders
    Assert-True ($run.Exit -eq 4 -and $run.Calls.Count -eq 0 -and $run.Result.state -eq 'ide-not-ready') 'Another product cannot pass VS Code Stable validation' $run
    $run = Invoke-Scenario 'portable-data' -Ide $portable
    Assert-True ($run.Exit -eq 4 -and $run.Calls.Count -eq 0 -and $run.Output -match 'portable mode uses a separate data folder') 'Portable data cannot accidentally be managed as a standard installation' $run
    $run = Invoke-Scenario 'never-started' -AppData $emptyAppData
    Assert-True ($run.Exit -eq 0 -and $run.Calls.Count -eq 2 -and $run.Calls[0].command -eq 'install') 'Both commands can configure VS Code before its first launch' $run

    $localLauncher = Join-Path $fixture 'scripts\bootstrap.ps1'
    $localEntry = Join-Path $fixture 'bin\workstation-setup.js'
    $originalSource = $remote
    $remote = Join-Path $testRoot 'missing-remote-for-local.git'
    try {
        foreach ($mode in '', 'CleanExtensions') {
            $run = Invoke-Scenario ('local-' + $mode) $mode -Launcher $localLauncher -LocalSource
            Assert-True ($run.Exit -eq 0 -and $run.Calls[-1].command -eq 'doctor' -and $run.Calls[-1].entry -eq $localEntry -and $run.Output -match 'Use local VS Code Workstation source') 'Both local modes must run the existing checkout with no remote' $run
            Assert-True ((Test-Path -LiteralPath $localEntry -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $fixture '.git')) -and -not (Test-Path -LiteralPath $downloadBase)) 'Local installation must not remove its checkout, Git history or create a remote cache' $run
        }
    } finally { $remote = $originalSource }

    Write-Fixture 'extra/new-file.txt' 'second'
    $second = Publish-Fixture 'second'
    # A download that an older setup or a failed run left behind: the next successful command removes all of it.
    [IO.Directory]::CreateDirectory($source) | Out-Null
    $leftover = Join-Path $source 'leftover.tmp'
    [IO.File]::WriteAllText($leftover, 'stale')
    $run = Invoke-Scenario 'update'
    Assert-True ($run.Exit -eq 0 -and $run.Output -match [regex]::Escape($second)) 'Updates must fetch the newest commit' $run
    Assert-True (-not (Test-Path -LiteralPath $downloadBase)) 'Updates must remove the downloaded files, including what an older download left behind' $run

    $stale = Join-Path $testRoot 'stale-launcher.ps1'
    [IO.File]::WriteAllText($stale, ([IO.File]::ReadAllText($bootstrap) + "`n# older web copy`n"), $utf8)
    $run = Invoke-Scenario 'stale' '' '' $stale
    Assert-True ($run.Exit -eq 0 -and $run.Output -match 'Running the newest bootstrap' -and $run.Calls.Count -eq 2 -and $run.Result.state -eq 'stages-complete') 'A stale launcher must hand off to the newest bootstrap once' $run

    $run = Invoke-Scenario 'keep-download' 'KeepDownload'
    Assert-True ($run.Exit -eq 0 -and (Test-Path -LiteralPath (Join-Path $source 'bin\workstation-setup.js')) -and $run.Output -match 'Downloaded setup kept for the checks' -and (Split-Path $run.Result.diagnosticsDirectory -Parent) -eq $downloadBase) 'KeepDownload retains the downloaded copy and its logs' $run
    $priorMarker = Join-Path $source 'prior-download.txt'
    [IO.File]::WriteAllText($priorMarker, 'keep prior download')
    $priorStamp = [IO.File]::GetLastWriteTimeUtc((Join-Path $downloadBase 'source-commit.json'))
    $run = Invoke-Scenario 'preview-lite' 'PreviewChanges' -ExtensionProfile lite -IdeOpen -Terminal 'vscode'
    Assert-True ($run.Exit -eq 0 -and $run.Result.state -eq 'dry-run' -and $run.Calls.Count -eq 1 -and $run.Calls[0].command -eq 'preview' -and ($run.Calls[0].args -join ' ') -eq '--extension-profile lite --name povilitel') 'Preview from an open IDE terminal must run only the lite preview and forward the profile name' $run
    Assert-True ([IO.File]::ReadAllText($priorMarker) -eq 'keep prior download' -and [IO.File]::GetLastWriteTimeUtc((Join-Path $downloadBase 'source-commit.json')) -eq $priorStamp -and @(Get-ChildItem -LiteralPath $download -Filter 'staging-*').Count -eq 0) 'Preview must clean its private download and preserve all previous setup sources and stamps' $run
    $fallback = Join-Path $testRoot 'WorkstationSetup\last-repair.txt'
    [IO.Directory]::CreateDirectory((Split-Path $fallback -Parent)) | Out-Null
    [IO.File]::WriteAllText($fallback, 'existing repair request')
    $run = Invoke-Scenario 'preview-cli-fails' 'PreviewChanges' 'preview' -ExtensionProfile lite -IdeOpen
    Assert-True ($run.Exit -eq 7 -and $run.Calls.Count -eq 1 -and $run.Result.state -eq 'failed' -and $run.Result.reason -match 'preview failed' -and [string]::IsNullOrEmpty($run.Result.repairTextFile) -and [IO.File]::ReadAllText($fallback) -eq 'existing repair request') 'A preview CLI failure must propagate its exit code without creating a chat repair task' $run
    $saved = $remote
    $remote = Join-Path $testRoot 'missing-preview-remote.git'
    try { $run = Invoke-Scenario 'preview-offline' 'PreviewChanges' -ExtensionProfile lite -IdeOpen } finally { $remote = $saved }
    Assert-True ($run.Exit -eq 1 -and $run.Result.state -eq 'failed' -and $run.Calls.Count -eq 0 -and [string]::IsNullOrEmpty($run.Result.repairTextFile) -and [IO.File]::ReadAllText($fallback) -eq 'existing repair request') 'Failed preview must report the download error and leave the existing repair task untouched' $run
    Assert-True ([IO.File]::ReadAllText($priorMarker) -eq 'keep prior download' -and @(Get-ChildItem -LiteralPath $download -Filter 'staging-*').Count -eq 0) 'Failed preview must leave its parent clean and prior download intact' $run
    $run = Invoke-Scenario 'after-keep' ''
    Assert-True ($run.Exit -eq 0 -and -not (Test-Path -LiteralPath $downloadBase) -and [string]::IsNullOrEmpty($run.Result.diagnosticsDirectory)) 'The next ordinary command deletes the kept copy and reports no deleted log folder' $run

    $run = Invoke-Scenario 'install-fail' '' 'install'
    Assert-True ($run.Exit -eq 7 -and $run.Calls.Count -eq 1 -and $run.Result.state -eq 'failed' -and $run.Output -match 'Diagnose this VS Code Workstation setup failure') 'An incomplete install must surface its exit code and skip Doctor' $run
    Assert-True ($run.Output -match 'BEGIN SETUP REPAIR TASK' -and $run.Output -match 'Repair text file:') 'Repair text must reach a file and the terminal without a clipboard' $run
    Assert-True ((Test-Path -LiteralPath (Join-Path $source 'bin\workstation-setup.js')) -and -not (Test-Path -LiteralPath (Join-Path $source '.git'))) 'A failed command keeps the downloaded source (repository files only) for the repair task' $run
    $leftoverStaging = @(Get-ChildItem -LiteralPath $downloadBase -Directory -Filter 'staging-*' -ErrorAction SilentlyContinue)
    Assert-True ($leftoverStaging.Count -eq 0) 'A failed command must still remove temporary staging directories' $run
    $report = Get-Content -LiteralPath (Join-Path $run.Result.diagnosticsDirectory 'setup-failure.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($report.sourceCommit -eq $second -and $report.stage -eq 'install' -and $report.failure.Contains([string][char]0x2717)) 'The failure report must keep the commit and the Unicode error' $run

    $run = Invoke-Scenario 'doctor-fail' '' 'doctor'
    Assert-True ($run.Exit -eq 7 -and $run.Calls.Count -eq 2 -and $run.Calls[1].command -eq 'doctor' -and (Test-Path -LiteralPath $run.Result.repairTextFile -PathType Leaf)) 'A Doctor failure must surface its exit code and save diagnostics' $run

    $saved = $remote
    $remote = Join-Path $testRoot 'missing.git'
    $run = Invoke-Scenario 'offline'
    $remote = $saved
    Assert-True ($run.Exit -eq 1 -and $run.Calls.Count -eq 0 -and $run.Output -match '\[SETUP FAILED\] Stage: Download the newest setup' -and $run.Result.state -eq 'failed') 'A download failure must stop before any setup change' $run

    $dry = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $bootstrap -DryRun 2>&1 | ForEach-Object { "$_" }
    Assert-True ($LASTEXITCODE -eq 0 -and ($dry -join "`n") -match 'DRY-RUN') 'Dry run must succeed without downloading' $null

    $dry = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $bootstrap -DryRun -CleanExtensions 2>&1 | ForEach-Object { "$_" }
    Assert-True ($LASTEXITCODE -eq 0 -and ($dry -join "`n") -match 'back up the VS Code profile and extensions') 'Command 1 dry run must describe the VS Code backup' $null

    Write-Host "PASS: $passed bootstrap checks (commands 1/2, full reset, automatic IDE close, download cleanup, editor terminal, IDE versions, update, stale launcher, failures, offline, dry run)"
} finally {
    if ((Split-Path $testRoot -Leaf) -match '^workstation-bootstrap-test-[a-f0-9]{32}$') {
        $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
        if ($node) { & $node -e "require('fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:3})" $testRoot }
    }
}
