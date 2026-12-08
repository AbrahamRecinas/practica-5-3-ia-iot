/**
 * Máquina de estados determinista para el control por voz con IA (SIN dependencias de DOM).
 * SOLID: SRP (solo controla estados, seguridad, confirmación y pulso acotado) y DIP (ejecutor e timers inyectables).
 *
 * Estados permitidos:
 * - DESARMADO
 * - GRABANDO
 * - INTERPRETANDO
 * - PROPUESTA
 * - CONFIRMADO
 * - ERROR
 */

import { APP_LIMITS, MODES, REAL_MOD_GRUA_12F_CATALOG } from './config.js';

export const CONTROLLER_STATES = Object.freeze({
  DESARMADO: 'DESARMADO',
  GRABANDO: 'GRABANDO',
  INTERPRETANDO: 'INTERPRETANDO',
  PROPUESTA: 'PROPUESTA',
  CONFIRMADO: 'CONFIRMADO',
  ERROR: 'ERROR',
});

export class VoiceCommandController {
  /**
   * @param {object} options
   * @param {Array<object>} [options.catalog]
   * @param {string} [options.mode]
   * @param {function} options.executeCommand async ({ codigoFisico, idComando, nombre, duracionMs, esEmergencia, mode, reason }) => object
   * @param {function} [options.onStateChange]
   * @param {function} [options.onLog]
   * @param {function} [options.setTimer]
   * @param {function} [options.clearTimer]
   * @param {function} [options.now]
   */
  constructor({
    catalog = REAL_MOD_GRUA_12F_CATALOG,
    mode = MODES.LOCAL,
    continuousMode = false,
    autoExecute = false,
    executeCommand,
    onStateChange = () => {},
    onLog = () => {},
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = () => Date.now(),
  } = {}) {
    if (typeof executeCommand !== 'function') {
      throw new Error('VoiceCommandController requiere una función executeCommand.');
    }

    this._executeCommand = executeCommand;
    this._onStateChange = onStateChange;
    this._onLog = onLog;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._now = now;

    this._state = CONTROLLER_STATES.DESARMADO;
    this._mode = mode === MODES.REAL ? MODES.REAL : MODES.LOCAL;
    this._continuousMode = Boolean(continuousMode);
    this._autoExecute = Boolean(autoExecute);
    this._catalog = new Map();
    this.setCatalog(catalog);

    this._wsConnected = false;
    this._authenticated = false;

    this._proposalSeq = 0;
    this._currentProposal = null;
    this._activeMovement = null;
    this._pulseTimerId = null;
    this._lastError = null;
  }

  get state() {
    return this._state;
  }

  get mode() {
    return this._mode;
  }

  get continuousMode() {
    return this._continuousMode;
  }

  get autoExecute() {
    return this._autoExecute;
  }

  get currentProposal() {
    return this._currentProposal ? { ...this._currentProposal } : null;
  }

  get activeMovement() {
    return this._activeMovement ? { ...this._activeMovement } : null;
  }

  get lastError() {
    return this._lastError;
  }

  getSnapshot() {
    return {
      state: this._state,
      mode: this._mode,
      continuousMode: this._continuousMode,
      autoExecute: this._autoExecute,
      wsConnected: this._wsConnected,
      authenticated: this._authenticated,
      proposal: this.currentProposal,
      activeMovement: this.activeMovement,
      lastError: this._lastError,
    };
  }

  setContinuousMode(enabled) {
    this._continuousMode = Boolean(enabled);
    if (this._continuousMode) {
      this._clearPulseTimer();
    }
    this._emitState();
    return this.getSnapshot();
  }

  setAutoExecute(enabled) {
    this._autoExecute = Boolean(enabled);
    this._emitState();
    return this.getSnapshot();
  }

  setCatalog(items) {
    this._catalog.clear();
    for (const item of items || []) {
      const code = Number(item.codigo_fisico ?? item.codigo ?? item.id_comando);
      if (!Number.isInteger(code) || code < 1) {
        continue;
      }
      this._catalog.set(code, {
        codigo_fisico: code,
        id_comando: Number.isInteger(Number(item.id_comando)) ? Number(item.id_comando) : code,
        nombre: String(item.nombre || item.nombre_base || `Comando ${code}`),
        descripcion: String(item.descripcion || ''),
        permite_temporizado: Boolean(item.permite_temporizado ?? (code >= 1 && code <= 8)),
      });
    }
  }

  getCatalogCommand(codigoFisico) {
    return this._catalog.get(Number(codigoFisico)) || null;
  }

