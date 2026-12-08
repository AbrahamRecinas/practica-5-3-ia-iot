/**
 * Cliente REST contra las 21 APIs reales en AWS (https://grua-abraham.duckdns.org).
 * - Login con extracción automática de JWT en memoria + sessionStorage (cero secretos en código).
 * - Diagnóstico /api/health con etiqueta exacta "Sin verificar" si falta o falla RDS.
 * - Consulta de vehículos y catálogo real (/api/public/modelos, /api/vehiculos/{id}/comandos).
 * - Envío de movimientos exclusivamente por POST /api/vehiculos/{id}/movimiento (nunca GET).
 */

import { APP_LIMITS, ENDPOINTS, REAL_MOD_GRUA_12F_CATALOG, STORAGE_KEYS } from './config.js';
import { validateJwtForWs } from './ws-client.js';

export class ApiClientError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', latencyMs = 0 } = {}) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.latencyMs = latencyMs;
  }
}

export function normalizeCatalogList(rawPayload) {
  const list = Array.isArray(rawPayload)
    ? rawPayload
    : rawPayload?.comandos || rawPayload?.items || rawPayload?.data || rawPayload?.capacidades || [];

  const ejemploByCode = new Map(REAL_MOD_GRUA_12F_CATALOG.map((item) => [item.codigo_fisico, item.ejemplo]));
  const normalized = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.activo === false || item.activo === 0) continue;

    const codigoFisico = Number(item.codigo_fisico ?? item.codigo ?? item.id_comando);
    if (!Number.isInteger(codigoFisico) || codigoFisico < 1 || seen.has(codigoFisico)) {
      continue;
    }
    seen.add(codigoFisico);

    const idComandoRaw = Number(item.id_comando);
    const idComando = Number.isInteger(idComandoRaw) && idComandoRaw >= 1 ? idComandoRaw : codigoFisico;

    normalized.push({
      id_comando: idComando,
      codigo_fisico: codigoFisico,
      nombre: String(item.nombre || item.nombre_base || `Comando ${codigoFisico}`).trim(),
      descripcion: String(item.descripcion || '').trim(),
      permite_temporizado: Boolean(item.permite_temporizado ?? (codigoFisico >= 1 && codigoFisico <= 8)),
      ejemplo: ejemploByCode.get(codigoFisico) || `"${String(item.nombre || item.nombre_base || '')}"`,
    });
  }

  normalized.sort((a, b) => a.codigo_fisico - b.codigo_fisico);
  return normalized;
}

export class MainApiClient {
  constructor({ baseUrl = ENDPOINTS.MAIN_API_BASE_URL, timeoutMs = APP_LIMITS.API_TIMEOUT_MS } = {}) {
    this._baseUrl = String(baseUrl).replace(/\/+$/, '');
    this._timeoutMs = timeoutMs;
    this._token = null;
    this._user = null;
    this._restoreSession();
  }

  get baseUrl() {
    return this._baseUrl;
  }

  get token() {
    return this._token;
  }

  get user() {
    return this._user ? { ...this._user } : null;
  }

  get isAuthenticated() {
    return Boolean(this._token);
  }

  _restoreSession() {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    try {
      const savedToken = window.sessionStorage.getItem(STORAGE_KEYS.SESSION_JWT);
      const savedUser = window.sessionStorage.getItem(STORAGE_KEYS.SESSION_USER);
      if (savedToken) {
        const jwtCheck = validateJwtForWs(savedToken);
        if (!jwtCheck.valid) {
          this.clearSession();
          return;
        }
        this._token = jwtCheck.token;
      }
      if (savedUser) {
        this._user = JSON.parse(savedUser);
      }
    } catch {
      this._token = null;
      this._user = null;
    }
  }

