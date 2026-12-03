#Requires -Version 5.1
param([string]$CliPath, [string]$ExtensionsDir)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$source=$PSScriptRoot
$cli=$CliPath
$extensionRoot=$ExtensionsDir
if (-not $cli -or -not $extensionRoot) {
    $pathsModule=Join-Path (Split-Path (Split-Path $source -Parent) -Parent) 'lib\paths.js'
    if (-not (Test-Path -LiteralPath $pathsModule -PathType Leaf)) { throw 'Run workstation-setup.js install or supply -CliPath and -ExtensionsDir.' }
    $node=Get-Command node.exe -ErrorAction Stop
    $resolvedJson=& $node.Source -e 'console.log(JSON.stringify(require(process.argv[1]).getEnvironmentPaths()))' $pathsModule
    if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the VS Code installation' }
    $resolved=$resolvedJson | ConvertFrom-Json
    if (-not $cli) { $cli=$resolved.cliPath }
    if (-not $extensionRoot) { $extensionRoot=$resolved.extensionsDir }
}
if (-not $cli) { throw 'VS Code CLI not found' }
if (-not (Test-Path -LiteralPath $cli)) { throw 'VS Code CLI not found' }
$manifest=Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$id=$manifest.publisher+'.'+$manifest.name
$installed=Join-Path $extensionRoot ($id+'-'+$manifest.version)
$panelFiles=@('package.json') + @($manifest.files)
$pin=Get-Content -LiteralPath (Join-Path $source 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($pin.id -cne $id -or $pin.version -cne $manifest.version -or $panelFiles -notcontains 'extension.js') { throw 'Invalid Git Branch Panel package manifest' }
foreach($name in $panelFiles) {
  $file=Join-Path $source $name
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw ('Required panel asset is missing: '+$name) }
  $entry=$pin.files.PSObject.Properties[$name]
  if (-not $entry -or $entry.Value -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -cne $entry.Value) { throw ('Panel source checksum mismatch: '+$name) }
}

function Test-PanelFile { param([string]$Name)
  $target=Join-Path $installed $Name
  if(-not (Test-Path -LiteralPath $target)){return $false}
  if($Name -eq 'package.json'){
    $actual=Get-Content -LiteralPath $target -Raw -Encoding UTF8 | ConvertFrom-Json
    $actual.PSObject.Properties.Remove('__metadata')
    return (($actual | ConvertTo-Json -Depth 30 -Compress) -eq ($manifest | ConvertTo-Json -Depth 30 -Compress))
  }
  return ((Get-FileHash -LiteralPath $target).Hash -eq (Get-FileHash -LiteralPath (Join-Path $source $Name)).Hash)
}

$listed = & $cli --extensions-dir $extensionRoot --list-extensions --show-versions
$same = $listed -contains ($id+'@'+$manifest.version)
foreach($name in $panelFiles) {
  $target=Join-Path $installed $name
  if (-not (Test-PanelFile $name)) { $same=$false }
}
if($same){Write-Output ('VERIFIED: already installed '+$id+'@'+$manifest.version+' in '+$extensionRoot);exit 0}

$backup=Join-Path $env:USERPROFILE ('.vscode-workstation\backups\github-panel-install-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
New-Item -ItemType Directory -Path $backup -Force | Out-Null
if(Test-Path -LiteralPath $extensionRoot){Get-ChildItem -LiteralPath $extensionRoot -Directory | Where-Object {$_.Name -like ($id+'-*')} | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $backup $_.Name) -Recurse}}

function New-PanelVsix {
param([Parameter(Mandatory=$true)][string]$Source,[Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
$manifest=Get-Content -LiteralPath (Join-Path $Source 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$identity="$($manifest.publisher).$($manifest.name)"
$vsix=@"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Language="en-US" Id="$identity" Version="$($manifest.version)" Publisher="$($manifest.publisher)"/><DisplayName>$($manifest.displayName)</DisplayName><Description xml:space="preserve">VS Code Explorer extension</Description><Tags></Tags><Categories>Other</Categories><GalleryFlags>Public</GalleryFlags><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="$($manifest.engines.vscode)"/><Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/><Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/></Properties></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true"/></Assets></PackageManifest>
"@
$types='<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="json" ContentType="application/json"/><Default Extension="png" ContentType="image/png"/><Default Extension="css" ContentType="text/css"/><Default Extension="md" ContentType="text/markdown"/><Default Extension="txt" ContentType="text/plain"/><Default Extension="js" ContentType="application/javascript"/><Default Extension="vsixmanifest" ContentType="text/xml"/></Types>'
$stream=[System.IO.File]::Open($Output,[System.IO.FileMode]::Create)
$zip=[System.IO.Compression.ZipArchive]::new($stream,[System.IO.Compression.ZipArchiveMode]::Create)
try {

  $textEntries=@{'extension.vsixmanifest'=$vsix;'[Content_Types].xml'=$types}
  foreach($name in $textEntries.Keys){
    $entry=$zip.CreateEntry($name)
    $writer=[System.IO.StreamWriter]::new($entry.Open(),[System.Text.UTF8Encoding]::new($false))
    try{$writer.Write($textEntries[$name])}finally{$writer.Dispose()}
  }


  $fileEntries=@{}
  foreach($name in (@('package.json') + @($manifest.files))){$fileEntries['extension/'+$name]=Join-Path $Source $name}
  foreach($entryName in $fileEntries.Keys){
    $entry=$zip.CreateEntry($entryName)
    $entryStream=$entry.Open()
    $fileStream=[System.IO.File]::OpenRead($fileEntries[$entryName])
    try{
      $fileStream.CopyTo($entryStream)
    }finally{
      $fileStream.Dispose()
      $entryStream.Dispose()
    }
  }
} finally {$zip.Dispose();$stream.Dispose()}
Write-Output $Output
}

$archive=Join-Path $backup ($manifest.name+'-'+$manifest.version+'.vsix')
New-PanelVsix -Source $source -Output $archive
& $cli --extensions-dir $extensionRoot --install-extension $archive --force
$installExit=$LASTEXITCODE
$listed = & $cli --extensions-dir $extensionRoot --list-extensions --show-versions
if($listed -notcontains ($id+'@'+$manifest.version)){throw 'CLI did not register the expected extension version'}
foreach($name in $panelFiles) {
  if(-not (Test-PanelFile $name)){throw ('Installed file mismatch: '+$name)}
}
if($installExit -ne 0){Write-Warning ('CLI exited '+$installExit+' after installing; registration and both file hashes verified separately.')}
Write-Output ('VERIFIED: '+$id+'@'+$manifest.version+' in '+$extensionRoot)
Write-Output ('Backup: '+$backup)
