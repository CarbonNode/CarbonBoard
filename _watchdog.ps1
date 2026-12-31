# Keeps CarbonBoard alive. It is not just the soundboard any more: with the
# virtual cable pinned as the Windows default microphone, Discord is listening to
# a cable that ONLY CarbonBoard feeds. If it dies, the mic goes silent rather
# than falling back to a real one - so this has to be watched, not assumed.
#
# Every run logs one line, so "did the watchdog even run at logon" is answerable
# from the log (2026-09-16: CarbonBoard did not come up at logon and the log had
# no way of saying whether the watchdog had looked).
$log = "$env:APPDATA\carbonboard\carbonboard-data\watchdog.log"
$exe = "$env:LOCALAPPDATA\Programs\CarbonBoard\CarbonBoard.exe"
# Start a process that must OUTLIVE this script. Both watchdog tasks run under
# CortexHiddenRun.exe, whose job object has KILL_ON_JOB_CLOSE and no breakaway:
# a Start-Process child dies the instant the script exits. 2026-09-19 13:45-13:50
# CarbonBoard was "restarted" nine times and lived under a minute each time (no
# quit line in main.log = hard kill) until nothing was feeding the cable at all.
# Win32_Process.Create runs in the WMI host -- outside the job, same session.
function Start-Detached([string]$File, [string]$Arguments = '') {
  $cmd = ('"{0}" {1}' -f $File, $Arguments).Trim()
  try {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } -ErrorAction Stop
    if ($r.ReturnValue -eq 0) { return }
  } catch { }
  # Fallback: explorer is outside the job too.
  Start-Process explorer.exe -ArgumentList $cmd
}

# The Stream Deck app can quit silently with no crash recorded, both seconds into sign-in
# (2026-11-11, 2026-12-27) and mid-session on "DeviceManager suspending, 0002" / "CUEHubComm do
# disconnect" (2026-12-27 11:10, 2026-12-30 11:10): every audio-profile key dies with no warning.
# Each run rotates StreamDeck.log, so its contents describe only the last run: a healthy start
# writes "Device connected", and a deliberate Quit or Windows shutdown writes
# "ESDShutdownManagerPrivate::shutdownServices" (older builds: "cleanQuit" / "Application event
# loop ended"). Restart it when settled and either it never connected or died without clean quit;
# leave an intentionally closed app alone.
function Test-DeckStartDied([string]$DeckLog, [datetime]$SignIn, [datetime]$Now) {
  $f = Get-Item $DeckLog -ErrorAction SilentlyContinue
  $settled = $Now.AddMinutes(-5)
  if (-not $f -or $SignIn -gt $settled -or $f.LastWriteTime -gt $settled) { return $false }
  if ($f.LastWriteTime -lt $SignIn) { return $true }
  if (-not (Select-String -Path $DeckLog -Pattern 'Device connected' -SimpleMatch -Quiet)) { return $true }
  return -not (Select-String -Path $DeckLog -Pattern 'ESDShutdownManagerPrivate::shutdownServices|cleanQuit|Application event loop ended' -Quiet)
}
$deckExe = "$env:ProgramFiles\Elgato\StreamDeck\StreamDeck.exe"
$shell = Get-Process explorer -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1
if ($shell -and (Test-Path $deckExe) -and -not (Get-Process StreamDeck -ErrorAction SilentlyContinue) -and
    (Test-DeckStartDied "$env:APPDATA\Elgato\StreamDeck\logs\StreamDeck.log" $shell.StartTime (Get-Date))) {
  Start-Detached $deckExe '--runinbk'
  Add-Content -Path $log -Value ("{0}  started the Stream Deck app: it was not running and exited without a clean shutdown" -f (Get-Date -Format s))
}

$p = Get-Process CarbonBoard -ErrorAction SilentlyContinue
if (-not $p) {
  Start-Detached $exe "--minimized"
  Add-Content -Path $log -Value ("{0}  restarted CarbonBoard (session {1})" -f (Get-Date -Format s), (Get-Process -Id $PID).SessionId)
} else {
  Add-Content -Path $log -Value ("{0}  ok  pid={1} since {2}" -f (Get-Date -Format s), ($p | Select-Object -First 1).Id, ($p | Sort-Object StartTime | Select-Object -First 1).StartTime.ToString('s'))
}
