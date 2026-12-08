/**
 * Cliente WebSocket Operador real (WSS) hacia:
 * wss://grua-abraham.duckdns.org/ws/vehiculo/{vehicleId}?token=<JWT>
 *
 * - Nunca utiliza /ws/dispositivo/...
 * - Enmascara ?token=*** en todos los logs y textos visibles.
 * - Reporta event.code y event.reason en cierre.
 * - Reconexión exponencial limitada SIN reenvío automático de comandos.
 * - Correlaciona evento_id, código y hora de los eventos recibidos.
 */

import { APP_LIMITS, ENDPOINTS } from './config.js';

export function buildOperatorWsUrl(apiBaseUrl, vehicleId, jwt) {
  const normalizedBase = String(apiBaseUrl || ENDPOINTS.MAIN_API_BASE_URL)
    .replace(/^http:\/\//i, 'ws://')
    .replace(/^https:\/\//i, 'wss://')
    .replace(/\/+$/, '');
  return `${normalizedBase}/ws/vehiculo/${encodeURIComponent(vehicleId)}?token=${encodeURIComponent(jwt)}`;
}

export function maskWsTokenUrl(url) {
  return String(url || '').replace(/([?&]token=)[^&\s]+/gi, '$1***');
}

export function extractWsEventCorrelation(rawMessage) {
  const nowIso = new Date().toISOString();
  if (!rawMessage || typeof rawMessage !== 'object') {
    return {
      tipo: 'texto',
      eventoId: null,
      codigo: null,
      nombre: null,
      timestamp: nowIso,
      raw: rawMessage,
    };
  }

  const comandoObj = rawMessage.comando && typeof rawMessage.comando === 'object' ? rawMessage.comando : null;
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
    onStatusChange = () => {},
    onEvent = () => {},
    onLog = () => {},
  } = {}) {
    this._apiBaseUrl = apiBaseUrl;
    this._maxReconnectAttempts = maxReconnectAttempts;
    this._baseReconnectMs = baseReconnectMs;
    this._maxReconnectMs = maxReconnectMs;

    this._onStatusChange = onStatusChange;
    this._onEvent = onEvent;
    this._onLog = onLog;

    this._socket = null;
    this._vehicleId = null;
    this._token = null;
    this._intentionalClose = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._connected = false;
  }

  get isConnected() {
    return this._connected;
  }

  connect(vehicleId, jwt) {
    if (!jwt) {
      this._onLog({
        level: 'warn',
        source: 'WSS',
        message: 'No hay JWT activo; inicia sesión antes de abrir el canal WSS.',
      });
      return false;
    }

    this.disconnect({ silent: true });
    this._vehicleId = vehicleId;
    this._token = jwt;
    this._intentionalClose = false;
    this._reconnectAttempts = 0;
    this._openSocket();
    return true;
  }

  disconnect({ silent = false } = {}) {
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._connected = false;

    if (this._socket) {
      const sock = this._socket;
      this._socket = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close(1000, 'Cierre solicitado por operador');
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
    if (!this._token || !this._vehicleId) return;

    const fullUrl = buildOperatorWsUrl(this._apiBaseUrl, this._vehicleId, this._token);
    const maskedUrl = maskWsTokenUrl(fullUrl);

    this._onStatusChange({ connected: false, statusText: 'Conectando...', maskedUrl });
    this._onLog({ level: 'info', source: 'WSS', message: `Conectando a ${maskedUrl}` });

    let socket;
    try {
      socket = new WebSocket(fullUrl);
    } catch (error) {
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
      this._connected = true;
      this._reconnectAttempts = 0;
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
      const wasConnected = this._connected;
      this._connected = false;

      const reason = event.reason ? ` · motivo: ${event.reason}` : '';
      this._onLog({
        level: this._intentionalClose ? 'info' : 'warn',
        source: 'WSS',
        message: `Canal WSS cerrado (code=${event.code}${reason}).`,
      });

      this._onStatusChange({
        connected: false,
        statusText: `Cerrado (${event.code})`,
        maskedUrl,
        closeCode: event.code,
        closeReason: event.reason || '',
        wasConnected,
      });

      // No reconectar si fue cierre intencional o rechazo de auth (1008 / 4001 / 4003)
      const authRejected = event.code === 1008 || event.code === 4001 || event.code === 4003;
      if (this._intentionalClose || authRejected || !this._token) {
        return;
      }

      this._scheduleReconnect(maskedUrl);
    };
  }

  _scheduleReconnect(maskedUrl) {
    if (this._reconnectAttempts >= this._maxReconnectAttempts) {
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
}
