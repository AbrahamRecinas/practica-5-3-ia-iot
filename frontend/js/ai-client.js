/**
 * Cliente HTTP hacia el servicio auxiliar FastAPI de voz (/voice/health y /voice/interpret).
 * - Envía FormData SIN fijar manualmente Content-Type multipart.
 * - Incluye Authorization: Bearer <JWT> y timeout con AbortController.
 * - Mide latencia en ms y maneja explícitamente 401, 413, 422, 429, 503, 504 y JSON inválido.
 */

import { APP_LIMITS, normalizeVoiceBaseUrl } from './config.js';

export class VoiceAIClientError extends Error {
  constructor(message, { status = 0, code = 'AI_CLIENT_ERROR', latencyMs = 0 } = {}) {
    super(message);
    this.name = 'VoiceAIClientError';
    this.status = status;
    this.code = code;
    this.latencyMs = latencyMs;
  }
}

function extensionForMime(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/ogg') return 'ogg';
  if (base === 'audio/mp4' || base === 'audio/m4a') return 'm4a';
  if (base === 'audio/wav' || base === 'audio/x-wav') return 'wav';
  if (base === 'audio/mpeg' || base === 'audio/mp3') return 'mp3';
  return 'webm';
}

export class VoiceAIClient {
  constructor({ baseUrl, timeoutMs = APP_LIMITS.AI_TIMEOUT_MS } = {}) {
    this._baseUrl = normalizeVoiceBaseUrl(baseUrl);
    this._timeoutMs = timeoutMs;
    this._activeAbort = null;
  }

  get baseUrl() {
    return this._baseUrl;
  }

  setBaseUrl(url) {
    this._baseUrl = normalizeVoiceBaseUrl(url);
  }

  abort() {
    if (this._activeAbort) {
      this._activeAbort.abort();
      this._activeAbort = null;
    }
  }

  async checkHealth() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const started = performance.now();