  _persistSession(token, user) {
    this._token = token || null;
    this._user = user || null;
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    try {
      if (token) {
        window.sessionStorage.setItem(STORAGE_KEYS.SESSION_JWT, token);
      } else {
        window.sessionStorage.removeItem(STORAGE_KEYS.SESSION_JWT);
      }
      if (user) {
        window.sessionStorage.setItem(STORAGE_KEYS.SESSION_USER, JSON.stringify(user));
      } else {
        window.sessionStorage.removeItem(STORAGE_KEYS.SESSION_USER);
      }
    } catch {
      // Operar solo en memoria si sessionStorage falla
    }
  }

  clearSession() {
    this._persistSession(null, null);
  }

  async _request(path, { method = 'GET', body = null, auth = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);
    const headers = { Accept: 'application/json' };

    if (auth) {
      if (!this._token) {
        clearTimeout(timer);
        throw new ApiClientError('Sesión requerida. Inicia sesión primero.', {
          status: 401,
          code: 'AUTH_REQUIRED',
        });
      }
      headers.Authorization = `Bearer ${this._token}`;
    }

    const fetchOptions = {
      method,
      headers,
      signal: controller.signal,
    };

    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(body);
    }

    const started = performance.now();
    try {
      const response = await fetch(`${this._baseUrl}${path}`, fetchOptions);
      const latencyMs = Math.round(performance.now() - started);
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }

      if (!response.ok) {
        const detail = typeof data?.detail === 'string' ? data.detail : `Error HTTP ${response.status}`;
        if (response.status === 401 && auth) {
          this.clearSession();
        }
        throw new ApiClientError(detail, {
          status: response.status,
          code: `HTTP_${response.status}`,
          latencyMs,
        });
      }

