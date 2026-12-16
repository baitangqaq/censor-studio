@echo off
title Censor Studio Web
cd /d "%~dp0"
set "PY_EXE=%~dp0.venv-build\Scripts\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"
echo Starting Censor Studio Web...
"%PY_EXE%" "%~dp0web_server.py" %*
pause
