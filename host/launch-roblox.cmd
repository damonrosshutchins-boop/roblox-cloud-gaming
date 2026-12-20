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
start "" "%ROBLOX_EXE%"
exit /b 0
