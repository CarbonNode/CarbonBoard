# Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\watchdog.test.ps1
# Loads only Test-DeckStartDied out of _watchdog.ps1, so nothing is started.
param([string]$Watchdog = (Join-Path (Split-Path -Parent $PSScriptRoot) '_watchdog.ps1'))
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Watchdog, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-DeckStartDied' }, $true)
. ([scriptblock]::Create($fn.Extent.Text))
$now = Get-Date
$tmp = [IO.Path]::GetTempFileName()
$bad = 0
function Check([string]$What, [bool]$Want, [string]$Text, [int]$LogAgeMin, [int]$SignInAgeMin) {
  Set-Content $tmp $Text
  (Get-Item $tmp).LastWriteTime = $now.AddMinutes(-$LogAgeMin)
  $got = Test-DeckStartDied $tmp $now.AddMinutes(-$SignInAgeMin) $now
  if ($got -ne $Want) { $script:bad++ }
  '{0}  {1}' -f $(if ($got -eq $Want) { 'ok  ' } else { 'FAIL' }), $What
}
$dead = "LOG SESSION STARTED`r`nRunning with arguments: '--runinbk'"
$worked = "$dead`r`nonDeviceStatusChanged  Device connected, id: @(1)[4057/128/X]"
Check 'died at start: start it' $true $dead 10 12
Check 'never started since sign-in: start it' $true $worked 60 10
Check 'had connected, then closed: leave it' $false $worked 10 60
Check 'start is under 5 minutes old: wait' $false $dead 2 30
Check 'signed in under 5 minutes ago: wait' $false $worked 60 2
Remove-Item $tmp
if (Test-DeckStartDied $tmp $now.AddHours(-1) $now) { $bad++; 'FAIL  no log at all: leave it' } else { 'ok    no log at all: leave it' }
if ($bad) { "$bad failed"; exit 1 }
'all passed'
