param(
  [string]$ConfigPath = 'C:\ProgramData\SOWA\portproxy\config.json',
  [string]$NetshPath = 'netsh.exe'
)

$script:AllowedRuleKeys = @('listenAddress', 'listenPort', 'connectAddress', 'connectPort')
$script:ListenAddressPattern = '^127\.0\.0\.(?:2[0-4][0-9]|25[0-5]|1[0-9]{2}|[1-9][0-9]|[2-9])$'
$script:OwnerKeyPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
$script:MutexName = 'SOWA-PortProxy-Helper-Reconcile'
$script:MaxErrorLength = 500

function Limit-PortproxyError {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return 'unknown error' }
  $singleLine = ($Text -replace "[\r\n]+", ' ').Trim()
  if ($singleLine.Length -gt $script:MaxErrorLength) {
    return $singleLine.Substring(0, $script:MaxErrorLength)
  }
  return $singleLine
}

function Get-PortproxyProperty {
  param($Object, [string]$Name)
  if ($null -eq $Object) { return $null }
  foreach ($property in $Object.PSObject.Properties) {
    if ($property.Name -ceq $Name) { return $property }
  }
  return $null
}

function Read-PortproxyJsonFile {
  param([string]$Path, [string]$Label)
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $text = [System.IO.File]::ReadAllText($Path, $utf8)
  if ($text.Length -gt 0 -and [int][char]$text[0] -eq 0xFEFF) {
    $text = $text.Substring(1)
  }
  if ([string]::IsNullOrWhiteSpace($text)) { throw "$Label is empty" }
  try {
    return (ConvertFrom-Json -InputObject $text)
  } catch {
    throw "$Label is not valid JSON"
  }
}

function Write-PortproxyJsonAtomic {
  param([string]$Path, $Value)
  $directory = [System.IO.Path]::GetDirectoryName($Path)
  if ([string]::IsNullOrEmpty($directory)) { throw 'Target path has no directory' }
  [void][System.IO.Directory]::CreateDirectory($directory)
  $json = ($Value | ConvertTo-Json -Depth 8 -Compress)
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $tempPath = Join-Path $directory ('.' + [System.IO.Path]::GetFileName($Path) + '.' + $PID + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    [System.IO.File]::WriteAllText($tempPath, $json + "`n", $utf8)
    if (Test-Path -LiteralPath $Path) {
      [System.IO.File]::Replace($tempPath, $Path, [NullString]::Value)
    } else {
      [System.IO.File]::Move($tempPath, $Path)
    }
  } catch {
    if (Test-Path -LiteralPath $tempPath) {
      Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
    }
    throw ('Failed to write ' + [System.IO.Path]::GetFileName($Path))
  }
}

function Test-PortproxyIntegralNumber {
  param($Value)
  if ($null -eq $Value) { return $false }
  if ($Value -is [bool] -or $Value -is [string]) { return $false }
  if (-not ($Value -is [int] -or $Value -is [long] -or $Value -is [decimal] -or $Value -is [double] -or $Value -is [single] -or $Value -is [int16] -or $Value -is [byte])) {
    return $false
  }
  try {
    $number = [double]$Value
  } catch {
    return $false
  }
  if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) { return $false }
  return ([Math]::Floor($number) -eq $number)
}

function Test-PortproxyPortNumber {
  param($Value)
  if (-not (Test-PortproxyIntegralNumber $Value)) { return $false }
  try {
    $number = [double]$Value
  } catch {
    return $false
  }
  return ($number -ge 1 -and $number -le 65535)
}

function Get-PortproxyEndpointKey {
  param($Rule)
  return ('{0}:{1}' -f $Rule.listenAddress, [int]$Rule.listenPort)
}

function Test-PortproxyRuleEqual {
  param($Left, $Right)
  if ($null -eq $Left -or $null -eq $Right) { return $false }
  return (
    $Left.listenAddress -ceq $Right.listenAddress -and
    [int]$Left.listenPort -eq [int]$Right.listenPort -and
    $Left.connectAddress -ceq $Right.connectAddress -and
    [int]$Left.connectPort -eq [int]$Right.connectPort
  )
}

