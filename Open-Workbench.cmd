@echo off
setlocal
pushd "%~dp0" || exit /b 1

set "WORKBENCH_URL=http://127.0.0.1:8000"
set "WORKBENCH_PAGE=%WORKBENCH_URL%/"
if /i "%~1"=="accounts" set "WORKBENCH_PAGE=%WORKBENCH_URL%/#accounts"
if /i "%~1"=="--check" goto check_install
:ensure_server
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\Check-WorkbenchOwner.ps1"
if errorlevel 1 goto failure
call :check_server
if not errorlevel 1 goto server_ready
if not exist ".venv\Scripts\python.exe" goto missing_server
if not exist "frontend\dist\index.html" goto missing_server
set "WORKBENCH_LOG_DIR=%CD%\.data"
if defined PUBLISH_DATA_DIR set "WORKBENCH_LOG_DIR=%PUBLISH_DATA_DIR%"
if not exist "%WORKBENCH_LOG_DIR%\" mkdir "%WORKBENCH_LOG_DIR%"
if not exist "%WORKBENCH_LOG_DIR%\" goto server_error

powershell.exe -NoProfile -NonInteractive -Command "Start-Process -FilePath '.\.venv\Scripts\python.exe' -ArgumentList @('-m','uvicorn','app.main:app','--app-dir','backend','--host','127.0.0.1','--port','8000') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $env:WORKBENCH_LOG_DIR 'server.out.log') -RedirectStandardError (Join-Path $env:WORKBENCH_LOG_DIR 'server.err.log')"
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
if /i "%~1"=="browser" goto browser
if exist "%USERPROFILE%\.local\share\ego\active_version_dir\ego-browser.exe" goto ego
where.exe ego-browser.exe >nul 2>&1
if not errorlevel 1 goto ego
echo ego lite not found. Opening local editing in the default browser.
:browser
start "" "%WORKBENCH_PAGE%"
if errorlevel 1 goto failure
goto done

:ego
set "PYTHONPATH=%CD%\backend"
.venv\Scripts\python.exe -c "import os; from app.ego_accounts import open_ego_account; open_ego_account('', 8000, os.environ['WORKBENCH_PAGE'], background=True)"
if errorlevel 1 goto failure

:done
set "WORKBENCH_RESULT=%ERRORLEVEL%"
popd
exit /b %WORKBENCH_RESULT%

:check_install
if not exist ".venv\Scripts\python.exe" goto missing_server
if not exist "frontend\dist\index.html" goto missing_server
.venv\Scripts\python.exe -I -B -X utf8 -c "import fastapi, uvicorn, sqlalchemy, multipart, yaml, jsonschema; print('Workbench web files and server dependencies ready')"
goto done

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
if /i not "%~1"=="server" if /i not "%~1"=="--check" pause
exit /b 1
