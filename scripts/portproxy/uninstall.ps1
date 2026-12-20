#Requires -RunAsAdministrator

param(
  [string]$InstallDir = 'C:\ProgramData\SOWA\portproxy',
  [string]$TaskName = 'SOWA-PortProxy-Sync',
  [string]$NetshPath = 'netsh.exe'
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Portproxy helper removal requires an elevated Administrator PowerShell session.'
}

$helperSource = Join-Path $PSScriptRoot 'helper.ps1'
if (-not (Test-Path -LiteralPath $helperSource -PathType Leaf)) {
  throw 'Missing helper.ps1 next to uninstall.ps1.'
}
$configPath = Join-Path $InstallDir 'config.json'
. $helperSource -ConfigPath $configPath -NetshPath $NetshPath

$ledgerPath = Join-Path $InstallDir 'ledger.json'
$desiredDir = $null
if (Test-Path -LiteralPath $configPath -PathType Leaf) {
  $config = Read-PortproxyConfig -Path $configPath -VerifyVersion $false
  if (-not [string]::IsNullOrWhiteSpace($config.ledgerPath)) {
    $ledgerPath = $config.ledgerPath
  }
  if (-not [string]::IsNullOrWhiteSpace($config.desiredDir)) {
    $desiredDir = $config.desiredDir
  }
}

$cleanup = Remove-OwnedPortproxyRules -LedgerPath $ledgerPath -NetshPath $NetshPath
if (-not $cleanup.Ok) {
  [Console]::Error.WriteLine('Failed to remove owned portproxy rules: ' + $cleanup.Error)
  [Console]::Error.WriteLine('Portproxy ownership ledger and helper files were kept; resolve the failure and rerun uninstall.')
  exit 1
}

$taskQuery = Invoke-PortproxyNative -FilePath 'schtasks.exe' -Arguments @('/Query', '/TN', $TaskName)
if ($taskQuery.ExitCode -eq 0) {
  $taskDelete = Invoke-PortproxyNative -FilePath 'schtasks.exe' -Arguments @('/Delete', '/TN', $TaskName, '/F')
  if ($taskDelete.ExitCode -ne 0) {
    [Console]::Error.WriteLine("Failed to remove scheduled task $TaskName (schtasks exit $($taskDelete.ExitCode)). Portproxy helper files were kept.")
    exit 1
  }
}

if ($null -ne $desiredDir -and (Test-Path -LiteralPath $desiredDir -PathType Container)) {
  $ownerFiles = @(Get-ChildItem -LiteralPath $desiredDir -Filter '*.json' -File -ErrorAction SilentlyContinue)
  foreach ($ownerFile in $ownerFiles) {
    Remove-Item -LiteralPath $ownerFile.FullName -Force -ErrorAction Stop
  }
}

$filesToRemove = @(
  (Join-Path $InstallDir 'helper.ps1'),
  (Join-Path $InstallDir 'version.json'),
  (Join-Path $InstallDir 'config.json'),
  $ledgerPath
)
foreach ($fileToRemove in $filesToRemove) {
  if (Test-Path -LiteralPath $fileToRemove -PathType Leaf) {
    Remove-Item -LiteralPath $fileToRemove -Force -ErrorAction Stop
  }
}

if (Test-Path -LiteralPath $InstallDir -PathType Container) {
  $remainingEntries = @(Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
  if ($remainingEntries.Count -eq 0) {
    Remove-Item -LiteralPath $InstallDir -Force -ErrorAction Stop
  }
}

Write-Output 'SOWA portproxy helper uninstalled.'
exit 0