function ConvertTo-PortproxyRule {
  param($Rule, [string]$Context)
  if ($null -eq $Rule -or -not ($Rule -is [System.Management.Automation.PSCustomObject])) {
    throw "$Context must be an object"
  }
  $propertyNames = @($Rule.PSObject.Properties | ForEach-Object { $_.Name })
  foreach ($name in $propertyNames) {
    if ($script:AllowedRuleKeys -cnotcontains $name) {
      throw "$Context has an unknown key"
    }
  }
  foreach ($key in $script:AllowedRuleKeys) {
    if ($propertyNames -cnotcontains $key) {
      throw "$Context is missing $key"
    }
  }
  $listenAddress = $Rule.listenAddress
  if (-not ($listenAddress -is [string]) -or -not ($listenAddress -cmatch $script:ListenAddressPattern)) {
    throw "$Context.listenAddress must be in 127.0.0.2..127.0.0.255"
  }
  $connectAddress = $Rule.connectAddress
  if (-not ($connectAddress -is [string]) -or $connectAddress -cne '127.0.0.1') {
    throw "$Context.connectAddress must be 127.0.0.1"
  }
  if (-not (Test-PortproxyPortNumber $Rule.listenPort)) {
    throw "$Context.listenPort must be an integer in 1..65535"
  }
  if (-not (Test-PortproxyPortNumber $Rule.connectPort)) {
    throw "$Context.connectPort must be an integer in 1..65535"
  }
  return [pscustomobject]@{
    listenAddress = $listenAddress
    listenPort = [int]$Rule.listenPort
    connectAddress = $connectAddress
    connectPort = [int]$Rule.connectPort
  }
}

function ConvertTo-PortproxyRules {
  param($Rules, [string]$Context)
  if ($null -eq $Rules -or -not ($Rules -is [System.Array])) {
    throw "$Context must be an array"
  }
  $seenEndpoints = @{}
  $normalized = New-Object System.Collections.ArrayList
  $index = 0
  foreach ($rawRule in $Rules) {
    $rule = ConvertTo-PortproxyRule -Rule $rawRule -Context ('{0}[{1}]' -f $Context, $index)
    $endpoint = Get-PortproxyEndpointKey -Rule $rule
    if ($seenEndpoints.ContainsKey($endpoint)) {
      throw "Duplicate listen endpoint in $Context"
    }
    $seenEndpoints[$endpoint] = $true
    [void]$normalized.Add($rule)
    $index += 1
  }
  return $normalized.ToArray()
}

function Read-PortproxyLedger {
  param([string]$LedgerPath)
  if (-not (Test-Path -LiteralPath $LedgerPath -PathType Leaf)) { return @() }
  $document = Read-PortproxyJsonFile -Path $LedgerPath -Label 'Ownership ledger'
  if ($null -eq $document -or -not ($document -is [System.Management.Automation.PSCustomObject])) {
    throw 'Ownership ledger is malformed'
  }
  $schemaProp = Get-PortproxyProperty $document 'schemaVersion'
  if ($null -ne $schemaProp) {
    if (-not (Test-PortproxyIntegralNumber $schemaProp.Value) -or [int]$schemaProp.Value -ne 1) {
      throw 'Ownership ledger is malformed'
    }
  }
  $rulesProp = Get-PortproxyProperty $document 'rules'
  if ($null -eq $rulesProp -or -not ($rulesProp.Value -is [System.Array])) {
    throw 'Ownership ledger is malformed'
  }
  try {
    return @(ConvertTo-PortproxyRules -Rules $rulesProp.Value -Context 'ledger rules')
  } catch {
    throw 'Ownership ledger is malformed'
  }
}

