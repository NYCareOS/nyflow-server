# NYFlow popup installer (Windows 10/11). Shows scan results from the central server. Safe to run again.
# Does not touch HiwinScan (the beta receiver and its popup): other folder, other task name.
param(
  [string]$Server = '',
  [ValidateSet('', 'pharmacy', 'er')][string]$Room = ''
)
$ErrorActionPreference = 'Stop'
$Name = 'NYFlowPopup'
$Dir = Join-Path $env:ProgramFiles $Name
$Exe = Join-Path $Dir "$Name.exe"
$Ini = Join-Path $Dir 'popup.ini'
function Stop-WithMessage([string]$Text) { Write-Host "STOPPED: $Text" -ForegroundColor Red; exit 1 }

# ---- checks, nothing is changed yet ----
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Stop-WithMessage 'Right-click install-popup.cmd and choose "Run as administrator".' }
$source = Join-Path $PSScriptRoot 'Popup.cs'
if (-not (Test-Path -LiteralPath $source)) { Stop-WithMessage 'Extract the whole zip first, then run install-popup.cmd.' }
if (-not $Server) { $Server = Read-Host 'Central server address (example http://192.0.2.10:8080)' }
$Server = $Server.Trim().TrimEnd('/')
if ($Server -notmatch '://') { $Server = "http://$Server" }
if ($Server -notmatch '^https?://[A-Za-z0-9.-]+(:\d{1,5})?$') { Stop-WithMessage 'The address must look like http://IP:8080' }
if ($Server -match '^http://[^:]+$') { $Server = "${Server}:8080" }
while (-not $Room) {
  $answer = (Read-Host 'Where is this PC? 1 = Pharmacy, 2 = Emergency room').Trim()
  if ($answer -eq '1') { $Room = 'pharmacy' } elseif ($answer -eq '2') { $Room = 'er' }
}
$Room = $Room.ToLowerInvariant()

# ---- build first, so a failed build leaves the old popup running ----
$build = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $build | Out-Null
try {
  Add-Type -Path $source -OutputAssembly (Join-Path $build "$Name.exe") -OutputType WindowsApplication `
    -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions

  if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $Name -Confirm:$false }
  Get-Process -Name $Name -ErrorAction SilentlyContinue | ForEach-Object { $_ | Stop-Process -Force; $_.WaitForExit(10000) | Out-Null }
  $sounds = Join-Path $Dir 'sounds'
  New-Item -ItemType Directory -Force -Path $sounds | Out-Null
  Copy-Item -LiteralPath (Join-Path $build "$Name.exe") -Destination $Exe -Force
} finally { Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue }
# Only missing files are copied, so staff recordings in sounds\ survive a re-install
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'voice') -Filter *.wav | Where-Object { -not (Test-Path -LiteralPath (Join-Path $sounds $_.Name)) } | Copy-Item -Destination $sounds
[IO.File]::WriteAllText($Ini, "SERVER=$Server`r`nROOM=$Room`r`n", (New-Object Text.UTF8Encoding $false))
Get-ChildItem -LiteralPath $Dir -Recurse -File | Unblock-File

# Runs as whoever is logged in, with normal rights
Register-ScheduledTask -TaskName $Name -Description 'Shows scan results from the NYFlow central server' `
  -Action (New-ScheduledTaskAction -Execute "`"$Exe`"") -Trigger (New-ScheduledTaskTrigger -AtLogOn) `
  -Principal (New-ScheduledTaskPrincipal -GroupId 'S-1-5-32-545' -RunLevel Limited) `
  -Settings (New-ScheduledTaskSettingsSet -MultipleInstances Parallel -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) -Force | Out-Null
Start-ScheduledTask -TaskName $Name

# ---- report ----
Write-Host "Popup   : installed in $Dir"
Write-Host "Server  : $Server   Room: $Room"
try {
  $feed = Invoke-RestMethod -UseBasicParsing -Uri "$Server/api/notify?since=0&room=$Room" -TimeoutSec 10
  if ($feed.room -ne $Room) { throw 'The server answered for another room.' }
  Write-Host 'READY' -ForegroundColor Green; exit 0
} catch {
  $code = 0
  if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
  if ($code -eq 403) { Write-Host "NOT READY: the server does not know this PC. Add its IP to RX_SCREEN_IP or ER_SCREEN_IP in .env on the central server, then run: docker compose up -d" -ForegroundColor Yellow }
  else { Write-Host "NOT READY: cannot read from $Server. Check the address, the firewall (TCP 8080) and that the scan receiver is on." -ForegroundColor Yellow }
  exit 2
}
