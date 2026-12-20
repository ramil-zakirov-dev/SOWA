#Requires -RunAsAdministrator

param(
  [string]$InstallDir = 'C:\ProgramData\SOWA\portproxy',
  [string]$TaskName = 'SOWA-PortProxy-Sync'
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Portproxy helper installation requires an elevated Administrator PowerShell session.'
}

$sourceDir = $PSScriptRoot
$sourceHelper = Join-Path $sourceDir 'helper.ps1'
$sourceVersion = Join-Path $sourceDir 'version.json'
foreach ($requiredPath in @($sourceHelper, $sourceVersion)) {
  if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
    throw "Missing portproxy helper payload: $requiredPath"
  }
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$versionText = [System.IO.File]::ReadAllText($sourceVersion, $utf8)
if ($versionText.Length -gt 0 -and [int][char]$versionText[0] -eq 0xFEFF) {
  $versionText = $versionText.Substring(1)
}
$versionDocument = $null
try {
  $versionDocument = ConvertFrom-Json -InputObject $versionText
} catch {
  throw 'version.json is not valid JSON.'
}
$version = $null
if ($versionDocument -is [string]) {
  $version = $versionDocument.Trim()
} elseif ($null -ne $versionDocument -and $versionDocument -is [System.Management.Automation.PSCustomObject]) {
  $versionProp = $versionDocument.PSObject.Properties['version']
  if ($null -ne $versionProp -and $versionProp.Value -is [string]) {
    $version = $versionProp.Value.Trim()
  }
}
if ([string]::IsNullOrWhiteSpace($version)) {
  throw 'version.json does not contain a valid version.'
}

$localAppData = $env:LOCALAPPDATA
if ([string]::IsNullOrWhiteSpace($localAppData)) {
  throw 'LOCALAPPDATA is not available for the installing user.'
}
$desiredDir = Join-Path $localAppData 'SOWA\portproxy\owners'
$resultDir = Join-Path $localAppData 'SOWA\portproxy\results'
$helperDest = Join-Path $InstallDir 'helper.ps1'
$versionDest = Join-Path $InstallDir 'version.json'
$configPath = Join-Path $InstallDir 'config.json'
$ledgerPath = Join-Path $InstallDir 'ledger.json'

[void][System.IO.Directory]::CreateDirectory($InstallDir)
[void][System.IO.Directory]::CreateDirectory($desiredDir)
[void][System.IO.Directory]::CreateDirectory($resultDir)

$icaclsPath = Join-Path $env:SystemRoot 'System32\icacls.exe'
$previousPreference = $ErrorActionPreference
try {
  $ErrorActionPreference = 'Continue'
  $aclOutput = & $icaclsPath $InstallDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' 2>&1
  $aclExitCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $previousPreference
}
if ($aclExitCode -ne 0) {
  throw "Failed to set install directory permissions (icacls exit $aclExitCode)."
}

Copy-Item -LiteralPath $sourceHelper -Destination $helperDest -Force
Copy-Item -LiteralPath $sourceVersion -Destination $versionDest -Force

$config = [pscustomobject]@{
  desiredDir = $desiredDir
  resultDir = $resultDir
  ledgerPath = $ledgerPath
  version = $version
}
$configJson = $config | ConvertTo-Json -Depth 5 -Compress
$tempConfig = Join-Path $InstallDir ('.config.json.' + $PID + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
  [System.IO.File]::WriteAllText($tempConfig, $configJson + "`n", $utf8)
  if (Test-Path -LiteralPath $configPath) {
    [System.IO.File]::Replace($tempConfig, $configPath, [NullString]::Value)
  } else {
    [System.IO.File]::Move($tempConfig, $configPath)
  }
} catch {
  if (Test-Path -LiteralPath $tempConfig) {
    Remove-Item -LiteralPath $tempConfig -Force -ErrorAction SilentlyContinue
  }
  throw "Failed to write portproxy config: $($_.Exception.Message)"
}

$taskArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $helperDest + '" -ConfigPath "' + $configPath + '"'
$taskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArguments
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName $TaskName -Action $taskAction -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null

$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$taskFolder = $scheduler.GetFolder('\')
$registeredTask = $taskFolder.GetTask($TaskName)
try {
  try {
    $securityDescriptor = $registeredTask.GetSecurityDescriptor(0xF)
  } catch {
    $securityDescriptor = $registeredTask.GetSecurityDescriptor(0x4)
  }
  $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $userAce = '(A;;GRGX;;;' + $userSid + ')'
  if ($securityDescriptor -notmatch [regex]::Escape($userAce)) {
    $securityDescriptor = $securityDescriptor + $userAce
    $registeredTask.SetSecurityDescriptor($securityDescriptor, 0)
  }
} finally {
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($registeredTask)
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($taskFolder)
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($scheduler)
}

Write-Output "SOWA portproxy helper installed (version $version). Task: $TaskName"