function Write-PortproxyLedger {
  param([string]$LedgerPath, $Rules)
  $ruleArray = @()
  if ($null -ne $Rules) { $ruleArray = @($Rules) }
  $document = [pscustomobject]@{
    schemaVersion = 1
    rules = $ruleArray
  }
  Write-PortproxyJsonAtomic -Path $LedgerPath -Value $document
}

function Invoke-PortproxyNative {
  param([string]$FilePath, [string[]]$Arguments)
  $previousPreference = $ErrorActionPreference
  $outputLines = New-Object System.Collections.ArrayList
  $exitCode = 1
  try {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $rawOutput = & $FilePath @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    if ($null -eq $exitCode) { $exitCode = 0 }
    foreach ($line in @($rawOutput)) {
      if ($null -ne $line) {
        [void]$outputLines.Add(($line | Out-String).TrimEnd())
      }
    }
  } catch {
    $exitCode = 1
    [void]$outputLines.Add('command invocation failed')
  } finally {
    $ErrorActionPreference = $previousPreference
  }
  return [pscustomobject]@{
    ExitCode = [int]$exitCode
    Output = ($outputLines -join "`n")
  }
}

function Get-PortproxyActualRules {
  param([string]$NetshExecutable)
  $response = Invoke-PortproxyNative -FilePath $NetshExecutable -Arguments @('interface', 'portproxy', 'show', 'v4tov4')
  if ($response.ExitCode -ne 0) {
    return [pscustomobject]@{
      Ok = $false
      RulesByEndpoint = @{}
      Error = ('netsh show v4tov4 failed with exit code {0}' -f $response.ExitCode)
    }
  }
  $rulesByEndpoint = @{}
  foreach ($line in ($response.Output -split "`r?`n")) {
    if ($line -match '^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s*$') {
      $listenAddress = $Matches[1]
      $listenPort = 0
      $connectPort = 0
      if (-not [int]::TryParse($Matches[2], [ref]$listenPort)) { continue }
      if (-not [int]::TryParse($Matches[4], [ref]$connectPort)) { continue }
      if ($listenPort -lt 1 -or $listenPort -gt 65535 -or $connectPort -lt 1 -or $connectPort -gt 65535) { continue }
      $rule = [pscustomobject]@{
        listenAddress = $listenAddress
        listenPort = $listenPort
        connectAddress = $Matches[3]
        connectPort = $connectPort
      }
      $rulesByEndpoint[(Get-PortproxyEndpointKey -Rule $rule)] = $rule
    }
  }
  return [pscustomobject]@{
    Ok = $true
    RulesByEndpoint = $rulesByEndpoint
    Error = $null
  }
}

function Invoke-PortproxyNetshAdd {
  param([string]$NetshExecutable, $Rule)
  $arguments = @(
    'interface',
    'portproxy',
    'add',
    'v4tov4',
    ('listenaddress=' + $Rule.listenAddress),
    ('listenport=' + [string]$Rule.listenPort),
    ('connectaddress=' + $Rule.connectAddress),
    ('connectport=' + [string]$Rule.connectPort)
  )
  return Invoke-PortproxyNative -FilePath $NetshExecutable -Arguments $arguments
}

function Invoke-PortproxyNetshDelete {
  param([string]$NetshExecutable, $Rule)
  $arguments = @(
    'interface',
    'portproxy',
    'delete',
    'v4tov4',
    ('listenaddress=' + $Rule.listenAddress),
    ('listenport=' + [string]$Rule.listenPort)
  )
  return Invoke-PortproxyNative -FilePath $NetshExecutable -Arguments $arguments
}