  setAuthStatus(authenticated) {
    const next = Boolean(authenticated);
    this._authenticated = next;
    if (!next && this._mode === MODES.REAL) {
      this.handleSafetyInterrupt('AUTH_LOST', 'Sesión cerrada o expirada; propuesta cancelada.');
    } else {
      this._emitState();
    }
  }

  setWsStatus(connected) {
    const next = Boolean(connected);
    const wasConnected = this._wsConnected;
    this._wsConnected = next;

    // Si se pierde WSS en modo REAL, cancelar propuestas y desarmar sin reenvío automático
    if (wasConnected && !next && this._mode === MODES.REAL) {
      this.handleSafetyInterrupt('WSS_LOST', 'Se perdió la conexión WSS; propuesta cancelada y sistema desarmado.');
      return;
    }

    // Al reconectar WSS nunca reenviar comandos automáticamente
    this._emitState();
  }

  setMode(newMode) {
    const normalized = newMode === MODES.REAL ? MODES.REAL : MODES.LOCAL;
    if (normalized === this._mode) {
      return this.getSnapshot();
    }

    const previousMode = this._mode;
    this._clearPulseTimer();
    this._currentProposal = null;
    this._activeMovement = null;
    this._lastError = null;
    this._mode = normalized;
    this._state = CONTROLLER_STATES.DESARMADO;

    this._onLog({
      level: 'warn',
      source: 'FSM',
      message: `Cambio de modo ${previousMode} → ${normalized}: propuesta cancelada y sistema desarmado.`,
    });
    this._emitState();
    return this.getSnapshot();
  }

  /**
   * Inicia fase GRABANDO desde DESARMADO, PROPUESTA o ERROR (y desde CONFIRMADO en modo continuo).
   */
  beginRecording() {
    const canSpeakOverMovement = this._continuousMode && this._state === CONTROLLER_STATES.CONFIRMADO;
    if (this._activeMovement && !canSpeakOverMovement) {
      return {
        ok: false,
        reason: 'Hay un movimiento activo en curso. Espera a que termine o presiona DETENER (12).',
      };
    }

    if (
      this._state !== CONTROLLER_STATES.DESARMADO &&
      this._state !== CONTROLLER_STATES.PROPUESTA &&
      this._state !== CONTROLLER_STATES.ERROR &&
      !canSpeakOverMovement
    ) {
      return {
        ok: false,
        reason: `No se puede iniciar grabación desde el estado ${this._state}.`,
      };
    }

    this._currentProposal = null;
    this._lastError = null;
    this._state = CONTROLLER_STATES.GRABANDO;
    this._emitState();
    return { ok: true };
  }

  /**
   * Pasa de GRABANDO (o entrada de texto de prueba) a INTERPRETANDO.
   */
  beginInterpreting({ fromTextFallback = false } = {}) {
    const canInterruptMovement = this._continuousMode && Boolean(this._activeMovement);
    if (this._activeMovement && !canInterruptMovement) {
      return {
        ok: false,
        reason: 'Hay un movimiento activo en curso. Presiona DETENER (12) primero.',
      };
    }

    const allowedStates = fromTextFallback
      ? [
          CONTROLLER_STATES.DESARMADO,
          CONTROLLER_STATES.PROPUESTA,
          CONTROLLER_STATES.ERROR,
          ...(canInterruptMovement ? [CONTROLLER_STATES.CONFIRMADO] : []),
        ]
      : [CONTROLLER_STATES.GRABANDO];

    if (!allowedStates.includes(this._state)) {
      return {
        ok: false,
        reason: `Transición inválida a INTERPRETANDO desde ${this._state}.`,
      };
    }

    this._currentProposal = null;
    this._lastError = null;
    this._state = CONTROLLER_STATES.INTERPRETANDO;
    this._emitState();
    return { ok: true };
  }

  /**
   * Cancela grabación o propuesta vigente sin ejecutar ningún comando.
   */
  cancel(reason = 'Operación cancelada por el usuario.') {
    if (this._state === CONTROLLER_STATES.CONFIRMADO) {
      return this.stopImmediate(reason);
    }

    this._currentProposal = null;
    this._lastError = null;
    this._state =
      this._continuousMode && this._activeMovement
        ? CONTROLLER_STATES.CONFIRMADO
        : CONTROLLER_STATES.DESARMADO;
    this._onLog({ level: 'info', source: 'FSM', message: reason });
    this._emitState();
    return { ok: true, state: this._state };
  }