    try {
      const response = await fetch(`${this._baseUrl}/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      const latencyMs = Math.round(performance.now() - started);
      if (!response.ok) {
        return {
          online: false,
          status: response.status,
          latencyMs,
          error: `HTTP ${response.status}`,
        };
      }
      const data = await response.json();
      return {
        online: data?.status === 'ok',
        status: response.status,
        latencyMs,
        data,
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      return {
        online: false,
        status: 0,
        latencyMs,
        error: error?.name === 'AbortError' ? 'Tiempo de espera agotado' : 'Servicio auxiliar inaccesible',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async interpretAudio({ audioBlob, mimeType, provider, vehicleId, durationSeconds, jwt }) {
    if (!jwt) {
      throw new VoiceAIClientError(
        'Inicia sesión en la API AWS (panel Conexión) para obtener un JWT válido antes de consultar la IA.',
        { status: 401, code: 'AUTH_REQUIRED' },
      );
    }

    if (!audioBlob || audioBlob.size === 0) {
      throw new VoiceAIClientError('El audio grabado está vacío.', { status: 422, code: 'EMPTY_AUDIO' });
    }

    if (audioBlob.size > APP_LIMITS.MAX_AUDIO_BYTES) {
      throw new VoiceAIClientError('El audio supera el límite máximo permitido de 2 MB.', {
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }

    const ext = extensionForMime(mimeType || audioBlob.type);
    const formData = new FormData();
    formData.append('audio', audioBlob, `comando.${ext}`);
    formData.append('provider', provider);
    formData.append('vehicle_id', String(vehicleId));
    if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
      formData.append('duration_seconds', String(durationSeconds));
    }

    return this._postInterpret(formData, jwt);
  }

  /**
   * Respaldo controlado cuando no existe micrófono o el permiso fue denegado.
   */
  async interpretFallbackText({ text, provider, vehicleId, jwt }) {
    if (!jwt) {
      throw new VoiceAIClientError(
        'Inicia sesión en la API AWS (panel Conexión) para obtener un JWT válido antes de usar el modo texto de prueba.',
        { status: 401, code: 'AUTH_REQUIRED' },
      );
    }

    const cleaned = String(text || '').trim();
    if (!cleaned) {
      throw new VoiceAIClientError('Escribe una frase de prueba antes de enviar.', {
        status: 422,
        code: 'EMPTY_TEXT',
      });
    }

    const formData = new FormData();
    formData.append('fallback_text', cleaned);
    formData.append('provider', provider);
    formData.append('vehicle_id', String(vehicleId));

    return this._postInterpret(formData, jwt);
  }

  async _postInterpret(formData, jwt) {
    this.abort();
    const controller = new AbortController();
    this._activeAbort = controller;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this._timeoutMs);

    const started = performance.now();

    try {
      // Importante: NO fijar Content-Type manualmente para que Fetch genere el boundary multipart correcto
      const response = await fetch(`${this._baseUrl}/interpret`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/json',
        },
        body: formData,
        signal: controller.signal,
      });

      const latencyMs = Math.round(performance.now() - started);
      const rawText = await response.text();
      let parsed = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const detail = typeof parsed?.detail === 'string' ? parsed.detail : '';
        throw this._buildHttpError(response.status, detail, latencyMs);
      }

      if (!parsed || typeof parsed !== 'object') {
        throw new VoiceAIClientError('El servicio auxiliar devolvió una respuesta JSON inválida.', {
          status: response.status,
          code: 'INVALID_JSON',
          latencyMs,
        });
      }

      return {
        proposal: parsed,
        clientLatencyMs: latencyMs,
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      if (error instanceof VoiceAIClientError) {
        throw error;
      }
      if (error?.name === 'AbortError') {
        if (timedOut) {
          throw new VoiceAIClientError('Tiempo de espera agotado consultando el servicio de IA (504).', {
            status: 504,
            code: 'TIMEOUT',
            latencyMs,
          });
        }
        throw new VoiceAIClientError('Solicitud de interpretación cancelada.', {
          status: 0,
          code: 'ABORTED',
          latencyMs,
        });
      }
      throw new VoiceAIClientError(
        'Error de red al contactar el servicio auxiliar IA. Verifica URL, Caddy HTTPS o CORS.',
        { status: 0, code: 'NETWORK_ERROR', latencyMs },
      );
    } finally {
      clearTimeout(timer);
      if (this._activeAbort === controller) {
        this._activeAbort = null;
      }
    }
  }

  _buildHttpError(status, detail, latencyMs) {
    if (status === 401) {
      return new VoiceAIClientError(
        detail || 'Sesión inválida o expirada (HTTP 401). Inicia sesión nuevamente en la API AWS.',
        { status, code: 'HTTP_401', latencyMs },
      );
    }
    if (status === 413) {
      return new VoiceAIClientError(
        detail || 'El archivo de audio supera el tamaño máximo de 2 MB (HTTP 413).',
        { status, code: 'HTTP_413', latencyMs },
      );
    }
    if (status === 422) {
      return new VoiceAIClientError(
        detail || 'Solicitud rechazada por validación de parámetros o formato de audio (HTTP 422).',
        { status, code: 'HTTP_422', latencyMs },
      );
    }
    if (status === 429) {
      return new VoiceAIClientError(
        detail || 'Cuota gratuita o límite por minuto agotado (HTTP 429). Espera unos segundos o cambia de proveedor.',
        { status, code: 'HTTP_429', latencyMs },
      );
    }
    if (status === 504) {
      return new VoiceAIClientError(
        detail || 'Tiempo de espera agotado en el proveedor de IA (HTTP 504).',
        { status, code: 'HTTP_504', latencyMs },
      );
    }
    if (status === 503) {
      return new VoiceAIClientError(
        detail || 'El proveedor seleccionado no está configurado en el servidor auxiliar (HTTP 503).',
        { status, code: 'HTTP_503', latencyMs },
      );
    }
    return new VoiceAIClientError(
      detail || `Error del servicio auxiliar IA (HTTP ${status}).`,
      { status, code: `HTTP_${status}`, latencyMs },
    );
  }
}
