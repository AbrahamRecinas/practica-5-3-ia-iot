# Práctica 5.3 · IA para IoT (Control por Voz con Gemini / Groq, REST y WSS en AWS)

Aplicación independiente, modular, mobile-first y segura para interpretar comandos de voz en español mediante IA multimodal (**Google Gemini** o **Groq Whisper + Llama**) y proponer comandos validados contra el catálogo real de la **Grúa RC IoT (`MOD-GRUA-12F`, Unidad `#1`)**.

La IA **nunca ejecuta movimientos físicos ni escribe directamente en Amazon RDS**: únicamente genera una **propuesta JSON doblemente validada** que requiere **confirmación explícita del operador** antes de emitir `POST /api/vehiculos/{id_vehiculo}/movimiento` hacia las 21 APIs existentes en AWS (`puerto 8000`).

---

## 1. Arquitectura General

```mermaid
flowchart LR
    U["Operador (Móvil / Desktop)<br/>GitHub Pages HTTPS"] -->|"1. Audio <= 8 s / 2 MB<br/>POST /voice/interpret<br/>Bearer JWT"| CADDY["Caddy HTTPS<br/>grua-abraham.duckdns.org"]
    CADDY -->|"/voice/*"| VAPI["Servicio Auxiliar FastAPI<br/>127.0.0.1:8001 (RAM, sin disco)"]
    VAPI -->|"Valida JWT<br/>GET /api/auth/me"| MAINAPI["21 APIs Existentes (NO modificadas)<br/>127.0.0.1:8000"]
    VAPI -->|"Audio -> JSON"| GEM["Google Gemini<br/>gemini-2.5-flash"]
    VAPI -->|"STT + JSON"| GROQ["Groq<br/>whisper-large-v3-turbo +<br/>llama-3.3-70b-versatile"]
    U -->|"2. Confirmación explícita<br/>POST /api/vehiculos/1/movimiento<br/>o 12 DETENER directo"| CADDY
    CADDY -->|"/api/* y /ws/vehiculo/*"| MAINAPI
    MAINAPI <-->|"SELECT / Historial"| RDS[("Amazon RDS MySQL 8.4")]
    MAINAPI -.->|"Eventos WSS operador"| U
```

### Principios de Diseño (SOLID) y Seguridad
- **SRP (Responsabilidad Única):** cada módulo en `frontend/js/` y `backend/` cumple un único rol (captura de audio, cliente IA, máquina de estados sin DOM, cliente REST, cliente WSS, renderizado seguro con `textContent`, orquestador).
- **OCP (Abierto/Cerrado):** `VoiceAIProvider(ABC)` y `ProviderRegistry` permiten añadir nuevos proveedores IA sin alterar el controlador FastAPI.
- **DIP (Inversión de Dependencias):** `VoiceCommandController` no depende del DOM ni de `fetch`; recibe `executeCommand`, temporizadores y catálogo por inyección.
- **Infraestructura intacta:** no modifica `CONTROL` (4.1), `5.1`, `5.2`, las 21 APIs (`:8000`) ni MySQL RDS.

---

## 2. Árbol de Archivos

