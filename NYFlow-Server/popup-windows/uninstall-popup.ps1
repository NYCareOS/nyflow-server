# Removes only the NYFlow popup. HiwinScan (beta) on this PC is left as it is.
$ErrorActionPreference = 'Stop'
$Name = 'NYFlowPopup'
$Dir = Join-Path $env:ProgramFiles $Name
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Host 'STOPPED: Right-click uninstall-popup.cmd and choose "Run as administrator".' -ForegroundColor Red; exit 1 }
if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $Name -Confirm:$false }
Get-Process -Name $Name -ErrorAction SilentlyContinue | ForEach-Object { $_ | Stop-Process -Force; $_.WaitForExit(10000) | Out-Null }
if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force }
Write-Host 'Removed.'
