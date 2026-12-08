/**
 * Configuración central de Práctica 5.3: IA para IoT (Control por Voz).
 * Cero secretos, cero tokens y cero contraseñas.
 * Catálogo base verificado en vivo contra GET https://grua-abraham.duckdns.org/api/public/modelos (MOD-GRUA-12F).
 */

export const STORAGE_KEYS = Object.freeze({
  VOICE_API_URL: 'p53_voice_api_url',
  PROVIDER: 'p53_ai_provider',
  SESSION_JWT: 'p53_jwt_access_token',
  SESSION_USER: 'p53_jwt_user',
  AUTO_EXECUTE: 'p53_auto_execute',
  CONTINUOUS_MODE: 'p53_continuous_mode',
});

export const PROVIDERS = Object.freeze({
  GEMINI: 'gemini',
  GROQ: 'groq',
});

export const MODES = Object.freeze({
  LOCAL: 'LOCAL',
  REAL: 'REAL',
});

export const APP_LIMITS = Object.freeze({
  MAX_RECORDING_SECONDS: 8,
  MAX_AUDIO_BYTES: 2 * 1024 * 1024, // 2 MB
  MIN_PULSE_MS: 500,
  MAX_PULSE_MS: 1000,
  AI_TIMEOUT_MS: 22000,
  API_TIMEOUT_MS: 10000,
  WS_MAX_RECONNECT_ATTEMPTS: 5,
  WS_BASE_RECONNECT_MS: 1000,
  WS_MAX_RECONNECT_MS: 16000,
  WS_HEARTBEAT_MS: 25000,
  WS_JWT_SKEW_SECONDS: 5,
  STOP_PHYSICAL_CODE: 12,
});

export const ENDPOINTS = Object.freeze({
  MAIN_API_BASE_URL: 'https://grua-abraham.duckdns.org',
  VOICE_API_PROD_URL: 'https://grua-abraham.duckdns.org/voice',
  VOICE_API_LOCAL_URL: 'http://127.0.0.1:8001/voice',
  DEFAULT_VEHICLE_ID: 1,
  DEFAULT_VEHICLE_NAME: 'Grúa RC IoT',
  DEFAULT_MODEL_CODE: 'MOD-GRUA-12F',
  CREDITS: 'Desarrollado por Abraham Falcon Recinas · Práctica 5.3 IA para IoT · 2026',
});

/**
 * Catálogo real verificado desde /api/public/modelos (id_modelo=1, MOD-GRUA-12F).
 * Se sustituye dinámicamente por GET /api/vehiculos/{id}/comandos al iniciar sesión.
 */
export const REAL_MOD_GRUA_12F_CATALOG = Object.freeze([
  Object.freeze({ id_comando: 1, codigo_fisico: 1, nombre: 'Avanzar', descripcion: 'Desplazamiento hacia adelante', permite_temporizado: true, ejemplo: '"Avanza" / "Adelante"' }),
  Object.freeze({ id_comando: 2, codigo_fisico: 2, nombre: 'Retroceder', descripcion: 'Desplazamiento hacia atrás', permite_temporizado: true, ejemplo: '"Retrocede" / "Reversa"' }),
  Object.freeze({ id_comando: 3, codigo_fisico: 3, nombre: 'Girar derecha', descripcion: 'Rotación de plataforma a la derecha', permite_temporizado: true, ejemplo: '"Gira a la derecha"' }),
  Object.freeze({ id_comando: 4, codigo_fisico: 4, nombre: 'Girar izquierda', descripcion: 'Rotación de plataforma a la izquierda', permite_temporizado: true, ejemplo: '"Gira a la izquierda"' }),
  Object.freeze({ id_comando: 5, codigo_fisico: 5, nombre: 'Alzar pala', descripcion: 'Elevación del brazo / pala mecánica', permite_temporizado: true, ejemplo: '"Sube la pala" / "Alza el brazo"' }),
  Object.freeze({ id_comando: 6, codigo_fisico: 6, nombre: 'Bajar pala', descripcion: 'Descenso del brazo / pala mecánica', permite_temporizado: true, ejemplo: '"Baja la pala" / "Baja el brazo"' }),
  Object.freeze({ id_comando: 7, codigo_fisico: 7, nombre: 'Diagonal derecha', descripcion: 'Avance en diagonal hacia la derecha', permite_temporizado: true, ejemplo: '"Diagonal derecha"' }),
  Object.freeze({ id_comando: 8, codigo_fisico: 8, nombre: 'Diagonal izquierda', descripcion: 'Avance en diagonal hacia la izquierda', permite_temporizado: true, ejemplo: '"Diagonal izquierda"' }),
  Object.freeze({ id_comando: 9, codigo_fisico: 9, nombre: 'Luces', descripcion: 'Activación/desactivación de luces LED', permite_temporizado: false, ejemplo: '"Enciende las luces"' }),
  Object.freeze({ id_comando: 10, codigo_fisico: 10, nombre: 'Sonido', descripcion: 'Activación de claxon / sonido', permite_temporizado: false, ejemplo: '"Toca el claxon" / "Sonido"' }),
  Object.freeze({ id_comando: 11, codigo_fisico: 11, nombre: 'Demo fábrica', descripcion: 'Disparo de rutina de demostración fábrica', permite_temporizado: false, ejemplo: '"Demo de fábrica"' }),
  Object.freeze({ id_comando: 12, codigo_fisico: 12, nombre: 'Detener', descripcion: 'Paro general de emergencia (prioridad abs)', permite_temporizado: false, ejemplo: '"Detente" / "Alto" (o botón directo)' }),
  Object.freeze({ id_comando: 13, codigo_fisico: 13, nombre: 'Encender', descripcion: 'Encendido principal de electrónica', permite_temporizado: false, ejemplo: '"Enciende la grúa"' }),
  Object.freeze({ id_comando: 14, codigo_fisico: 14, nombre: 'Apagar', descripcion: 'Apagado principal de electrónica', permite_temporizado: false, ejemplo: '"Apaga la grúa"' }),
]);

