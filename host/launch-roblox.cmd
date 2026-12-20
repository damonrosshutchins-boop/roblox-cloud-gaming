@echo off
setlocal EnableExtensions
set "ROBLOX_EXE="
for /f "delims=" %%D in ('dir /b /ad /o-d "%LOCALAPPDATA%\Roblox\Versions" 2^>nul') do (
  if not defined ROBLOX_EXE if exist "%LOCALAPPDATA%\Roblox\Versions\%%D\RobloxPlayerBeta.exe" set "ROBLOX_EXE=%LOCALAPPDATA%\Roblox\Versions\%%D\RobloxPlayerBeta.exe"
)
if not defined ROBLOX_EXE (
  echo Roblox Player was not found in %LOCALAPPDATA%\Roblox\Versions.
  exit /b 1
)
set "GUARD_DIR=%LOCALAPPDATA%\RobloxCloudPlay"
set "GUARD_EXE=%GUARD_DIR%\roblox-guard.exe"
set "GUARD_SRC=%~dp0roblox-guard.cs"
if not exist "%GUARD_DIR%" mkdir "%GUARD_DIR%" >nul 2>&1
if not exist "%GUARD_EXE%" "%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /out:"%GUARD_EXE%" "%GUARD_SRC%" > "%GUARD_DIR%\guard-compile.log" 2>&1
if exist "%GUARD_EXE%" start "" "%GUARD_EXE%"
start "" "%ROBLOX_EXE%"
exit /b 0
