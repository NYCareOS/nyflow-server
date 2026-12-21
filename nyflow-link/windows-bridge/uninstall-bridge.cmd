@echo off
setlocal
powershell.exe -NoProfile -File "%~dp0setup.ps1" uninstall
if errorlevel 1 (
  echo Setup failed. Check the message above.
  pause
  exit /b 1
)
echo Done.
exit /b 0
