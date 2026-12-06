@echo off
cd /d "%~dp0"
if exist "%~dp0owner.bat" call "%~dp0owner.bat"
py -3 server.py
if errorlevel 1 pause
