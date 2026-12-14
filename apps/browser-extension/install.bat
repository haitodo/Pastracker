@echo off
setlocal DisableDelayedExpansion
node "%~dp0scripts\install.mjs"
set "result=%errorlevel%"
if /i not "%~1"=="--no-ui" pause
exit /b %result%
