@echo off
title TCG Card Scanner
cd /d "%~dp0"

where python >nul 2>nul
if not errorlevel 1 goto run_python
where py >nul 2>nul
if not errorlevel 1 goto run_py

echo Python is not installed.
echo Install it from https://www.python.org/downloads/ and tick "Add python.exe to PATH",
echo then double-click this file again.
pause
exit /b 1

:run_python
python server.py
goto done

:run_py
py server.py

:done
echo.
echo The scanner has stopped.
pause
