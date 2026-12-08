/**
 * Cliente WebSocket Operador real (WSS) hacia:
 * wss://grua-abraham.duckdns.org/ws/vehiculo/{vehicleId}?token=<JWT>
 *
 * - Nunca utiliza /ws/dispositivo/...
 * - Usa estrictamente un solo argumento en new WebSocket(url) (sin subprotocolos).
 * - Valida formato y expiración (`exp`) del JWT antes de conectar o reintentar.
 * - Enmascara ?token=*** en todos los logs y textos visibles.
 * - Reporta event.code y event.reason en cierre y detiene reintentos ante 1008/4001/4003/4401/4403/4404.
 * - Heartbeat {"evento":"PING"} cada 25 s y reconexión exponencial limitada SIN reenvío automático de comandos.
 */

import { APP_LIMITS, ENDPOINTS } from './config.js';

const WS_READY_CONNECTING = 0;
const WS_READY_OPEN = 1;

export const NON_RETRYABLE_CLOSE_CODES = new Set([1008, 4001, 4003, 4401, 4403, 4404]);

export function sanitizeJwtToken(rawToken) {
  return String(rawToken || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();
}

export function parseJwtPayload(rawToken) {
  const token = sanitizeJwtToken(rawToken);
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    return null;
  }

  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');

    let jsonStr = '';
    if (typeof atob === 'function') {
      const binary = atob(padded);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      jsonStr = typeof TextDecoder !== 'undefined' ? new TextDecoder().decode(bytes) : binary;
    } else if (typeof Buffer !== 'undefined') {
      jsonStr = Buffer.from(padded, 'base64').toString('utf8');
    } else {
      return null;
    }

    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function validateJwtForWs(
  rawToken,
  nowMs = Date.now(),
  skewSeconds = APP_LIMITS.WS_JWT_SKEW_SECONDS,
) {
  const cleanToken = sanitizeJwtToken(rawToken);
  if (!cleanToken || /\s/.test(cleanToken)) {
    return {
      valid: false,
      expired: false,
      token: null,
      expMs: null,
      reason: 'Token JWT vacío o con formato inválido. Inicia sesión nuevamente.',
    };
  }

  const payload = parseJwtPayload(cleanToken);
  if (!payload) {
    return {
      valid: false,
      expired: false,
      token: null,
      expMs: null,
      reason: 'Token JWT malformado; no se pudo leer su payload. Inicia sesión nuevamente.',
    };
  }

  const expMs = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  if (expMs !== null && expMs <= nowMs + skewSeconds * 1000) {
    return {
      valid: false,
      expired: true,
      token: null,
      expMs,
      reason: 'Tu sesión JWT ya expiró. Inicia sesión nuevamente para conectar el canal WSS.',
    };
  }

  return {
    valid: true,
    expired: false,
    token: cleanToken,
    expMs,
    reason: null,
  };
}

export function describeWsCloseCode(code, reason = '', { duringHandshake = false } = {}) {
  const cleanReason = reason ? ` (${reason})` : '';
  const numCode = Number(code);
  switch (numCode) {
    case 1000:
      return `Cierre normal${cleanReason}`;
    case 1006:
      return duringHandshake
        ? `Cierre anormal 1006 durante handshake: verifica red, TLS/proxy o vigencia del JWT${cleanReason}`
        : `Cierre anormal 1006: conexión interrumpida por red o proxy${cleanReason}`;
    case 1008:
      return `Rechazo de política 1008${cleanReason}`;
    case 4001:
    case 4401:
      return `Token JWT requerido, inválido o expirado (${numCode})${cleanReason}`;
    case 4003:
    case 4403:
      return `Permisos insuficientes o acceso revocado (${numCode})${cleanReason}`;
    case 4404:
      return `Vehículo no encontrado o inactivo (${numCode})${cleanReason}`;
    default:
      return `Código ${numCode || 'desconocido'}${cleanReason}`;
  }
}

export function buildOperatorWsUrl(apiBaseUrl, vehicleId, jwt) {
  const cleanToken = sanitizeJwtToken(jwt);
  const cleanVehicleId = String(vehicleId ?? '').trim();
  const normalizedBase = String(apiBaseUrl || ENDPOINTS.MAIN_API_BASE_URL)
    .trim()
    .replace(/^http:\/\//i, 'ws://')
    .replace(/^https:\/\//i, 'wss://')
    .replace(/\/+$/, '');

  const url = new URL(`${normalizedBase}/ws/vehiculo/${encodeURIComponent(cleanVehicleId)}`);
  if (cleanToken) {
    url.searchParams.set('token', cleanToken);
  }
  return url.toString();
}

export function maskWsTokenUrl(url) {
  return String(url || '').replace(/([?&]token=)[^&\s]+/gi, '$1***');
}

export function extractWsEventCorrelation(rawMessage) {
  const nowIso = new Date().toISOString();
  if (!rawMessage || typeof rawMessage !== 'object') {
    return {
      tipo: 'texto',
      idVehiculo: null,
      eventoId: null,
      codigo: null,
      nombre: null,
      timestamp: nowIso,
      raw: rawMessage,
    };
  }

  const comandoObj = rawMessage.comando && typeof rawMessage.comando === 'object' ? rawMessage.comando : null;
  const idVehiculoRaw =
    rawMessage.id_vehiculo ?? rawMessage.vehiculo_id ?? rawMessage.vehicle_id ?? rawMessage.data?.id_vehiculo ?? null;

  const eventoId =
    rawMessage.evento_id ??
    rawMessage.id_evento ??
    rawMessage.historial_id ??
    rawMessage.id_historial ??
    rawMessage.id ??
    null;

  const codigo =
    rawMessage.codigo_fisico ??
    rawMessage.codigo ??
    comandoObj?.codigo_fisico ??
    comandoObj?.codigo ??
    rawMessage.id_comando ??
    null;

  const nombre =
    rawMessage.comando_nombre ??
    rawMessage.nombre_comando ??
    rawMessage.movimiento ??
    comandoObj?.nombre ??
    rawMessage.nombre ??
    null;

  const timestamp = rawMessage.timestamp ?? rawMessage.fecha_hora ?? rawMessage.created_at ?? nowIso;
  const tipo = rawMessage.tipo ?? rawMessage.type ?? rawMessage.evento ?? 'evento';

  return {
    tipo: String(tipo),
    idVehiculo: idVehiculoRaw !== null && idVehiculoRaw !== undefined ? Number(idVehiculoRaw) : null,
    eventoId: eventoId !== null && eventoId !== undefined ? String(eventoId) : null,
    codigo: codigo !== null && codigo !== undefined ? Number(codigo) : null,
    nombre: nombre ? String(nombre) : null,
    timestamp: String(timestamp),
    raw: rawMessage,
  };
}

export class OperatorWsClient {
  constructor({
    apiBaseUrl = ENDPOINTS.MAIN_API_BASE_URL,
    maxReconnectAttempts = APP_LIMITS.WS_MAX_RECONNECT_ATTEMPTS,
    baseReconnectMs = APP_LIMITS.WS_BASE_RECONNECT_MS,
    maxReconnectMs = APP_LIMITS.WS_MAX_RECONNECT_MS,
    heartbeatMs = APP_LIMITS.WS_HEARTBEAT_MS,
    onStatusChange = () => {},
    onEvent = () => {},
    onAuthExpired = () => {},
    onLog = () => {},
    WebSocketImpl = typeof WebSocket !== 'undefined' ? WebSocket : null,
    now = () => Date.now(),
  } = {}) {
    this._apiBaseUrl = apiBaseUrl;
    this._maxReconnectAttempts = maxReconnectAttempts;
    this._baseReconnectMs = baseReconnectMs;
    this._maxReconnectMs = maxReconnectMs;
    this._heartbeatMs = heartbeatMs;

    this._onStatusChange = onStatusChange;
    this._onEvent = onEvent;
    this._onAuthExpired = onAuthExpired;
    this._onLog = onLog;
    this._WebSocketImpl = WebSocketImpl;
    this._now = now;

    this._socket = null;
    this._vehicleId = null;
    this._token = null;
    this._intentionalClose = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._connected = false;
    this._connecting = false;
  }

  get isConnected() {
    return this._connected;
  }

  get isConnecting() {
    return this._connecting;
  }

  connect(vehicleId, jwt) {
    const check = validateJwtForWs(jwt, this._now());
    if (!check.valid) {
      this.disconnect({ silent: true });
      const statusText = check.expired ? 'Sesión expirada' : 'Token inválido';
      this._onStatusChange({
        connected: false,
        statusText,
        maskedUrl: '',
        authExpired: check.expired,
      });
      this._onLog({
        level: 'warn',
        source: 'WSS',
        message: check.reason,
      });
      if (check.expired) {
        this._onAuthExpired(check.reason);
      }
      return false;
    }

    const numericVehicleId = Number(vehicleId);
    const sameTarget =
      this._socket &&
      (this._socket.readyState === WS_READY_CONNECTING || this._socket.readyState === WS_READY_OPEN) &&
      Number(this._vehicleId) === numericVehicleId &&
      this._token === check.token;

    if (sameTarget) {
      return true;
    }

    this.disconnect({ silent: true });
    this._vehicleId = numericVehicleId;
    this._token = check.token;
    this._intentionalClose = false;
    this._reconnectAttempts = 0;
    this._openSocket();
    return true;
  }

  disconnect({ silent = false } = {}) {
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._clearHeartbeatTimer();
    this._connected = false;
    this._connecting = false;

    if (this._socket) {
      const sock = this._socket;
      this._socket = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        if (sock.readyState === WS_READY_OPEN) {
          sock.onopen = null;
          sock.close(1000, 'Cierre solicitado por operador');
        } else if (sock.readyState === WS_READY_CONNECTING) {
          // Evita abortar un handshake CONNECTING antes de abrir (causa ruido 1006 en Chromium)
          sock.onopen = () => {
            try {
              sock.close(1000, 'Cierre solicitado por operador');
            } catch {
              // Ignorar
            }
          };
        } else {
          sock.onopen = null;
        }
      } catch {
        // Ignorar
      }
    }

    if (!silent) {
      this._onStatusChange({ connected: false, statusText: 'Desconectado', maskedUrl: '' });
      this._onLog({ level: 'info', source: 'WSS', message: 'Canal WSS desconectado.' });
    }
  }

  _openSocket() {
    this._clearReconnectTimer();

    if (
      this._socket &&
      (this._socket.readyState === WS_READY_CONNECTING || this._socket.readyState === WS_READY_OPEN)
    ) {
      return;
    }

    if (!this._token || !this._vehicleId) return;

    const jwtCheck = validateJwtForWs(this._token, this._now());
    if (!jwtCheck.valid) {
      this._token = null;
      this._connecting = false;
      this._connected = false;
      this._onStatusChange({
        connected: false,
        statusText: jwtCheck.expired ? 'Sesión expirada' : 'Token inválido',
        maskedUrl: '',
        authExpired: jwtCheck.expired,
      });
      this._onLog({ level: 'warn', source: 'WSS', message: jwtCheck.reason });
      if (jwtCheck.expired) {
        this._onAuthExpired(jwtCheck.reason);
      }
      return;
    }

    if (typeof this._WebSocketImpl !== 'function') {
      this._onStatusChange({ connected: false, statusText: 'No soportado', maskedUrl: '' });
      this._onLog({ level: 'error', source: 'WSS', message: 'WebSocket no disponible en este entorno.' });
      return;
    }

    const fullUrl = buildOperatorWsUrl(this._apiBaseUrl, this._vehicleId, jwtCheck.token);
    const maskedUrl = maskWsTokenUrl(fullUrl);

    this._connecting = true;
    this._onStatusChange({ connected: false, statusText: 'Conectando...', maskedUrl });
    this._onLog({ level: 'info', source: 'WSS', message: `Conectando a ${maskedUrl}` });

    let socket;
    try {
      // Estrictamente 1 argumento (sin subprotocolos que FastAPI/Uvicorn no negocia)
      socket = new this._WebSocketImpl(fullUrl);
    } catch (error) {
      this._connecting = false;
      this._onLog({
        level: 'error',
        source: 'WSS',
        message: `Error creando WebSocket (${maskedUrl}): ${error?.message || error}`,
      });
      this._onStatusChange({ connected: false, statusText: 'Error', maskedUrl });
      return;
    }

    this._socket = socket;

    socket.onopen = () => {
      if (this._socket !== socket) return;
      this._connecting = false;
      this._connected = true;
      this._reconnectAttempts = 0;
      this._startHeartbeat(socket);
      this._onStatusChange({ connected: true, statusText: 'Conectado', maskedUrl });
      this._onLog({
        level: 'success',
        source: 'WSS',
        message: `Conectado a ${maskedUrl} (sin reenvío automático de comandos pendientes).`,
      });
    };

    socket.onmessage = (event) => {
      if (this._socket !== socket) return;
      let parsed = event.data;
      if (typeof event.data === 'string') {
        try {
          parsed = JSON.parse(event.data);
        } catch {
          parsed = { tipo: 'texto', mensaje: event.data };
        }
      }
      const correlated = extractWsEventCorrelation(parsed);
      if (
        correlated.idVehiculo !== null &&
        this._vehicleId !== null &&
        Number(correlated.idVehiculo) !== Number(this._vehicleId)
      ) {
        return;
      }
      this._onEvent(correlated);
    };

    socket.onerror = () => {
      if (this._socket !== socket) return;
      this._onLog({
        level: 'error',
        source: 'WSS',
        message: `Error en canal WSS (${maskedUrl}).`,
      });
    };

    socket.onclose = (event) => {
      if (this._socket !== socket) return;
      this._socket = null;
      this._clearHeartbeatTimer();
      const wasConnected = this._connected;
      this._connected = false;
      this._connecting = false;

      const diagnostic = describeWsCloseCode(event.code, event.reason || '', {
        duringHandshake: !wasConnected,
      });

      this._onLog({
        level: this._intentionalClose ? 'info' : 'warn',
        source: 'WSS',
        message: `Canal WSS cerrado · ${diagnostic}`,
      });

      const isAuthRejected = event.code === 1008 || event.code === 4001 || event.code === 4401;
      const nonRetryable = NON_RETRYABLE_CLOSE_CODES.has(Number(event.code));

      this._onStatusChange({
        connected: false,
        statusText: isAuthRejected ? 'Sesión expirada' : `Cerrado (${event.code})`,
        maskedUrl,
        closeCode: event.code,
        closeReason: event.reason || '',
        wasConnected,
        authExpired: isAuthRejected,
      });

      if (this._intentionalClose || nonRetryable || !this._token) {
        if (nonRetryable && !this._intentionalClose) {
          this._onLog({
            level: 'error',
            source: 'WSS',
            message: `Reconexión WSS detenida: ${diagnostic}`,
          });
        }
        if (isAuthRejected && !this._intentionalClose) {
          this._token = null;
          this._onAuthExpired(diagnostic);
        }
        return;
      }

      this._scheduleReconnect(maskedUrl);
    };
  }

  _startHeartbeat(socket) {
    this._clearHeartbeatTimer();
    if (!this._heartbeatMs || this._heartbeatMs <= 0) return;

    this._heartbeatTimer = setInterval(() => {
      if (this._socket === socket && socket.readyState === WS_READY_OPEN) {
        try {
          socket.send(JSON.stringify({ evento: 'PING' }));
        } catch {
          // Ignorar si el socket está cerrando
        }
      }
    }, this._heartbeatMs);
  }

  _scheduleReconnect(maskedUrl) {
    if (this._intentionalClose || !this._token) return;

    const jwtCheck = validateJwtForWs(this._token, this._now());
    if (!jwtCheck.valid) {
      this._token = null;
      this._onStatusChange({
        connected: false,
        statusText: jwtCheck.expired ? 'Sesión expirada' : 'Token inválido',
        maskedUrl,
        authExpired: jwtCheck.expired,
      });
      this._onLog({ level: 'warn', source: 'WSS', message: jwtCheck.reason });
      if (jwtCheck.expired) {
        this._onAuthExpired(jwtCheck.reason);
      }
      return;
    }

    if (this._reconnectAttempts >= this._maxReconnectAttempts) {
      this._onStatusChange({
        connected: false,
        statusText: 'Reconexión agotada',
        maskedUrl,
      });
      this._onLog({
        level: 'error',
        source: 'WSS',
        message: `Reconexión WSS detenida tras ${this._maxReconnectAttempts} intentos (${maskedUrl}).`,
      });
      return;
    }

    this._reconnectAttempts += 1;
    const delayMs = Math.min(
      this._maxReconnectMs,
      this._baseReconnectMs * (2 ** (this._reconnectAttempts - 1)),
    );

    this._onStatusChange({
      connected: false,
      statusText: `Reintento ${this._reconnectAttempts}/${this._maxReconnectAttempts}`,
      maskedUrl,
    });
    this._onLog({
      level: 'warn',
      source: 'WSS',
      message: `Reintento WSS ${this._reconnectAttempts}/${this._maxReconnectAttempts} en ${delayMs} ms (sin reenviar comandos).`,
    });

    this._clearReconnectTimer();
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._intentionalClose && this._token) {
        this._openSocket();
      }
    }, delayMs);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _clearHeartbeatTimer() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }
}
