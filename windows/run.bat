@echo off
setlocal
cd /d "%~dp0.."
if exist ".env" (
    set "SBMS_ENV_FILE=%CD%\.env"
) else (
    if not defined DB_FILE set "DB_FILE=%CD%\smarthome.db"
    if not defined UPLOAD_DIR set "UPLOAD_DIR=%CD%\uploads"
)
if not defined PORT set "PORT=8000"
cd web
if /I "%SBMS_RELOAD%"=="1" (
    call npm.cmd run dev
) else (
    if not exist ".next\BUILD_ID" (
        call npm.cmd run build
        if errorlevel 1 exit /b 1
    )
    call npm.cmd start
)
