@echo off
setlocal
chcp 65001 >nul

cd /d "%~dp0"

echo ============================================================
echo   Practica 5.3 - IA para IoT (Inicio Local Windows)
echo ============================================================
echo.

where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] No se encontro Python en el PATH del sistema.
    echo         Instala Python 3.10+ y marca la opcion "Add Python to PATH".
    pause
    exit /b 1
)

if not exist "backend\.venv\Scripts\python.exe" (
    echo [1/4] Creando entorno virtual independiente en backend\.venv...
    python -m venv "backend\.venv"
    if errorlevel 1 (
        echo [ERROR] No se pudo crear el entorno virtual en backend\.venv.
        pause
        exit /b 1
    )
    echo [2/4] Instalando dependencias desde backend\requirements.txt...
    "backend\.venv\Scripts\python.exe" -m pip install --upgrade pip
    "backend\.venv\Scripts\python.exe" -m pip install -r "backend\requirements.txt"
    if errorlevel 1 (
        echo [ERROR] Fallo la instalacion de dependencias de backend\requirements.txt.
        pause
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
    echo         Agrega tu GEMINI_API_KEY y/o GROQ_API_KEY en backend\.env antes de interpretar voz.
    echo         Se abrira el Bloc de notas para editarlo si lo deseas.
    start "" notepad "backend\.env"
    echo.
    pause
) else (
    echo [3/4] Archivo backend\.env detectado.
)

echo [4/4] Iniciando servicio auxiliar FastAPI (127.0.0.1:8001) y frontend (127.0.0.1:5500)...

start /D "%~dp0backend" "Practica 5.3 - Backend Voz IA (8001)" cmd /k ".venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8001 --reload"
start /D "%~dp0" "Practica 5.3 - Frontend (5500)" cmd /k "backend\.venv\Scripts\python.exe -m http.server 5500 --bind 127.0.0.1"

timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:5500/frontend/"

echo.
echo Servicios iniciados en ventanas separadas:
echo   - Frontend UI:   http://127.0.0.1:5500/frontend/
echo   - Voz Health:    http://127.0.0.1:8001/voice/health
echo   - Voz Swagger:   http://127.0.0.1:8001/voice/docs
echo.
echo Para detenerlos, cierra las dos ventanas de consola abiertas o presiona Ctrl+C en cada una.
pause