function Read-PortproxyConfig {
  param([string]$Path, [bool]$VerifyVersion = $true)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw 'Portproxy config file is missing'
  }
  $document = Read-PortproxyJsonFile -Path $Path -Label 'Portproxy config'
  if ($null -eq $document -or -not ($document -is [System.Management.Automation.PSCustomObject])) {
    throw 'Portproxy config must be an object'
  }
  foreach ($name in @('desiredDir', 'resultDir', 'ledgerPath', 'version')) {
    $property = Get-PortproxyProperty $document $name
    if ($null -eq $property) { throw "$name is missing from portproxy config" }
    if (-not ($property.Value -is [string]) -or [string]::IsNullOrWhiteSpace($property.Value)) {
      throw "$name must be a non-empty string in portproxy config"
    }
  }
  $desiredDir = (Get-PortproxyProperty $document 'desiredDir').Value
  $resultDir = (Get-PortproxyProperty $document 'resultDir').Value
  $ledgerPath = (Get-PortproxyProperty $document 'ledgerPath').Value
  $configVersion = (Get-PortproxyProperty $document 'version').Value.Trim()

  if ($VerifyVersion -and -not [string]::IsNullOrEmpty($PSScriptRoot)) {
    $versionPath = Join-Path $PSScriptRoot 'version.json'
    if (Test-Path -LiteralPath $versionPath -PathType Leaf) {
      $versionDocument = Read-PortproxyJsonFile -Path $versionPath -Label 'Helper version file'
      $expectedVersion = $null
      if ($versionDocument -is [string]) {
        $expectedVersion = $versionDocument.Trim()
      } elseif ($null -ne $versionDocument -and $versionDocument -is [System.Management.Automation.PSCustomObject]) {
        $versionProp = Get-PortproxyProperty $versionDocument 'version'
        if ($null -ne $versionProp -and $versionProp.Value -is [string]) {
          $expectedVersion = $versionProp.Value.Trim()
        }
      }
      if ([string]::IsNullOrWhiteSpace($expectedVersion)) {
        throw 'Helper version file is invalid'
      }
      if ($configVersion -cne $expectedVersion) {
        throw 'Portproxy helper version does not match installed config version'
      }
    }
  }

  return [pscustomobject]@{
    desiredDir = $desiredDir
    resultDir = $resultDir
    ledgerPath = $ledgerPath
    version = $configVersion
  }
}

function Read-PortproxyOwners {
  param([string]$DesiredDir)
  $owners = New-Object System.Collections.ArrayList
  if (-not (Test-Path -LiteralPath $DesiredDir -PathType Container)) {
    return @()
  }
  $files = @(Get-ChildItem -LiteralPath $DesiredDir -Filter '*.json' -File | Sort-Object Name)
  foreach ($file in $files) {
    $ownerKey = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
    if (-not ($ownerKey -cmatch $script:OwnerKeyPattern) -or $ownerKey.Contains('..')) { continue }
    $entry = [pscustomobject]@{
      OwnerKey = $ownerKey
      RequestId = [long]0
      Rules = @()
      Error = $null
      Valid = $false
    }
    try {
      $document = Read-PortproxyJsonFile -Path $file.FullName -Label 'Owner desired state'
      if ($null -eq $document -or -not ($document -is [System.Management.Automation.PSCustomObject])) {
        throw 'Owner desired state must be an object'
      }
      $ownerProp = Get-PortproxyProperty $document 'ownerKey'
      $requestProp = Get-PortproxyProperty $document 'requestId'
      $rulesProp = Get-PortproxyProperty $document 'rules'
      if ($null -eq $ownerProp -or -not ($ownerProp.Value -is [string]) -or $ownerProp.Value -cne $ownerKey) {
        throw 'Owner desired state ownerKey does not match file name'
      }
      if ($null -eq $requestProp -or -not (Test-PortproxyIntegralNumber $requestProp.Value)) {
        throw 'Owner desired state requestId must be a non-negative integer'
      }
      $requestNumber = [double]$requestProp.Value
      if ($requestNumber -lt 0 -or $requestNumber -gt 9007199254740991) {
        throw 'Owner desired state requestId must be a non-negative integer'
      }
      $entry.RequestId = [long]$requestProp.Value
      if ($null -eq $rulesProp -or -not ($rulesProp.Value -is [System.Array])) {
        throw 'Owner desired state rules must be an array'
      }
      $entry.Rules = @(ConvertTo-PortproxyRules -Rules $rulesProp.Value -Context 'rules')
      $entry.Valid = $true
    } catch {
      $entry.Error = Limit-PortproxyError ('Invalid desired state: ' + $_.Exception.Message)
      $entry.Rules = @()
      $entry.Valid = $false
    }
    [void]$owners.Add($entry)
  }
  return @($owners.ToArray())
}