/**
 * Normaliza la URL base del servicio auxiliar IA para admitir tanto:
 * - http://127.0.0.1:8001  -> http://127.0.0.1:8001/voice
 * - http://127.0.0.1:8001/voice -> http://127.0.0.1:8001/voice
 * - https://grua-abraham.duckdns.org/voice -> https://grua-abraham.duckdns.org/voice
 */
export function normalizeVoiceBaseUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    return getDefaultVoiceApiUrl();
  }
  if (cleaned.endsWith('/voice')) {
    return cleaned;
  }
  return `${cleaned}/voice`;
}

export function getDefaultVoiceApiUrl() {
  if (typeof window !== 'undefined' && window.location) {
    const host = window.location.hostname;
    if (host === '127.0.0.1' || host === 'localhost') {
      return ENDPOINTS.VOICE_API_LOCAL_URL;
    }
  }
  return ENDPOINTS.VOICE_API_PROD_URL;
}

export function loadRuntimeConfig() {
  let savedVoiceUrl = '';
  let savedProvider = PROVIDERS.GEMINI;
  let autoExecute = true;
  let continuousMode = true;

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      savedVoiceUrl = window.localStorage.getItem(STORAGE_KEYS.VOICE_API_URL) || '';
      const rawProv = window.localStorage.getItem(STORAGE_KEYS.PROVIDER);
      if (rawProv === PROVIDERS.GEMINI || rawProv === PROVIDERS.GROQ) {
        savedProvider = rawProv;
      }
      const rawAuto = window.localStorage.getItem(STORAGE_KEYS.AUTO_EXECUTE);
      if (rawAuto === 'false') {
        autoExecute = false;
      }
      const rawCont = window.localStorage.getItem(STORAGE_KEYS.CONTINUOUS_MODE);
      if (rawCont === 'false') {
        continuousMode = false;
      }
    } catch {
      // Ignorar si el almacenamiento local está restringido
    }
  }

  return {
    mainApiBaseUrl: ENDPOINTS.MAIN_API_BASE_URL,
    voiceApiBaseUrl: normalizeVoiceBaseUrl(savedVoiceUrl || getDefaultVoiceApiUrl()),
    provider: savedProvider,
    mode: MODES.LOCAL,
    vehicleId: ENDPOINTS.DEFAULT_VEHICLE_ID,
    autoExecute,
    continuousMode,
  };
}

export function saveAutoExecute(enabled) {
  const flag = Boolean(enabled);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEYS.AUTO_EXECUTE, String(flag));
    } catch {
      // Sin persistencia
    }
  }
  return flag;
}

export function saveContinuousMode(enabled) {
  const flag = Boolean(enabled);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEYS.CONTINUOUS_MODE, String(flag));
    } catch {
      // Sin persistencia
    }
  }
  return flag;
}

export function saveVoiceApiUrl(rawUrl) {
  const normalized = normalizeVoiceBaseUrl(rawUrl);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEYS.VOICE_API_URL, normalized);
    } catch {
      // Sin persistencia
    }
  }
  return normalized;
}

export function savePreferredProvider(provider) {
  const valid = provider === PROVIDERS.GROQ ? PROVIDERS.GROQ : PROVIDERS.GEMINI;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEYS.PROVIDER, valid);
    } catch {
      // Sin persistencia
    }
  }
  return valid;
}
