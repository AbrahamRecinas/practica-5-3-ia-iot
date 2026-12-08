@echo off
setlocal
chcp 65001 >nul

cd /d "%~dp0"

echo ============================================================
echo   Practica 5.3 - Servicio Auxiliar Voz IA (Backend :8001)
echo ============================================================
echo.

where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] No se encontro Python en el PATH del sistema.
    echo         Instala Python 3.10+ y marca la opcion "Add Python to PATH".
    exit /b 1
)

if not exist "backend\.venv\Scripts\python.exe" (
    echo [1/4] Creando entorno virtual independiente en backend\.venv...
    python -m venv "backend\.venv"
    if errorlevel 1 (
        echo [ERROR] No se pudo crear el entorno virtual en backend\.venv.
        exit /b 1
    )
    echo [2/4] Instalando dependencias desde backend\requirements.txt...
    "backend\.venv\Scripts\python.exe" -m pip install --upgrade pip
    "backend\.venv\Scripts\python.exe" -m pip install -r "backend\requirements.txt"
    if errorlevel 1 (
        echo [ERROR] Fallo la instalacion de dependencias de backend\requirements.txt.
        exit /b 1
    )
) else (
    echo [1/4] Entorno virtual backend\.venv detectado.
)

if not exist "backend\.env" (
    echo [3/4] Creando backend\.env desde backend\.env.example...
    copy /Y "backend\.env.example" "backend\.env" >nul
    echo.
    echo [AVISO] Se creo backend\.env sin claves API.
    echo         Edita backend\.env y agrega GEMINI_API_KEY y/o GROQ_API_KEY antes de usar /voice/interpret.
    echo.
) else (
    echo [3/4] Archivo backend\.env detectado.
)

echo [4/4] Iniciando FastAPI en 127.0.0.1:8001 (detras de Caddy HTTPS)...
echo   - Voz Health:  http://127.0.0.1:8001/voice/health
echo   - Voz Swagger: http://127.0.0.1:8001/voice/docs
echo.

cd /d "%~dp0backend"
".venv\Scripts\python.exe" -m uvicorn main:app --host 127.0.0.1 --port 8001
