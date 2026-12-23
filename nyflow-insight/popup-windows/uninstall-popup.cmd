@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall-popup.ps1" %*
set RC=%ERRORLEVEL%
if "%NYFLOW_NOPAUSE%"=="" pause
exit /b %RC%
