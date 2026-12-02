@echo off
setlocal
if not exist "%~dp0installer\bootstrap.ps1" (
  echo Please extract the release ZIP into a normal folder before running Setup.
  echo 압축을 먼저 일반 폴더에 푼 뒤 Setup.cmd를 실행해 주세요.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\bootstrap.ps1" %*
set "result=%errorlevel%"
if not "%result%"=="0" (
  echo Setup failed. Read the error above before retrying.
  pause
)
exit /b %result%