  /**
   * Valida independientemente la propuesta JSON recibida del servicio auxiliar IA.
   * Habilita estado PROPUESTA si pasa toda validación contra el catálogo real.
   */
  receiveProposal(rawProposal) {
    if (this._state !== CONTROLLER_STATES.INTERPRETANDO) {
      return {
        accepted: false,
        reason: `Propuesta descartada porque el controlador ya no está en INTERPRETANDO (${this._state}).`,
      };
    }

    const validation = this.validateProposal(rawProposal);
    if (!validation.ok) {
      this._currentProposal = null;
      this._lastError = validation.reason;
      this._state =
        this._continuousMode && this._activeMovement
          ? CONTROLLER_STATES.CONFIRMADO
          : CONTROLLER_STATES.DESARMADO;
      this._onLog({
        level: 'warn',
        source: 'VALIDATOR',
        message: `Propuesta rechazada sin disparo: ${validation.reason}`,
      });
      this._emitState();
      return {
        accepted: false,
        reason: validation.reason,
        rejectedPayload: rawProposal,
      };
    }

    this._proposalSeq += 1;
    this._currentProposal = {
      proposalId: this._proposalSeq,
      valido: true,
      transcripcion: validation.transcripcion,
      codigo: validation.command.codigo_fisico,
      id_comando: validation.command.id_comando,
      nombre_comando: validation.command.nombre,
      permite_temporizado: validation.command.permite_temporizado,
      duracion_ms: validation.duracion_ms,
      proveedor: String(rawProposal.proveedor || 'desconocido'),
      latencia_ms: Number.isFinite(Number(rawProposal.latencia_ms)) ? Number(rawProposal.latencia_ms) : 0,
      createdAt: this._now(),
    };
    this._lastError = null;
    this._state = CONTROLLER_STATES.PROPUESTA;

    this._onLog({
      level: 'info',
      source: 'FSM',
      message: this._autoExecute
        ? `Propuesta #${this._proposalSeq} validada: ${validation.command.codigo_fisico} · ${validation.command.nombre}. Ejecutando...`
        : `Propuesta #${this._proposalSeq} lista: ${validation.command.codigo_fisico} · ${validation.command.nombre} (${validation.duracion_ms} ms). Requiere confirmación explícita.`,
    });
    this._emitState();
    return {
      accepted: true,
      proposal: this.currentProposal,
    };
  }