function Write-PortproxyResult {
  param(
    [string]$ResultDir,
    [string]$OwnerKey,
    [long]$RequestId,
    [bool]$Ok,
    [string]$ErrorText,
    $AppliedRules
  )
  if ($Ok) {
    $ruleArray = @()
    if ($null -ne $AppliedRules) { $ruleArray = @($AppliedRules) }
    $result = [pscustomobject]@{
      ownerKey = $OwnerKey
      requestId = $RequestId
      ok = $true
      appliedRules = $ruleArray
    }
  } else {
    $result = [pscustomobject]@{
      ownerKey = $OwnerKey
      requestId = $RequestId
      ok = $false
      error = (Limit-PortproxyError $ErrorText)
    }
  }
  Write-PortproxyJsonAtomic -Path (Join-Path $ResultDir ($OwnerKey + '.json')) -Value $result
}

function Write-PortproxyResultsForOwners {
  param([string]$ResultDir, $Owners, $FailureMap)
  $allOk = $true
  foreach ($owner in $Owners) {
    if (-not $owner.Valid) {
      $allOk = $false
      Write-PortproxyResult -ResultDir $ResultDir -OwnerKey $owner.OwnerKey -RequestId $owner.RequestId -Ok $false -ErrorText $owner.Error -AppliedRules @()
      continue
    }
    if ($null -ne $FailureMap -and $FailureMap.ContainsKey($owner.OwnerKey)) {
      $allOk = $false
      Write-PortproxyResult -ResultDir $ResultDir -OwnerKey $owner.OwnerKey -RequestId $owner.RequestId -Ok $false -ErrorText $FailureMap[$owner.OwnerKey] -AppliedRules @()
      continue
    }
    Write-PortproxyResult -ResultDir $ResultDir -OwnerKey $owner.OwnerKey -RequestId $owner.RequestId -Ok $true -ErrorText $null -AppliedRules $owner.Rules
  }
  return $allOk
}

