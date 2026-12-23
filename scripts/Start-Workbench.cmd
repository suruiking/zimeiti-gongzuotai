@echo off
setlocal
chcp 65001 >nul
"%~dp0runtime\node\node.exe" "%~dp0scripts\start-portable.mjs"
if errorlevel 1 pause