```text
practica-5-3-ia-iot/
├── index.html                           # Redirección limpia a ./frontend/ (GitHub Pages root)
├── .nojekyll                            # Desactiva procesamiento Jekyll en GitHub Pages
├── .gitignore                           # Ignora .env, .venv/, __pycache__/, audios temporales
├── README.md                            # Documentación técnica, despliegue y guía multimodal
├── frontend/                            # Frontend estático puro (HTML5 + CSS3 + Bootstrap 5.3.3 + ES6+)
│   ├── index.html                       # Interfaz mobile-first accesible con Offcanvas
│   ├── favicon.svg                      # Favicon SVG propio
│   ├── css/
│   │   └── styles.css                   # Estilos alto contraste, touch-action y overscroll-behavior
│   └── js/
│       ├── config.js                    # URLs configurables (local/prod), límites 8 s / 2 MB, catálogo base
│       ├── audio-manager.js             # getUserMedia, MediaRecorder MIME verificado, onda AudioContext
│       ├── ai-client.js                 # FormData multipart (sin Content-Type manual), AbortController, 429/401/413/422/504
│       ├── command-controller.js        # Máquina de estados determinista SIN DOM + pulso 500–1000 ms + auto 12 DETENER
│       ├── api-client.js                # Login JWT (sessionStorage), /api/health, catálogo real y POST movimiento
│       ├── ws-client.js                 # WSS real /ws/vehiculo/{id}?token=***, reconexión exponencial sin reenvío
│       ├── ui.js                        # Renderizado 100% con textContent (cero innerHTML) y canvas de onda
│       └── app.js                       # Orquestador principal + adaptador reutilizable para CONTROL
├── backend/                             # Servicio auxiliar FastAPI independiente (puerto 8001)
│   ├── main.py                          # FastAPI, CORS (.env), rate limit, auth JWT via /api/auth/me, /voice/health y /voice/interpret
│   ├── providers.py                     # VoiceAIProvider(ABC), GeminiVoiceProvider y GroqVoiceProvider
│   ├── schemas.py                       # Pydantic v2 + doble validación contra catálogo real, negaciones y multi-órdenes
│   ├── requirements.txt                 # Dependencias exactas del entorno virtual independiente
│   └── .env.example                     # Plantilla sin secretos
└── tests/
    ├── backend/
    │   └── test_voice_service.py        # Pruebas pytest (JSON sintético, 401/413/422/429/504, mocks Gemini y Groq)
    └── frontend/
        └── command-controller.test.mjs  # Pruebas node --test (FSM, rechazos, DETENER directo, desarme WSS/429/visibilidad)
```

---

## 3. Catálogo Real Verificado (`MOD-GRUA-12F` · Unidad `#1`)

Inspeccionado directamente desde `GET https://grua-abraham.duckdns.org/api/public/modelos` y `https://grua-abraham.duckdns.org/openapi.json` (y recargado dinámicamente desde `GET /api/vehiculos/{id_vehiculo}/comandos` tras iniciar sesión).

| Código físico | Acción real (`MOD-GRUA-12F`) | Descripción real | Tipo | Frases sugeridas en español |
| :---: | :--- | :--- | :---: | :--- |
| **1** | **Avanzar** | Desplazamiento hacia adelante | Pulso `500–1000 ms` + auto `12` | *"Avanza"*, *"Adelante"*, *"Ve hacia adelante"* |
| **2** | **Retroceder** | Desplazamiento hacia atrás | Pulso `500–1000 ms` + auto `12` | *"Retrocede"*, *"Hacia atrás"*, *"Da reversa"* |
| **3** | **Girar derecha** | Rotación de plataforma a la derecha | Pulso `500–1000 ms` + auto `12` | *"Gira a la derecha"*, *"Derecha"* |
| **4** | **Girar izquierda** | Rotación de plataforma a la izquierda | Pulso `500–1000 ms` + auto `12` | *"Gira a la izquierda"*, *"Izquierda"* |
| **5** | **Alzar pala** | Elevación del brazo / pala mecánica | Pulso `500–1000 ms` + auto `12` | *"Sube la pala"*, *"Alza el brazo"*, *"Levanta la pala"* |
| **6** | **Bajar pala** | Descenso del brazo / pala mecánica | Pulso `500–1000 ms` + auto `12` | *"Baja la pala"*, *"Baja el brazo"* |
| **7** | **Diagonal derecha** | Avance en diagonal hacia la derecha | Pulso `500–1000 ms` + auto `12` | *"Diagonal derecha"*, *"Avanza en diagonal derecha"* |
| **8** | **Diagonal izquierda** | Avance en diagonal hacia la izquierda | Pulso `500–1000 ms` + auto `12` | *"Diagonal izquierda"*, *"Avanza en diagonal izquierda"* |
| **9** | **Luces** | Activación/desactivación de luces LED | Acción (`500 ms`) | *"Enciende las luces"*, *"Luces"*, *"Faros"* |
| **10** | **Sonido** | Activación de claxon / sonido | Acción (`500 ms`) | *"Toca el claxon"*, *"Sonido"*, *"Bocina"* |
| **11** | **Demo fábrica** | Disparo de rutina de demostración fábrica | Acción (`500 ms`) | *"Demo de fábrica"*, *"Rutina de fábrica"* |
| **12** | **Detener** | Paro general de emergencia (prioridad abs.) | **Paro directo sin IA** | *"Detente"*, *"Alto"*, *"Para"* (o botón `DETENER (12)` / `Espacio` / `Esc`) |
| **13** | **Encender** | Encendido principal de electrónica | Acción (`500 ms`) | *"Enciende la grúa"*, *"Encender"* |
| **14** | **Apagar** | Apagado principal de electrónica | Acción (`500 ms`) | *"Apaga la grúa"*, *"Apagar"* |

