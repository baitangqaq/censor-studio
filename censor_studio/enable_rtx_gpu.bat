@echo off
title Enable RTX GPU Acceleration (CUDA 12.8)
cd /d "%~dp0"
set "PIP_EXE=%~dp0.venv-build\Scripts\pip.exe"
echo Installing PyTorch 2.11.0+cu128 into .venv-build (isolated, safe)...
"%PIP_EXE%" install --ignore-installed --no-deps torch==2.11.0+cu128 torchvision==0.26.0+cu128 --index-url https://download.pytorch.org/whl/cu128
echo.
echo Checking GPU status...
"%~dp0.venv-build\Scripts\python.exe" -c "import torch; print('Torch:', torch.__version__, 'CUDA:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU')"
pause
