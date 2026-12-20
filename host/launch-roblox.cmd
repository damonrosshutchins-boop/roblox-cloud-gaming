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
if not exist "%GUARD_EXE%" (
  echo The Roblox guard is not installed. Roblox was not started.
  exit /b 1
)
start "" "%GUARD_EXE%"
set "GUARD_WAIT=0"
:waitguard
tasklist /FI "IMAGENAME eq roblox-guard.exe" /NH 2>nul | find /I "roblox-guard.exe" >nul
if errorlevel 1 goto guardnext
rem The process is up; check once more a second later so a guard that
rem failed to install its hooks cannot let Roblox start without it.
ping -n 2 127.0.0.1 >nul
tasklist /FI "IMAGENAME eq roblox-guard.exe" /NH 2>nul | find /I "roblox-guard.exe" >nul
if errorlevel 1 goto guardfailed
goto guardready
:guardnext
set /a GUARD_WAIT+=1
if %GUARD_WAIT% GEQ 20 goto guardfailed
ping -n 2 127.0.0.1 >nul
goto waitguard
:guardfailed
echo The Roblox guard did not start. Roblox was not started.
exit /b 1
:guardready
start "" "%ROBLOX_EXE%"
exit /b 0