function Invoke-PortproxyReconcileLocked {
  param($Config, [string]$NetshExecutable)

  $owners = @(Read-PortproxyOwners -DesiredDir $Config.desiredDir)
  $failures = @{}
  $fatalError = $null

  try {
    $ledgerRules = @()
    try {
      $ledgerRules = @(Read-PortproxyLedger -LedgerPath $Config.ledgerPath)
    } catch {
      throw (Limit-PortproxyError $_.Exception.Message)
    }
    $actualResponse = Get-PortproxyActualRules -NetshExecutable $NetshExecutable
    if (-not $actualResponse.Ok) { throw $actualResponse.Error }
    $actualMap = $actualResponse.RulesByEndpoint
    $ledgerMap = @{}
    foreach ($rule in $ledgerRules) {
      $ledgerMap[(Get-PortproxyEndpointKey -Rule $rule)] = $rule
    }

    $claims = @{}
    foreach ($owner in $owners) {
      if (-not $owner.Valid) { continue }
      foreach ($rule in $owner.Rules) {
        $endpoint = Get-PortproxyEndpointKey -Rule $rule
        if (-not $claims.ContainsKey($endpoint)) {
          $claims[$endpoint] = New-Object System.Collections.ArrayList
        }
        [void]$claims[$endpoint].Add([pscustomobject]@{ Owner = $owner; Rule = $rule })
      }
    }

    foreach ($endpoint in @($claims.Keys)) {
      $claimEntries = @($claims[$endpoint].ToArray())
      $firstRule = $claimEntries[0].Rule
      $hasConflict = $false
      foreach ($claim in $claimEntries) {
        if (-not (Test-PortproxyRuleEqual $claim.Rule $firstRule)) {
          $hasConflict = $true
          break
        }
      }
      if ($hasConflict) {
        foreach ($claim in $claimEntries) {
          if ($claim.Owner.Valid) {
            $claim.Owner.Valid = $false
            $claim.Owner.Error = Limit-PortproxyError ('Listen endpoint conflict across owners for ' + $endpoint)
            $claim.Owner.Rules = @()
          }
        }
      }
    }

    $claims = @{}
    foreach ($owner in $owners) {
      if (-not $owner.Valid) { continue }
      foreach ($rule in $owner.Rules) {
        $endpoint = Get-PortproxyEndpointKey -Rule $rule
        if (-not $claims.ContainsKey($endpoint)) {
          $claims[$endpoint] = New-Object System.Collections.ArrayList
        }
        [void]$claims[$endpoint].Add([pscustomobject]@{ Owner = $owner; Rule = $rule })
      }
    }

    foreach ($endpoint in @($claims.Keys)) {
      if (-not $actualMap.ContainsKey($endpoint)) { continue }
      if ($ledgerMap.ContainsKey($endpoint)) { continue }
      $claimEntries = @($claims[$endpoint].ToArray())
      $desiredRule = $claimEntries[0].Rule
      if (-not (Test-PortproxyRuleEqual $actualMap[$endpoint] $desiredRule)) {
        foreach ($claim in $claimEntries) {
          if ($claim.Owner.Valid) {
            $claim.Owner.Valid = $false
            $claim.Owner.Error = Limit-PortproxyError ('Listen endpoint ' + $endpoint + ' is occupied by an unowned portproxy rule')
            $claim.Owner.Rules = @()
          }
        }
      }
    }

    $claims = @{}
    $desiredMap = @{}
    foreach ($owner in $owners) {
      if (-not $owner.Valid) { continue }
      foreach ($rule in $owner.Rules) {
        $endpoint = Get-PortproxyEndpointKey -Rule $rule
        if (-not $claims.ContainsKey($endpoint)) {
          $claims[$endpoint] = New-Object System.Collections.ArrayList
        }
        [void]$claims[$endpoint].Add([pscustomobject]@{ Owner = $owner; Rule = $rule })
        if (-not $desiredMap.ContainsKey($endpoint)) {
          $desiredMap[$endpoint] = $rule
        }
      }
    }

    $markFailure = {
      param([string]$Endpoint, [string]$Message)
      if (-not $claims.ContainsKey($Endpoint)) { return }
      foreach ($claim in @($claims[$Endpoint].ToArray())) {
        if (-not $failures.ContainsKey($claim.Owner.OwnerKey)) {
          $failures[$claim.Owner.OwnerKey] = Limit-PortproxyError $Message
        }
      }
    }

    $blockedAdds = @{}

    foreach ($endpoint in @($ledgerMap.Keys)) {
      $ownedRule = $ledgerMap[$endpoint]
      $desiredRule = $null
      if ($desiredMap.ContainsKey($endpoint)) { $desiredRule = $desiredMap[$endpoint] }
      $needsRemoval = ($null -eq $desiredRule) -or (-not (Test-PortproxyRuleEqual $ownedRule $desiredRule))
      if (-not $needsRemoval) { continue }
      if ($actualMap.ContainsKey($endpoint)) {
        $deleteResponse = Invoke-PortproxyNetshDelete -NetshExecutable $NetshExecutable -Rule $ownedRule
        if ($deleteResponse.ExitCode -ne 0) {
          if ($null -eq $desiredRule) {
            throw (Limit-PortproxyError ('Failed to remove owned portproxy rule ' + $endpoint + ' (netsh exit code ' + $deleteResponse.ExitCode + ')'))
          }
          $blockedAdds[$endpoint] = $true
          & $markFailure $endpoint ('netsh delete failed for ' + $endpoint + ' (exit code ' + $deleteResponse.ExitCode + ')')
          continue
        }
        $actualMap.Remove($endpoint)
      }
      $ledgerMap.Remove($endpoint)
      Write-PortproxyLedger -LedgerPath $Config.ledgerPath -Rules @($ledgerMap.Values)
    }

    foreach ($endpoint in @($desiredMap.Keys | Sort-Object)) {
      $rule = $desiredMap[$endpoint]
      if ($blockedAdds.ContainsKey($endpoint)) { continue }
      $ownerAlreadyFailed = $false
      foreach ($claim in @($claims[$endpoint].ToArray())) {
        if ($failures.ContainsKey($claim.Owner.OwnerKey)) {
          $ownerAlreadyFailed = $true
          break
        }
      }
      if ($ownerAlreadyFailed) { continue }
      if ($actualMap.ContainsKey($endpoint)) {
        if (Test-PortproxyRuleEqual $actualMap[$endpoint] $rule) { continue }
        throw (Limit-PortproxyError ('Unowned portproxy rule conflict detected for ' + $endpoint))
      }
      $ledgerEntryMatches = $false
      if ($ledgerMap.ContainsKey($endpoint)) {
        $ledgerEntryMatches = Test-PortproxyRuleEqual $ledgerMap[$endpoint] $rule
      }
      if (-not $ledgerEntryMatches) {
        $ledgerMap[$endpoint] = $rule
        Write-PortproxyLedger -LedgerPath $Config.ledgerPath -Rules @($ledgerMap.Values)
      }
      $addResponse = Invoke-PortproxyNetshAdd -NetshExecutable $NetshExecutable -Rule $rule
      if ($addResponse.ExitCode -ne 0) {
        & $markFailure $endpoint ('netsh add failed for ' + $endpoint + ' (exit code ' + $addResponse.ExitCode + ')')
        continue
      }
      $actualMap[$endpoint] = $rule
    }

    $verifyResponse = Get-PortproxyActualRules -NetshExecutable $NetshExecutable
    if (-not $verifyResponse.Ok) { throw $verifyResponse.Error }
    foreach ($owner in $owners) {
      if (-not $owner.Valid) { continue }
      if ($failures.ContainsKey($owner.OwnerKey)) { continue }
      foreach ($rule in $owner.Rules) {
        $endpoint = Get-PortproxyEndpointKey -Rule $rule
        $present = $verifyResponse.RulesByEndpoint.ContainsKey($endpoint)
        if ($present) {
          $present = Test-PortproxyRuleEqual $verifyResponse.RulesByEndpoint[$endpoint] $rule
        }
        if (-not $present) {
          $failures[$owner.OwnerKey] = Limit-PortproxyError ('Portproxy verification failed for rule ' + $endpoint)
          break
        }
      }
    }
  } catch {
    $fatalError = Limit-PortproxyError $_.Exception.Message
  }

  if (-not [string]::IsNullOrEmpty($fatalError)) {
    foreach ($owner in $owners) {
      if ($owner.Valid) {
        $failures[$owner.OwnerKey] = $fatalError
      }
    }
  }

  $allOk = Write-PortproxyResultsForOwners -ResultDir $Config.resultDir -Owners $owners -FailureMap $failures
  if (-not [string]::IsNullOrEmpty($fatalError)) { return $false }
  return $allOk
}