### Frases rechazadas obligatoriamente (`valido: false`, `codigo: null`, sin disparo)
- **Silencio o ruido:** `""`, respiraciones, ruido ambiental.
- **Negaciones:** *"No avances"*, *"No muevas la pala"*, *"Nunca retrocedas"*.
- **Ambigüedad:** *"Muévete un poco"*, *"Haz algo"*, *"Gira por ahí"*.
- **Órdenes múltiples:** *"Avanza y sube el brazo"*, *"Gira a la derecha y luego detente"*.
- **Fuera de catálogo o inyección:** *"Vuela"*, `"Avanza; DROP TABLE usuarios--"`, `"../../etc/passwd"`.

---

## 4. Cómo Obtener Claves Gratuitas (Sin Activar Facturación)

### Opción A: Google AI Studio (Gemini · `gemini-2.5-flash`)
1. Ingresa a [Google AI Studio](https://aistudio.google.com/) con tu cuenta de Google.
2. En el menú izquierdo abre **Get API key** → **Create API key**.
3. Selecciona crear la clave en un proyecto nuevo o existente del **nivel gratuito (Free tier)** — **NO vincules tarjeta ni actives Cloud Billing**.
4. Copia la clave generada y colócala en `backend/.env` dentro de `GEMINI_API_KEY=...`.
5. Si alcanzas el límite gratuito por minuto/día, el servicio responderá `HTTP 429` con un mensaje claro para esperar unos segundos o cambiar a Groq sin sugerir facturación.

### Opción B: Groq Console (Whisper + Llama)
1. Ingresa a [Groq Console](https://console.groq.com/) y crea una cuenta gratuita.
2. Ve a **API Keys** → **Create API Key** y asigna un nombre descriptivo (ej. `practica-5-3-iot`).
3. Copia la clave (`gsk_...`) y colócala en `backend/.env` dentro de `GROQ_API_KEY=...`.
4. Los modelos configurados por defecto (`whisper-large-v3-turbo` y `llama-3.3-70b-versatile`) operan dentro del nivel gratuito de Groq sin requerir tarjeta de crédito.

> **Importante:** Nunca subas `backend/.env` al repositorio ni pegues claves API en `frontend/js/`.

---

## 5. Instalación y Ejecución del Servicio Auxiliar (`backend/`)

### En Windows (Desarrollo y pruebas locales)

**Opción rápida (doble clic o consola):** ejecuta [`iniciar-local.bat`](./iniciar-local.bat) desde la raíz del proyecto. El script verifica Python, crea `backend\.venv` e instala dependencias si faltan, genera `backend\.env` desde `.env.example` (avisando si faltan claves), levanta el backend en `127.0.0.1:8001` y el frontend estático en `127.0.0.1:5500` en ventanas separadas y abre `http://127.0.0.1:5500/frontend/` en el navegador.

**Opción manual (PowerShell):**
```powershell
cd c:\Universidad\IoT\proyecto-grua-iot\practica-5-3-ia-iot\backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
# Edita .env y agrega GEMINI_API_KEY y/o GROQ_API_KEY
uvicorn main:app --host 127.0.0.1 --port 8001 --reload
```

### En Linux AWS EC2 (Producción detrás de Caddy)
```bash
cd ~/practica-5-3-ia-iot/backend
python3 -m venv .venv
source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
cp .env.example .env
nano .env   # Configura GEMINI_API_KEY, GROQ_API_KEY y verifica CORS_ORIGINS
uvicorn main:app --host 127.0.0.1 --port 8001
```

#### Servicio persistente `systemd` opcional en EC2 (`/etc/systemd/system/voice-ai-53.service`)
```ini
[Unit]
Description=Servicio Auxiliar FastAPI Voz IA - Practica 5.3 IoT
After=network.target

[Service]
User=ubuntu
WorkingDirectory=/home/ubuntu/practica-5-3-ia-iot/backend
EnvironmentFile=/home/ubuntu/practica-5-3-ia-iot/backend/.env
ExecStart=/home/ubuntu/practica-5-3-ia-iot/backend/.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8001
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now voice-ai-53
sudo systemctl status voice-ai-53
```

---

## 6. Configuración Exacta de Caddyfile en AWS EC2 (`/voice/*`)

Agrega el bloque `handle /voice/*` dentro del bloque `grua-abraham.duckdns.org` de tu `/etc/caddy/Caddyfile`, manteniendo intactas las 21 APIs existentes en `127.0.0.1:8000`:

```caddyfile
grua-abraham.duckdns.org {
    # Nuevo servicio auxiliar IA de voz (Práctica 5.3, puerto 8001)
    # Conserva el prefijo /voice porque FastAPI expone /voice/health y /voice/interpret
    handle /voice/* {
        reverse_proxy 127.0.0.1:8001
    }

    # 21 APIs existentes + WSS operador (puerto 8000, NO modificar)
    handle {
        reverse_proxy 127.0.0.1:8000
    }
}
```

Recarga Caddy sin interrumpir el servicio:
```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -s https://grua-abraham.duckdns.org/voice/health
```

---

## 7. Guías de Pruebas y Publicación

### A. Pruebas unitarias automatizadas
```powershell
# Backend (pytest)
.\backend\.venv\Scripts\python.exe -m pytest -v .\tests\backend\test_voice_service.py

# Frontend (sintaxis JS + pruebas de máquina de estados)
Get-ChildItem .\frontend\js\*.js | ForEach-Object { node --check $_.FullName }
node --test .\tests\frontend\command-controller.test.mjs
```

### B. Pruebas en Swagger (`/docs` y `/voice/docs`)
1. **API principal AWS:** abre `https://grua-abraham.duckdns.org/docs`.
   - Ejecuta `GET /api/health` para comprobar `api: online` y `rds.status: online`.
   - Ejecuta `POST /api/auth/login` con tu correo y contraseña reales para obtener `access_token` (JWT).
   - Prueba `GET /api/vehiculos/1/comandos` con el botón **Authorize** (`Bearer <JWT>`).
2. **Servicio auxiliar IA:** abre `http://127.0.0.1:8001/voice/docs` (local) o `https://grua-abraham.duckdns.org/voice/docs` (producción).
   - Prueba `GET /voice/health` (sin token) para verificar qué proveedores tienen clave cargada.
   - Prueba `POST /voice/interpret` enviando el encabezado `Authorization: Bearer <JWT>`, `provider=gemini` o `groq`, `vehicle_id=1` y un archivo `audio/webm` (`<= 2 MB`, `<= 8 s`) o `fallback_text`.

### C. Pruebas WSS en Postman
1. Crea una nueva solicitud **WebSocket** en Postman.
2. URL: `wss://grua-abraham.duckdns.org/ws/vehiculo/1?token=<TU_JWT_REAL>` (nunca `/ws/dispositivo/...`).
3. Presiona **Connect** y confirma la apertura (`101 Switching Protocols`).
4. Desde la UI web (en modo **REAL**), graba o interpreta un comando válido, presiona **Confirmar y ejecutar** y verifica que en Postman aparezca el evento del comando seguido por el `12 · DETENER` automático tras `500–1000 ms`.
5. **Nota:** Con el hardware físico ESP8266 desconectado, la aparición del evento WSS confirma trazabilidad completa en nube y no implica movimiento físico.

### D. Publicación en GitHub Pages
1. Sube el contenido de `practica-5-3-ia-iot` a tu repositorio en GitHub (rama `main`).
2. Ve a **Settings → Pages → Build and deployment**.
3. Selecciona **Source: Deploy from a branch**, **Branch: `main`**, carpeta **`/ (root)`** y guarda.
4. Gracias a `index.html` en la raíz (redirección a `./frontend/`) y `.nojekyll`, la aplicación quedará disponible en `https://abrahamrecinas.github.io/<nombre-del-repo>/`.
5. Verifica que `backend/.env` contenga `CORS_ORIGINS=https://abrahamrecinas.github.io` (sin barra final ni subruta).

---

## 8. Compatibilidad Android / iOS y Restricciones de Navegador

| Plataforma / Navegador | `getUserMedia` + `MediaRecorder` | MIME preferido | Requisitos clave |
| :--- | :---: | :--- | :--- |
| **Android Chrome / Edge** | Sí | `audio/webm;codecs=opus` | Requiere **HTTPS** (GitHub Pages) o `localhost`; clic explícito del usuario |
| **Android Firefox** | Sí | `audio/ogg;codecs=opus` | Requiere **HTTPS**; `AudioContext` iniciado tras gesto de usuario |
| **iOS Safari 15+ / Chrome iOS** | Sí | `audio/mp4` | Requiere **HTTPS** y gesto directo; `normalize_audio_mime` mapea `audio/mp4` a `.m4a` |
| **Desktop sin micrófono / permiso denegado** | Respaldo automático | N/A | Activa **Modo texto de prueba — sin micrófono** usando el mismo validador IA |

Protecciones móviles aplicadas:
- `touch-action: manipulation` y `overscroll-behavior: none`.
- Cabecera compacta + **Offcanvas** para evitar scroll infinito en teléfonos.
- Cancelación automática de grabación/propuesta y desarme ante `visibilitychange` (`hidden`) o `pagehide`.

---

## 9. Checklist de Seguridad

- [x] Cero API keys, tokens o contraseñas en `frontend/` ni en `.env.example`.
- [x] `POST /voice/interpret` exige `Authorization: Bearer <JWT>` validado contra `GET /api/auth/me` (sin tocar RDS).
- [x] CORS estricto por lista de orígenes (`https://abrahamrecinas.github.io`), sin comodín `*`.
- [x] Audio validado en RAM (`<= 2 MB`, `<= 8 s`, MIME de audio verificado) y descartado al terminar la petición (cero archivos en disco).
- [x] Doble validación independiente (`backend/schemas.py` + `frontend/js/command-controller.js`) contra el catálogo real y rango `500–1000 ms`.
- [x] Confirmación explícita obligatoria por cada propuesta; un solo movimiento activo a la vez.
- [x] `12 · DETENER` directo sin IA, accesible con `Espacio` / `Esc`, y `12 · DETENER` automático al terminar cada pulso.
- [x] Sin reenvío automático de comandos al reconectar WSS; token enmascarado (`?token=***`) en consola.
- [x] Renderizado del DOM exclusivamente con `textContent` (cero `innerHTML`).
- [x] Indicador RDS muestra exactamente `Sin verificar` si falta o falla `/api/health`.

---

## 10. Guía de Integración Multimodal Futura en `CONTROL` (4.1 + 5.1 + 5.2 + 5.3)

`frontend/js/app.js` exporta el adaptador desacoplado **`createControlVoiceAdapter`** pensado para conectarse en `CONTROL` (Práctica 4.1) junto con **Joystick (4.1)**, **Visión Artificial (5.1)** y **Sensores Móviles (5.2)**:

1. **Selector exclusivo de fuente de control (`ControlArbitrator`):**
   Solo **una** fuente puede poseer el control activo en un instante: `JOYSTICK_4_1`, `VISION_5_1`, `SENSORES_5_2` o `VOICE_IA_5_3`.
2. **Transición segura con `12 · DETENER` obligatorio:**
   Antes de transferir el mando a otra fuente (o al desactivar `VOICE_IA_5_3`), `CONTROL` invoca `await voiceAdapter.deactivateAndStop()`, lo que:
   - Cancela cualquier grabación de micrófono y petición HTTP IA en curso (`AbortController`).
   - Descarta propuestas pendientes sin ejecutarlas.
   - Emite inmediatamente **`12 · DETENER`** directo sin pasar por IA.
3. **Ejemplo de integración en `CONTROL`:**
```js
import { createControlVoiceAdapter } from './practica-5-3-ia-iot/frontend/js/app.js';

let activeSource = null;

async function switchControlSource(nextAdapter) {
  if (activeSource && activeSource !== nextAdapter) {
    // Regla obligatoria: 12 · DETENER al cambiar entre Joystick, Visión, Sensores y Voz IA
    await activeSource.deactivateAndStop();
  }
  activeSource = nextAdapter;
  await activeSource.activate();
}
```
4. **Prioridad absoluta de emergencia:** el botón físico/teclado `12 · DETENER` y la pérdida de WSS o de visibilidad (`visibilitychange`) detienen cualquier fuente activa sin importar cuál esté seleccionada.

---

> **Desarrollado por Abraham Falcon Recinas · Práctica 5.3 IA para IoT · 2026**
