@echo off
setlocal
pushd "%~dp0" || exit /b 1

set "WORKBENCH_URL=http://127.0.0.1:8000"
set "WORKBENCH_PAGE=%WORKBENCH_URL%/"
if /i "%~1"=="accounts" set "WORKBENCH_PAGE=%WORKBENCH_URL%/#accounts"
if /i "%~1"=="server" goto ensure_server
:ensure_server
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\Check-WorkbenchOwner.ps1"
if errorlevel 1 goto failure
call :check_server
if not errorlevel 1 goto server_ready
if not exist ".venv\Scripts\python.exe" goto missing_server
if not exist "frontend\dist\index.html" goto missing_server

powershell.exe -NoProfile -NonInteractive -Command "Start-Process -FilePath '.\.venv\Scripts\python.exe' -ArgumentList @('-m','uvicorn','app.main:app','--app-dir','backend','--host','127.0.0.1','--port','8000') -WindowStyle Hidden -RedirectStandardOutput '.data\server.out.log' -RedirectStandardError '.data\server.err.log'"
if errorlevel 1 goto server_error
for /l %%I in (1,1,12) do (
    call :check_server
    if not errorlevel 1 goto server_ready
    powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 1"
)
goto server_error

:server_ready
if /i not "%~1"=="server" goto open
popd
exit /b 0

:open
set "PYTHONPATH=%CD%\backend"
.venv\Scripts\python.exe -c "import os; from app.ego_accounts import open_ego_account; open_ego_account('', 8000, os.environ['WORKBENCH_PAGE'], background=True)"
if errorlevel 1 goto failure

:done
set "WORKBENCH_RESULT=%ERRORLEVEL%"
popd
exit /b %WORKBENCH_RESULT%

:check_server
curl.exe --silent --fail --noproxy "*" --max-time 2 "%WORKBENCH_URL%/api/platforms" >nul
exit /b %ERRORLEVEL%

:missing_server
echo The local workbench has not been built. See README.md for setup.
goto failure

:server_error
echo The local workbench could not start. See .data\server.err.log.

:failure
popd
if /i not "%~1"=="server" pause
exit /b 1