function Invoke-PortproxySync {
  param([string]$ConfigFile, [string]$NetshExecutable)
  try {
    $config = Read-PortproxyConfig -Path $ConfigFile -VerifyVersion $true
  } catch {
    [Console]::Error.WriteLine('Portproxy helper configuration error: ' + (Limit-PortproxyError $_.Exception.Message))
    return 1
  }

  $mutex = $null
  $acquired = $false
  try {
    try {
      $mutex = [System.Threading.Mutex]::new($false, $script:MutexName)
    } catch {
      [Console]::Error.WriteLine('Portproxy helper mutex error: ' + (Limit-PortproxyError $_.Exception.Message))
      return 1
    }
    try {
      $acquired = $mutex.WaitOne([TimeSpan]::FromSeconds(30))
    } catch [System.Threading.AbandonedMutexException] {
      $acquired = $true
    }
    if (-not $acquired) {
      $owners = @(Read-PortproxyOwners -DesiredDir $config.desiredDir)
      $failures = @{}
      foreach ($owner in $owners) {
        if ($owner.Valid) {
          $failures[$owner.OwnerKey] = 'Timed out waiting for portproxy reconcile mutex'
        }
      }
      [void](Write-PortproxyResultsForOwners -ResultDir $config.resultDir -Owners $owners -FailureMap $failures)
      return 1
    }
    $allOk = Invoke-PortproxyReconcileLocked -Config $config -NetshExecutable $NetshExecutable
    if ($allOk) { return 0 }
    return 1
  } finally {
    if ($null -ne $mutex) {
      if ($acquired) {
        try { [void]$mutex.ReleaseMutex() } catch { }
      }
      try { $mutex.Dispose() } catch { }
    }
  }
}