      return { data, status: response.status, latencyMs };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      if (error instanceof ApiClientError) {
        throw error;
      }
      if (error?.name === 'AbortError') {
        throw new ApiClientError('Tiempo de espera agotado contactando la API AWS.', {
          status: 504,
          code: 'TIMEOUT',
          latencyMs,
        });
      }
      throw new ApiClientError('No se pudo conectar con la API AWS.', {
        status: 0,
        code: 'NETWORK_ERROR',
        latencyMs,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * GET /api/health
   * Si falta el diagnóstico RDS o falla, devuelve exactamente "Sin verificar".
   */
  async checkHealth() {
    try {
      const { data, latencyMs } = await this._request('/api/health', { method: 'GET' });
      const apiOnline = data?.status === 'ok' || data?.api === 'online';
      const rdsObj = data?.rds;
      let rdsOnline = false;
      let rdsLabel = 'Sin verificar';
      let rdsLatencyMs = null;

      if (rdsObj && typeof rdsObj === 'object' && typeof rdsObj.status === 'string') {
        const normalizedStatus = rdsObj.status.toLowerCase();
        if (normalizedStatus === 'online' || normalizedStatus === 'ok') {
          rdsOnline = true;
          rdsLatencyMs = Number.isFinite(Number(rdsObj.latency_ms)) ? Number(rdsObj.latency_ms) : null;
          rdsLabel = rdsLatencyMs !== null ? `En línea (${rdsLatencyMs} ms)` : 'En línea';
        } else {
          rdsOnline = false;
          rdsLabel = 'Sin verificar';
        }
      }

      return {
        apiOnline,
        apiLabel: apiOnline ? `En línea (${latencyMs} ms)` : 'Sin conexión',
        rdsOnline,
        rdsLabel,
        rdsLatencyMs,
        latencyMs,
        raw: data,
      };
    } catch {
      return {
        apiOnline: false,
        apiLabel: 'Sin conexión',
        rdsOnline: false,
        rdsLabel: 'Sin verificar',
        rdsLatencyMs: null,
        latencyMs: 0,
        raw: null,
      };
    }
  }

  /**
   * POST /api/auth/login -> extrae access_token (JWT) y perfil usuario automáticamente.
   */
  async login(correo, password) {
    const cleanEmail = String(correo || '').trim();
    const cleanPass = String(password || '');
    if (!cleanEmail || !cleanPass) {
      throw new ApiClientError('Ingresa correo y contraseña válidos.', { status: 422, code: 'INVALID_CREDENTIALS' });
    }

    const { data, latencyMs } = await this._request('/api/auth/login', {
      method: 'POST',
      body: { correo: cleanEmail, password: cleanPass },
    });

    if (!data?.access_token) {
      throw new ApiClientError('La API no devolvió un token JWT válido.', {
        status: 502,
        code: 'MISSING_TOKEN',
        latencyMs,
      });
    }

    this._persistSession(data.access_token, data.usuario || { correo: cleanEmail });
    return {
      token: data.access_token,
      user: this.user,
      expiresIn: data.expires_in,
      latencyMs,
    };
  }

  async verifySession() {
    if (!this._token) {
      return { valid: false, user: null };
    }
    try {
      const { data } = await this._request('/api/auth/me', { method: 'GET', auth: true });
      const user = data?.usuario || data;
      this._persistSession(this._token, user);
      return { valid: true, user: this.user };
    } catch {
      this.clearSession();
      return { valid: false, user: null };
    }
  }

  async logout() {
    const hadToken = Boolean(this._token);
    if (hadToken) {
      try {
        await this._request('/api/auth/logout', { method: 'POST', auth: true });
      } catch {
        // Limpiar localmente aunque el servidor ya haya invalidado el token
      }
    }
    this.clearSession();
  }

  async getPublicUnit1Catalog() {
    try {
      const { data } = await this._request('/api/public/modelos', { method: 'GET' });
      const models = Array.isArray(data) ? data : [];
      const gruaModel =
        models.find((m) => m?.codigo_modelo === ENDPOINTS.DEFAULT_MODEL_CODE || m?.id_modelo === 1) || models[0];
      if (gruaModel && Array.isArray(gruaModel.capacidades)) {
        const normalized = normalizeCatalogList(gruaModel.capacidades);
        if (normalized.length > 0) {
          return normalized;
        }
      }
    } catch {
      // Usar respaldo real verificado
    }
    return [...REAL_MOD_GRUA_12F_CATALOG];
  }

  async getVehicles() {
    const { data, latencyMs } = await this._request('/api/vehiculos/', { method: 'GET', auth: true });
    const list = Array.isArray(data) ? data : data?.vehiculos || data?.items || data?.data || [];
    return { vehicles: list, latencyMs };
  }

  async getVehicleCommands(vehicleId) {
    const { data, latencyMs } = await this._request(`/api/vehiculos/${encodeURIComponent(vehicleId)}/comandos`, {
      method: 'GET',
      auth: true,
    });
    const catalog = normalizeCatalogList(data);
    return {
      catalog: catalog.length > 0 ? catalog : [...REAL_MOD_GRUA_12F_CATALOG],
      latencyMs,
    };
  }

  /**
   * Envío de comando exclusivamente por POST /api/vehiculos/{id_vehiculo}/movimiento (nunca GET).
   * Cuerpo verificado en OpenAPI (MovimientoRequest): { id_comando, es_emergencia }.
   */
  async sendMovement(vehicleId, { idComando, codigoFisico, esEmergencia = false }) {
    const resolvedId = Number(idComando ?? codigoFisico);
    if (!Number.isInteger(resolvedId) || resolvedId < 1) {
      throw new ApiClientError('Identificador de comando inválido para envío REST.', {
        status: 422,
        code: 'INVALID_COMMAND_ID',
      });
    }

    const payload = {
      id_comando: resolvedId,
      es_emergencia: Boolean(esEmergencia || Number(codigoFisico) === APP_LIMITS.STOP_PHYSICAL_CODE),
    };

    const { data, status, latencyMs } = await this._request(
      `/api/vehiculos/${encodeURIComponent(vehicleId)}/movimiento`,
      {
        method: 'POST',
        body: payload,
        auth: true,
      },
    );

    return {
      accepted: true,
      status,
      latencyMs,
      payload,
      response: data,
    };
  }
}