  /**
   * Validación estricta independiente del backend y del modelo IA.
   */
  validateProposal(raw) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, reason: 'Respuesta de IA vacía o con formato inválido.' };
    }

    if (raw.valido !== true) {
      return {
        ok: false,
        reason: typeof raw.motivo_rechazo === 'string' && raw.motivo_rechazo.trim()
          ? raw.motivo_rechazo.trim()
          : 'La IA rechazó la instrucción (valido=false).',
      };
    }

    if (typeof raw.transcripcion !== 'string' || !raw.transcripcion.trim()) {
      return { ok: false, reason: 'Transcripción vacía; propuesta descartada.' };
    }

    if (typeof raw.codigo !== 'number' || !Number.isInteger(raw.codigo)) {
      return { ok: false, reason: 'Código de comando inválido (se requiere entero del catálogo).' };
    }

    const command = this._catalog.get(raw.codigo);
    if (!command) {
      return { ok: false, reason: `Código ${raw.codigo} no existe en el catálogo activo permitido.` };
    }

    if (typeof raw.duracion_ms !== 'number' || !Number.isInteger(raw.duracion_ms)) {
      return { ok: false, reason: 'Duración inválida (se requiere entero en milisegundos).' };
    }

    if (raw.duracion_ms < APP_LIMITS.MIN_PULSE_MS || raw.duracion_ms > APP_LIMITS.MAX_PULSE_MS) {
      return {
        ok: false,
        reason: `Duración ${raw.duracion_ms} ms fuera del rango permitido (${APP_LIMITS.MIN_PULSE_MS}–${APP_LIMITS.MAX_PULSE_MS} ms).`,
      };
    }

    return {
      ok: true,
      transcripcion: raw.transcripcion.trim(),
      command,
      duracion_ms: raw.duracion_ms,
    };
  }

  /**
   * Confirma la propuesta vigente y ejecuta el comando.
   * - En modo continuo (`continuousMode=true`): los movimientos (1..8) permanecen activos hasta recibir 12 · DETENER.
   * - En modo pulso (`continuousMode=false`): programa 12 · DETENER automático tras duracion_ms (500-1000 ms).
   */
  async confirmProposal(proposalId) {
    if (this._state !== CONTROLLER_STATES.PROPUESTA || !this._currentProposal) {
      return { ok: false, reason: 'No existe una propuesta vigente para confirmar.' };
    }

    if (proposalId !== undefined && proposalId !== this._currentProposal.proposalId) {
      return { ok: false, reason: 'La propuesta ya expiró o fue reemplazada.' };
    }

    if (this._activeMovement && !this._continuousMode) {
      return { ok: false, reason: 'Ya hay un movimiento activo en curso.' };
    }

    const proposal = this._currentProposal;
    const isStopCommand = proposal.codigo === APP_LIMITS.STOP_PHYSICAL_CODE;

    if (this._mode === MODES.REAL) {
      if (!this._authenticated) {
        this.handleSafetyInterrupt('AUTH_REQUIRED', 'Inicia sesión en la API AWS antes de confirmar en modo REAL.');
        return { ok: false, reason: this._lastError };
      }
      if (!this._wsConnected && !isStopCommand) {
        this.handleSafetyInterrupt('WSS_REQUIRED', 'Conecta el WebSocket (WSS) antes de ejecutar comandos en modo REAL.');
        return { ok: false, reason: this._lastError };
      }
    }

    // Consumir propuesta vigente para impedir doble disparo
    this._clearPulseTimer();
    this._currentProposal = null;
    this._state = CONTROLLER_STATES.CONFIRMADO;
    this._activeMovement = isStopCommand
      ? null
      : {
          proposalId: proposal.proposalId,
          codigo: proposal.codigo,
          id_comando: proposal.id_comando,
          nombre: proposal.nombre_comando,
          duracion_ms: proposal.duracion_ms,
          permite_temporizado: Boolean(proposal.permite_temporizado),
          startedAt: this._now(),
        };
    this._emitState();

    let execResult;
    try {
      execResult = await this._executeCommand({
        codigoFisico: proposal.codigo,
        idComando: proposal.id_comando,
        nombre: proposal.nombre_comando,
        duracionMs: this._continuousMode ? 0 : proposal.duracion_ms,
        esEmergencia: isStopCommand,
        mode: this._mode,
        reason: this._autoExecute ? 'AUTO_EXECUTED_VOICE_PROPOSAL' : 'CONFIRMED_VOICE_PROPOSAL',
      });
    } catch (error) {
      this._activeMovement = null;
      this.handleSafetyInterrupt('HTTP_ERROR', error?.message || 'Error al enviar comando confirmado.');
      return { ok: false, reason: this._lastError };
    }

    if (isStopCommand) {
      this._activeMovement = null;
      this._state = CONTROLLER_STATES.DESARMADO;
      this._emitState();
      return { ok: true, result: execResult, autoStopScheduled: false, continuous: false };
    }

    // Si durante el await ocurrió un desarme o paro inmediato, no continuar
    if (this._state !== CONTROLLER_STATES.CONFIRMADO || !this._activeMovement) {
      return { ok: true, interrupted: true, result: execResult };
    }

    if (this._continuousMode) {
      if (proposal.permite_temporizado) {
        this._onLog({
          level: 'info',
          source: 'FSM',
          message: `Movimiento continuo activo: ${proposal.codigo} · ${proposal.nombre_comando} (di «Detener» o pulsa DETENER 12).`,
        });
        this._emitState();
        return { ok: true, result: execResult, autoStopScheduled: false, continuous: true };
      }

      // Acciones instantáneas (Luces, Sonido, Demo, Encender, Apagar) no quedan bloqueadas como movimiento continuo
      this._activeMovement = null;
      this._state = CONTROLLER_STATES.DESARMADO;
      this._emitState();
      return { ok: true, result: execResult, autoStopScheduled: false, continuous: false };
    }

    // Modo pulso acotado 500–1000 ms seguido de 12 · DETENER automático
    const activeProposalId = proposal.proposalId;
    this._pulseTimerId = this._setTimer(async () => {
      this._pulseTimerId = null;
      if (!this._activeMovement || this._activeMovement.proposalId !== activeProposalId) {
        return;
      }

      const stopCmd = this._catalog.get(APP_LIMITS.STOP_PHYSICAL_CODE) || {
        codigo_fisico: APP_LIMITS.STOP_PHYSICAL_CODE,
        id_comando: APP_LIMITS.STOP_PHYSICAL_CODE,
        nombre: 'Detener',
      };

      this._activeMovement = null;
      try {
        await this._executeCommand({
          codigoFisico: stopCmd.codigo_fisico,
          idComando: stopCmd.id_comando,
          nombre: stopCmd.nombre,
          duracionMs: 0,
          esEmergencia: true,
          mode: this._mode,
          reason: 'AUTO_STOP_AFTER_PULSE',
        });
        this._state = CONTROLLER_STATES.DESARMADO;
        this._onLog({
          level: 'info',
          source: 'PULSE',
          message: `Pulso completado (${proposal.duracion_ms} ms) → 12 · DETENER enviado automáticamente.`,
        });
      } catch (stopErr) {
        this._state = CONTROLLER_STATES.ERROR;
        this._lastError = `Error enviando 12 · DETENER automático: ${stopErr?.message || 'fallo de red'}`;
        this._onLog({ level: 'error', source: 'PULSE', message: this._lastError });
      }
      this._emitState();
    }, proposal.duracion_ms);

    return { ok: true, result: execResult, autoStopScheduled: true, continuous: false };
  }

  /**
   * Paro inmediato 12 · DETENER directo SIN pasar por IA.
   * Disponible desde cualquier estado (incluyendo GRABANDO, INTERPRETANDO, PROPUESTA, CONFIRMADO o ERROR).
   */
  async stopImmediate(reason = 'Paro directo 12 · DETENER activado por operador.') {
    this._clearPulseTimer();
    this._currentProposal = null;
    this._activeMovement = null;
    this._lastError = null;

    const stopCmd = this._catalog.get(APP_LIMITS.STOP_PHYSICAL_CODE) || {
      codigo_fisico: APP_LIMITS.STOP_PHYSICAL_CODE,
      id_comando: APP_LIMITS.STOP_PHYSICAL_CODE,
      nombre: 'Detener',
    };

    try {
      const result = await this._executeCommand({
        codigoFisico: stopCmd.codigo_fisico,
        idComando: stopCmd.id_comando,
        nombre: stopCmd.nombre,
        duracionMs: 0,
        esEmergencia: true,
        mode: this._mode,
        reason: 'DIRECT_EMERGENCY_STOP',
      });
      this._state = CONTROLLER_STATES.DESARMADO;
      this._onLog({ level: 'warn', source: 'STOP', message: reason });
      this._emitState();
      return { ok: true, result };
    } catch (error) {
      this._state = CONTROLLER_STATES.ERROR;
      this._lastError = error?.message || 'Error al enviar paro directo 12 · DETENER.';
      this._onLog({ level: 'error', source: 'STOP', message: this._lastError });
      this._emitState();
      return { ok: false, reason: this._lastError };
    }
  }

  /**
   * Interrupción de seguridad: cancela propuesta, detiene temporizador activo y desarma.
   * Nunca encola ni reenvía comandos al reconectar.
   */
  handleSafetyInterrupt(source, message) {
    const hadActivePulse = Boolean(this._activeMovement);
    this._clearPulseTimer();
    this._currentProposal = null;
    this._activeMovement = null;

    const isVisibilityOrCancel = source === 'VISIBILITY_HIDDEN' || source === 'MODE_CHANGE';
    this._lastError = isVisibilityOrCancel ? null : message;
    this._state = isVisibilityOrCancel ? CONTROLLER_STATES.DESARMADO : CONTROLLER_STATES.ERROR;

    this._onLog({
      level: isVisibilityOrCancel ? 'warn' : 'error',
      source,
      message,
    });

    // Si había un pulso activo al perder visibilidad o WSS, intentar paro de seguridad sin reencolar
    if (hadActivePulse && (source === 'VISIBILITY_HIDDEN' || source === 'WSS_LOST')) {
      const stopCmd = this._catalog.get(APP_LIMITS.STOP_PHYSICAL_CODE) || {
        codigo_fisico: APP_LIMITS.STOP_PHYSICAL_CODE,
        id_comando: APP_LIMITS.STOP_PHYSICAL_CODE,
        nombre: 'Detener',
      };
      Promise.resolve(
        this._executeCommand({
          codigoFisico: stopCmd.codigo_fisico,
          idComando: stopCmd.id_comando,
          nombre: stopCmd.nombre,
          duracionMs: 0,
          esEmergencia: true,
          mode: this._mode,
          reason: `SAFETY_INTERRUPT_${source}`,
        }),
      ).catch(() => {
        // Sin reenvío automático: el fallo ya quedó reflejado en estado desarmado/error
      });
    }

    this._emitState();
    return this.getSnapshot();
  }

  _clearPulseTimer() {
    if (this._pulseTimerId !== null) {
      this._clearTimer(this._pulseTimerId);
      this._pulseTimerId = null;
    }
  }

  _emitState() {
    this._onStateChange(this.getSnapshot());
  }
}