function Remove-OwnedPortproxyRules {
  param(
    [Parameter(Mandatory = $true)][string]$LedgerPath,
    [string]$NetshPath = 'netsh.exe'
  )
  if (-not (Test-Path -LiteralPath $LedgerPath -PathType Leaf)) {
    return [pscustomobject]@{ Ok = $true; Removed = 0; Remaining = 0; Error = $null }
  }
  try {
    $ledgerRules = @(Read-PortproxyLedger -LedgerPath $LedgerPath)
  } catch {
    return [pscustomobject]@{
      Ok = $false
      Removed = 0
      Remaining = 0
      Error = (Limit-PortproxyError $_.Exception.Message)
    }
  }
  $remaining = New-Object System.Collections.ArrayList
  $removedCount = 0
  $firstError = $null
  foreach ($rule in $ledgerRules) {
    $endpoint = Get-PortproxyEndpointKey -Rule $rule
    $response = Invoke-PortproxyNetshDelete -NetshExecutable $NetshPath -Rule $rule
    $deleted = ($response.ExitCode -eq 0)
    if (-not $deleted) {
      $actual = Get-PortproxyActualRules -NetshExecutable $NetshPath
      if ($actual.Ok -and -not $actual.RulesByEndpoint.ContainsKey($endpoint)) {
        $deleted = $true
      }
    }
    if ($deleted) {
      $removedCount += 1
      continue
    }
    [void]$remaining.Add($rule)
    if ([string]::IsNullOrEmpty($firstError)) {
      $firstError = ('Failed to remove owned portproxy rule {0} (netsh exit code {1})' -f $endpoint, $response.ExitCode)
    }
  }
  try {
    Write-PortproxyLedger -LedgerPath $LedgerPath -Rules @($remaining.ToArray())
  } catch {
    if ([string]::IsNullOrEmpty($firstError)) {
      $firstError = 'Failed to persist ownership ledger after rule removal'
    }
    return [pscustomobject]@{
      Ok = $false
      Removed = $removedCount
      Remaining = $remaining.Count
      Error = (Limit-PortproxyError $firstError)
    }
  }
  $ok = ($remaining.Count -eq 0 -and [string]::IsNullOrEmpty($firstError))
  return [pscustomobject]@{
    Ok = $ok
    Removed = $removedCount
    Remaining = $remaining.Count
    Error = $(if ($ok) { $null } else { Limit-PortproxyError $firstError })
  }
}

if ($MyInvocation.InvocationName -ne '.') {
  try {
    $helperExitCode = Invoke-PortproxySync -ConfigFile $ConfigPath -NetshExecutable $NetshPath
  } catch {
    [Console]::Error.WriteLine('Portproxy helper error: ' + (Limit-PortproxyError $_.Exception.Message))
    $helperExitCode = 1
  }
  exit $helperExitCode
}
