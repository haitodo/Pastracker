@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

set "task=build:all"
if /i "%~1"=="unpacked" (
    set "task=build:unpacked"
    shift
)
set "interactive=1"
if /i "%~1"=="--no-ui" set "interactive="

echo Pastracker - %task%
rem Skip broken Corepack shims and check standalone pnpm installations too.
if defined PNPM_HOME set "PATH=%PATH%;%PNPM_HOME%\bin;%PNPM_HOME%"
if defined LOCALAPPDATA set "PATH=%PATH%;%LOCALAPPDATA%\pnpm\bin;%LOCALAPPDATA%\pnpm"
for /f "delims=" %%P in ('where.exe pnpm.exe pnpm.cmd 2^>nul') do (
    call "%%P" --version >nul 2>&1
    if not errorlevel 1 (
        set "pnpmBin=%%P"
        goto :build
    )
)
echo [Error] Install Node.js and pnpm, then check that pnpm --version works.
set "result=1"
goto :finish

:build
if not exist "node_modules\esbuild\package.json" (
    echo Installing browser extension dependencies...
    call "%pnpmBin%" --filter @pastracker/browser-extension... install --frozen-lockfile
    if errorlevel 1 goto :failed
)
call "%pnpmBin%" run %task%
if errorlevel 1 goto :failed

echo.
if defined interactive (
    start "" explorer.exe "%CD%\dist"
    node scripts\install.mjs
)
set "result=0"
goto :finish

:failed
set "result=%errorlevel%"
echo [Error] Packaging failed. See the error above.

:finish
if defined interactive pause
popd
exit /b %result%
