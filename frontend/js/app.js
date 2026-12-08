/**
 * Orquestador principal de Práctica 5.3: IA para IoT (Control por Voz)
 * + Adaptador reutilizable para integración multimodal futura en CONTROL (4.1 + 5.1 + 5.2 + 5.3).
 */

import { VoiceAIClient } from './ai-client.js';
import { MainApiClient } from './api-client.js';
import { AudioCaptureManager } from './audio-manager.js';
import { CONTROLLER_STATES, VoiceCommandController } from './command-controller.js';
import {
  APP_LIMITS,
  ENDPOINTS,
  MODES,
  PROVIDERS,
  REAL_MOD_GRUA_12F_CATALOG,
  loadRuntimeConfig,
  saveAutoExecute,
  saveContinuousMode,
  savePreferredProvider,
  saveVoiceApiUrl,
} from './config.js';
import { VoiceUI } from './ui.js';
import { OperatorWsClient } from './ws-client.js';

/**
 * Adaptador desacoplado de comandos de voz reutilizable dentro de CONTROL (Práctica 4.1).
 * Permite combinar Joystick (4.1) + Visión (5.1) + Sensores (5.2) + Voz IA (5.3)
 * respetando un selector exclusivo de fuente y disparando 12 · DETENER al ceder el control.
 */
export function createControlVoiceAdapter({
  controller,
  aiClient,
  audioManager,
  sourceName = 'VOICE_IA_5_3',
} = {}) {
  let activeOwner = false;

  return {
    sourceName,
    get isActive() {
      return activeOwner;
    },
    async activate() {
      activeOwner = true;
      return controller.getSnapshot();
    },
    async deactivateAndStop() {
      activeOwner = false;
      aiClient?.abort();
      if (audioManager?.isRecording) {
        await audioManager.cancel();
      }
      return controller.stopImmediate(`Cambio de fuente desde ${sourceName}: 12 · DETENER aplicado.`);
    },
    getState() {
      return controller.getSnapshot();
    },
    confirmCurrentProposal() {
      if (!activeOwner) {
        return Promise.resolve({ ok: false, reason: 'La fuente Voz IA no está seleccionada como activa en CONTROL.' });
      }
      const proposal = controller.currentProposal;
      return controller.confirmProposal(proposal?.proposalId);
    },
    emergencyStop(reason) {
      return controller.stopImmediate(reason);
    },
  };
}

class VoiceControlApp {
  constructor() {
    this.config = loadRuntimeConfig();
    this.catalog = [...REAL_MOD_GRUA_12F_CATALOG];
    this.vehicles = [{ id_vehiculo: 1, nombre: ENDPOINTS.DEFAULT_VEHICLE_NAME, codigo_modelo: ENDPOINTS.DEFAULT_MODEL_CODE }];
    this.activeVehicleId = this.config.vehicleId;
    this.lastCommandSent = null;

    this.ui = new VoiceUI(document);
    this.apiClient = new MainApiClient({ baseUrl: this.config.mainApiBaseUrl });
    this.aiClient = new VoiceAIClient({ baseUrl: this.config.voiceApiBaseUrl });

    this.wsClient = new OperatorWsClient({
      apiBaseUrl: this.config.mainApiBaseUrl,
      onStatusChange: (wsInfo) => this._handleWsStatusChange(wsInfo),
      onEvent: (eventInfo) => this._handleWsEvent(eventInfo),
      onAuthExpired: (reason) => this._handleSessionExpired(reason),
      onLog: (entry) => this.ui.appendConsole(entry),
    });

    this.controller = new VoiceCommandController({
      catalog: this.catalog,
      mode: this.config.mode,
      continuousMode: this.config.continuousMode,
      autoExecute: this.config.autoExecute,
      executeCommand: (cmd) => this._executeVehicleCommand(cmd),
      onStateChange: (snapshot) => this.ui.renderState(snapshot),
      onLog: (entry) => this.ui.appendConsole(entry),
    });

    this.audioManager = new AudioCaptureManager({
      maxSeconds: APP_LIMITS.MAX_RECORDING_SECONDS,
      maxBytes: APP_LIMITS.MAX_AUDIO_BYTES,
      onWaveform: (data, rms) => this.ui.drawWaveform(data, rms),
      onProgress: (elapsed, maxSec) => this.ui.setRecordProgress(elapsed, maxSec),
      onAutoStop: (result) => this._handleAutoStopAudio(result),
    });

    this.controlAdapter = createControlVoiceAdapter({
      controller: this.controller,
      aiClient: this.aiClient,
      audioManager: this.audioManager,
    });
  }

  async init() {
    this.ui.setMode(this.config.mode);
    this.ui.setProvider(this.config.provider);
    this.ui.setExecutionOptions({
      autoExecute: this.config.autoExecute,
      continuousMode: this.config.continuousMode,
    });
    this.ui.setVoiceApiUrlInput(this.config.voiceApiBaseUrl);
    this.ui.renderVehicleOptions(this.vehicles, this.activeVehicleId);
    this.ui.renderCatalogTable(this.catalog);
    this.ui.setRecordProgress(0, APP_LIMITS.MAX_RECORDING_SECONDS);
    this.ui.resetPipeline();
    this.ui.renderState(this.controller.getSnapshot());
    this._bindEvents();

    // Comprobar soporte de micrófono al arrancar (sin pedir permiso aún)
    const micSupport = AudioCaptureManager.checkSupport();
    if (!micSupport.supported) {
      this.ui.showTextFallback(
        true,
        'Micrófono o MediaRecorder no disponible: se habilitó el modo texto de prueba.',
      );
    }

    // Cargar catálogo público real de unidad #1 y salud de servicios en paralelo
    await Promise.all([
      this._refreshHealthDiagnostics(),
      this._loadPublicCatalog(),
      this._restoreExistingSession(),
    ]);

    await this.controlAdapter.activate();
    this.ui.appendConsole({
      level: 'info',
      source: 'APP',
      message: 'Aplicación lista en modo LOCAL (predeterminado). Graba un comando o inicia sesión para modo REAL.',
    });
  }

  _bindEvents() {
    const { el } = this.ui;

    // Selector de modo LOCAL / REAL
    el.btnModeLocal.addEventListener('click', () => this._switchMode(MODES.LOCAL));
    el.btnModeReal.addEventListener('click', () => this._switchMode(MODES.REAL));

    // Selector de proveedor Gemini / Groq
    el.btnProviderGemini.addEventListener('click', () => this._switchProvider(PROVIDERS.GEMINI));
    el.btnProviderGroq.addEventListener('click', () => this._switchProvider(PROVIDERS.GROQ));

    // Opciones de ejecución automática y movimiento continuo
    el.chkAutoExecute?.addEventListener('change', () => {
      const enabled = saveAutoExecute(el.chkAutoExecute.checked);
      this.config.autoExecute = enabled;
      this.controller.setAutoExecute(enabled);
      this.ui.appendConsole({
        level: 'info',
        source: 'APP',
        message: `Ejecución automática ${enabled ? 'activada' : 'desactivada (requiere confirmación manual)'}.`,
      });
    });
    el.chkContinuousMode?.addEventListener('change', () => {
      const enabled = saveContinuousMode(el.chkContinuousMode.checked);
      this.config.continuousMode = enabled;
      this.controller.setContinuousMode(enabled);
      this.ui.setExecutionOptions({
        autoExecute: this.config.autoExecute,
        continuousMode: enabled,
      });
      this.ui.appendConsole({
        level: 'info',
        source: 'APP',
        message: enabled
          ? 'Modo movimiento continuo activado (el vehículo avanza hasta recibir 12 · DETENER).'
          : 'Modo pulso acotado activado (500–1000 ms + 12 · DETENER automático).',
      });
    });

    // Controles de audio
    el.btnRecord.addEventListener('click', () => this._startRecording());
    el.btnFinishRecord.addEventListener('click', () => this._finishRecording());
    el.btnCancelRecord.addEventListener('click', () => this._cancelRecordingOrRequest());

    // Confirmación / cancelación explícita de propuesta
    el.btnConfirmProposal.addEventListener('click', () => this._confirmCurrentProposal());
    el.btnCancelProposal.addEventListener('click', () => this._cancelCurrentProposal());

    // Paro directo 12 · DETENER sin pasar por IA
    el.btnStopDirect.addEventListener('click', () => this._triggerDirectStop('Paro directo 12 · DETENER pulsado.'));

    // Modo respaldo texto de prueba (sin micrófono)
    el.btnToggleTextFallback.addEventListener('click', () => {
      const hidden = el.textFallbackBox.classList.contains('d-none');
      this.ui.showTextFallback(hidden);
    });
    el.textFallbackForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this._submitFallbackText();
    });

    // Sesión JWT en Offcanvas
    el.loginForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this._handleLogin();
    });
    el.btnLogout.addEventListener('click', () => this._handleLogout());

    // Vehículo y WSS
    el.vehicleSelect.addEventListener('change', () => this._handleVehicleChange());
    el.btnWsConnect.addEventListener('click', () => this._connectWs());
    el.btnWsDisconnect.addEventListener('click', () => this.wsClient.disconnect());

    // URL Servicio Auxiliar IA
    el.btnPresetLocalVoice.addEventListener('click', () => {
      this.ui.setVoiceApiUrlInput(ENDPOINTS.VOICE_API_LOCAL_URL);
      this._saveVoiceUrl();
    });
    el.btnPresetProdVoice.addEventListener('click', () => {
      this.ui.setVoiceApiUrlInput(ENDPOINTS.VOICE_API_PROD_URL);
      this._saveVoiceUrl();
    });
    el.btnSaveVoiceUrl.addEventListener('click', () => this._saveVoiceUrl());
    el.btnRefreshHealth.addEventListener('click', () => this._refreshHealthDiagnostics());

    // Consola
    el.btnClearConsole.addEventListener('click', () => this.ui.clearConsole());

    // Seguridad: cancelar grabación/propuesta y desarmar al ocultar pestaña o app móvil
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this._handleVisibilityHidden();
      }
    });

    window.addEventListener('pagehide', () => {
      this._handleVisibilityHidden();
    });

    // Atajos de teclado Espacio / Escape para 12 · DETENER directo
    document.addEventListener('keydown', (event) => {
      const tag = (event.target?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) {
        return;
      }
      if (event.code === 'Space' || event.code === 'Escape') {
        event.preventDefault();
        this._triggerDirectStop(`Paro directo 12 · DETENER por teclado (${event.code}).`);
      }
    });
  }

  async _refreshHealthDiagnostics() {
    this.ui.setStatusPill('ia', { text: 'Verificando...', level: 'neutral' });
    this.ui.setStatusPill('api', { text: 'Verificando...', level: 'neutral' });
    this.ui.setStatusPill('rds', { text: 'Sin verificar', level: 'neutral' });

    const [voiceHealth, mainHealth] = await Promise.all([
      this.aiClient.checkHealth(),
      this.apiClient.checkHealth(),
    ]);

    // Estado independiente IA
    if (voiceHealth.online) {
      const p = voiceHealth.data?.providers || {};
      const ready = [];
      if (p.gemini?.configured) ready.push('Gemini');
      if (p.groq?.configured) ready.push('Groq');
      const label = ready.length > 0
        ? `En línea (${ready.join('/')})`
        : 'En línea (sin API key)';
      this.ui.setStatusPill('ia', { text: label, level: ready.length > 0 ? 'ok' : 'warn' });
      this.ui.appendConsole({
        level: 'success',
        source: 'IA',
        message: `Servicio auxiliar operativo (${this.aiClient.baseUrl}/health) · ${label}`,
        latencyMs: voiceHealth.latencyMs,
      });
    } else {
      this.ui.setStatusPill('ia', { text: 'Sin conexión', level: 'error' });
      this.ui.appendConsole({
        level: 'warn',
        source: 'IA',
        message: `Servicio auxiliar IA no disponible en ${this.aiClient.baseUrl}/health (${voiceHealth.error || 'offline'}).`,
        latencyMs: voiceHealth.latencyMs,
      });
    }

    // Estado independiente API AWS
    this.ui.setStatusPill('api', {
      text: mainHealth.apiLabel,
      level: mainHealth.apiOnline ? 'ok' : 'error',
    });

    // Estado independiente RDS (si falta o falla, mostrar exactamente "Sin verificar")
    this.ui.setStatusPill('rds', {
      text: mainHealth.rdsLabel,
      level: mainHealth.rdsOnline ? 'ok' : 'warn',
    });
  }

  async _loadPublicCatalog() {
    const publicCatalog = await this.apiClient.getPublicUnit1Catalog();
    this.catalog = publicCatalog;
    this.controller.setCatalog(publicCatalog);
    this.ui.renderCatalogTable(publicCatalog);
  }

  async _restoreExistingSession() {
    if (!this.apiClient.isAuthenticated) {
      this.ui.setSessionInfo({ authenticated: false });
      this.controller.setAuthStatus(false);
      return;
    }

    const session = await this.apiClient.verifySession();
    if (!session.valid) {
      this.ui.setSessionInfo({ authenticated: false, feedback: 'La sesión previa expiró. Inicia sesión nuevamente.' });
      this.controller.setAuthStatus(false);
      return;
    }

    this.ui.setSessionInfo({ authenticated: true, user: session.user });
    this.controller.setAuthStatus(true);
    await this._loadAuthenticatedData();
  }

  async _handleLogin() {
    const email = this.ui.el.loginEmail.value.trim();
    const password = this.ui.el.loginPassword.value;
    this.ui.el.btnLoginSubmit.disabled = true;

    try {
      const result = await this.apiClient.login(email, password);
      this.ui.el.loginPassword.value = '';
      this.ui.setSessionInfo({ authenticated: true, user: result.user });
      this.controller.setAuthStatus(true);
      this.ui.appendConsole({
        level: 'success',
        source: 'AUTH',
        message: `Sesión iniciada (${result.user?.correo || email}). JWT cargado en sessionStorage.`,
        latencyMs: result.latencyMs,
      });

      await this._loadAuthenticatedData();
      this._connectWs();
    } catch (error) {
      this.ui.setSessionInfo({ authenticated: false, feedback: error.message });
      this.ui.appendConsole({ level: 'error', source: 'AUTH', message: error.message });
    } finally {
      this.ui.el.btnLoginSubmit.disabled = false;
    }
  }

  async _handleLogout() {
    this.wsClient.disconnect();
    this.aiClient.abort();
    if (this.audioManager.isRecording) {
      await this.audioManager.cancel();
    }
    await this.apiClient.logout();
    this.controller.setAuthStatus(false);
    this.ui.setSessionInfo({ authenticated: false, feedback: 'Sesión cerrada correctamente.' });
    this.ui.appendConsole({ level: 'info', source: 'AUTH', message: 'Sesión cerrada y JWT eliminado.' });
  }

  async _loadAuthenticatedData() {
    try {
      const { vehicles } = await this.apiClient.getVehicles();
      if (vehicles.length > 0) {
        this.vehicles = vehicles;
        const exists = vehicles.some((v) => Number(v.id_vehiculo ?? v.id) === this.activeVehicleId);
        if (!exists) {
          this.activeVehicleId = Number(vehicles[0].id_vehiculo ?? vehicles[0].id ?? 1);
        }
        this.ui.renderVehicleOptions(this.vehicles, this.activeVehicleId);
        const selected = this.vehicles.find((v) => Number(v.id_vehiculo ?? v.id) === this.activeVehicleId);
        this.ui.setActiveVehicleHeader(
          this.activeVehicleId,
          selected?.nombre,
          selected?.codigo_modelo || selected?.modelo,
        );
      }
    } catch (error) {
      this.ui.appendConsole({
        level: 'warn',
        source: 'API',
        message: `No se pudo listar vehículos (se mantiene unidad #${this.activeVehicleId}): ${error.message}`,
      });
    }

    await this._loadVehicleCatalog(this.activeVehicleId);
  }

  async _loadVehicleCatalog(vehicleId) {
    if (!this.apiClient.isAuthenticated) return;
    try {
      const { catalog, latencyMs } = await this.apiClient.getVehicleCommands(vehicleId);
      this.catalog = catalog;
      this.controller.setCatalog(catalog);
      this.ui.renderCatalogTable(catalog);
      this.ui.appendConsole({
        level: 'info',
        source: 'CAT',
        message: `Catálogo real de unidad #${vehicleId} cargado (${catalog.length} comandos activos).`,
        latencyMs,
      });
    } catch (error) {
      this.ui.appendConsole({
        level: 'warn',
        source: 'CAT',
        message: `Usando catálogo real base MOD-GRUA-12F (${error.message}).`,
      });
    }
  }

  async _handleVehicleChange() {
    const newId = Number(this.ui.el.vehicleSelect.value) || 1;
    if (newId === this.activeVehicleId) return;

    await this._triggerDirectStop(`Cambio de vehículo #${this.activeVehicleId} → #${newId}: propuesta cancelada.`);
    this.activeVehicleId = newId;
    const selected = this.vehicles.find((v) => Number(v.id_vehiculo ?? v.id) === newId);
    this.ui.setActiveVehicleHeader(newId, selected?.nombre, selected?.codigo_modelo || selected?.modelo);
    await this._loadVehicleCatalog(newId);
    if (this.apiClient.isAuthenticated && (this.wsClient.isConnected || this.wsClient.isConnecting)) {
      this._connectWs();
    }
  }

  _handleSessionExpired(reason) {
    this.apiClient.clearSession();
    this.controller.setAuthStatus(false);
    this.ui.setSessionInfo({
      authenticated: false,
      feedback: reason || 'Sesión JWT expirada. Inicia sesión nuevamente.',
    });
    this.ui.setStatusPill('wss', { text: 'Sesión expirada', level: 'error' });
    this.ui.setWsMaskedUrl('Inicia sesión nuevamente para reconectar WSS');
  }

  _connectWs() {
    if (!this.apiClient.isAuthenticated) {
      this.ui.appendConsole({
        level: 'warn',
        source: 'WSS',
        message: 'Inicia sesión primero para abrir WSS con tu JWT real.',
      });
      return;
    }
    this.wsClient.connect(this.activeVehicleId, this.apiClient.token);
  }

  _handleWsStatusChange(wsInfo) {
    this.ui.setWsMaskedUrl(wsInfo.maskedUrl || 'Canal WSS inactivo');
    const level = wsInfo.connected
      ? 'ok'
      : wsInfo.authExpired
        ? 'error'
        : wsInfo.statusText === 'Conectando...' || String(wsInfo.statusText || '').startsWith('Reintento')
          ? 'warn'
          : 'neutral';
    this.ui.setStatusPill('wss', {
      text: wsInfo.statusText || (wsInfo.connected ? 'Conectado' : 'Desconectado'),
      level,
    });
    this.controller.setWsStatus(wsInfo.connected);
  }

  _handleWsEvent(eventInfo) {
    const upperType = String(eventInfo.tipo || '').toUpperCase();
    if (upperType === 'PONG') {
      return;
    }

    if (upperType === 'ESTADO_INICIAL') {
      this.ui.appendConsole({
        level: 'info',
        source: 'WSS',
        message: 'Estado inicial recibido por canal WSS.',
      });
      return;
    }

    const detailParts = [];
    if (eventInfo.codigo !== null) detailParts.push(`cód. ${eventInfo.codigo}`);
    if (eventInfo.nombre) detailParts.push(eventInfo.nombre);
    if (eventInfo.eventoId) detailParts.push(`id:${eventInfo.eventoId}`);

    const summary = detailParts.length > 0 ? detailParts.join(' · ') : eventInfo.tipo;
    this.ui.setPipelineStages({
      s4: { state: 'done', text: summary },
    });
    this.ui.appendConsole({
      level: 'success',
      source: 'WSS',
      message: `Evento recibido (${eventInfo.tipo}): ${summary}`,
      eventoId: eventInfo.eventoId,
    });
  }

  _switchMode(newMode) {
    if (newMode === this.controller.mode) return;
    this.aiClient.abort();
    if (this.audioManager.isRecording) {
      this.audioManager.cancel();
    }
    this.config.mode = newMode;
    this.controller.setMode(newMode);
    this.ui.setMode(newMode);
    this.ui.renderProposalCard({});
    this.ui.resetPipeline();
  }

  _switchProvider(provider) {
    const saved = savePreferredProvider(provider);
    this.config.provider = saved;
    this.ui.setProvider(saved);
    this.ui.appendConsole({
      level: 'info',
      source: 'IA',
      message: `Proveedor de voz seleccionado: ${saved.toUpperCase()}.`,
    });
  }

  async _saveVoiceUrl() {
    const normalized = saveVoiceApiUrl(this.ui.el.voiceApiUrlInput.value);
    this.config.voiceApiBaseUrl = normalized;
    this.aiClient.setBaseUrl(normalized);
    this.ui.setVoiceApiUrlInput(normalized);
    await this._refreshHealthDiagnostics();
  }

  async _startRecording() {
    const transition = this.controller.beginRecording();
    if (!transition.ok) {
      this.ui.appendConsole({ level: 'warn', source: 'FSM', message: transition.reason });
      return;
    }

    this.ui.resetPipeline();
    this.ui.renderProposalCard({});
    this.ui.setRecordProgress(0, APP_LIMITS.MAX_RECORDING_SECONDS);

    try {
      const { mimeType } = await this.audioManager.start();
      this.ui.setAudioStatus(`Grabando (${mimeType}) · habla una sola orden...`);
      this.ui.setPipelineStages({
        s1: { state: 'active', text: 'Capturando audio...' },
      });
      this.ui.appendConsole({
        level: 'info',
        source: 'AUDIO',
        message: `Grabación iniciada (${mimeType}, máx. ${APP_LIMITS.MAX_RECORDING_SECONDS} s / 2 MB).`,
      });
    } catch (error) {
      this.controller.handleSafetyInterrupt('MIC_ERROR', error.message);
      if (
        error.code === 'MIC_PERMISSION_DENIED' ||
        error.code === 'MIC_NOT_FOUND' ||
        error.code === 'MIC_UNSUPPORTED'
      ) {
        this.ui.showTextFallback(true, error.message);
      }
    }
  }

  async _finishRecording() {
    if (!this.audioManager.isRecording) return;
    try {
      const capture = await this.audioManager.stop();
      if (capture.cancelled) {
        this.controller.cancel('Grabación cancelada.');
        return;
      }
      await this._interpretCapturedAudio(capture);
    } catch (error) {
      this.controller.handleSafetyInterrupt('AUDIO_ERROR', error.message);
    }
  }

  async _handleAutoStopAudio(result) {
    if (result?.error) {
      this.controller.handleSafetyInterrupt('AUDIO_ERROR', result.error.message);
      return;
    }
    this.ui.appendConsole({
      level: 'info',
      source: 'AUDIO',
      message: `Corte automático a ${APP_LIMITS.MAX_RECORDING_SECONDS} s alcanzado; enviando a IA...`,
    });
    await this._interpretCapturedAudio(result);
  }

  async _cancelRecordingOrRequest() {
    this.aiClient.abort();
    if (this.audioManager.isRecording) {
      await this.audioManager.cancel();
    }
    this.ui.setRecordProgress(0, APP_LIMITS.MAX_RECORDING_SECONDS);
    this.ui.resetPipeline();
    this.ui.renderProposalCard({});
    this.controller.cancel('Captura/interpretación cancelada por el usuario.');
  }

  async _interpretCapturedAudio(capture) {
    const step = this.controller.beginInterpreting();
    if (!step.ok) {
      this.ui.appendConsole({ level: 'warn', source: 'FSM', message: step.reason });
      return;
    }

    this.ui.setPipelineStages({
      s1: { state: 'done', text: `${capture.durationSeconds}s · ${(capture.sizeBytes / 1024).toFixed(1)} KB` },
      s2: { state: 'active', text: `Consultando ${this.config.provider.toUpperCase()}...` },
    });

    try {
      const { proposal, clientLatencyMs } = await this.aiClient.interpretAudio({
        audioBlob: capture.blob,
        mimeType: capture.mimeType,
        provider: this.config.provider,
        vehicleId: this.activeVehicleId,
        durationSeconds: capture.durationSeconds,
        jwt: this.apiClient.token,
      });

      await this._handleAiResponse(proposal, clientLatencyMs);
    } catch (error) {
      this._handleAiError(error);
    }
  }

  async _submitFallbackText() {
    const text = this.ui.el.fallbackTextInput.value.trim();
    if (!text) return;

    const step = this.controller.beginInterpreting({ fromTextFallback: true });
    if (!step.ok) {
      this.ui.appendConsole({ level: 'warn', source: 'FSM', message: step.reason });
      return;
    }

    this.ui.resetPipeline();
    this.ui.renderProposalCard({});
    this.ui.setPipelineStages({
      s1: { state: 'done', text: `Texto prueba: "${text}"` },
      s2: { state: 'active', text: `Consultando ${this.config.provider.toUpperCase()}...` },
    });

    try {
      const { proposal, clientLatencyMs } = await this.aiClient.interpretFallbackText({
        text,
        provider: this.config.provider,
        vehicleId: this.activeVehicleId,
        jwt: this.apiClient.token,
      });

      await this._handleAiResponse(proposal, clientLatencyMs);
    } catch (error) {
      this._handleAiError(error);
    }
  }

  async _handleAiResponse(rawProposal, clientLatencyMs) {
    const latency = Number.isFinite(rawProposal?.latencia_ms) ? rawProposal.latencia_ms : clientLatencyMs;
    const result = this.controller.receiveProposal(rawProposal);

    if (result.accepted) {
      const willAutoExec = this.controller.autoExecute;
      this.ui.setPipelineStages({
        s1: { state: 'done', text: `"${result.proposal.transcripcion}"` },
        s2: { state: 'done', text: `${result.proposal.codigo} · ${result.proposal.nombre_comando}` },
        s3: {
          state: willAutoExec ? 'active' : 'idle',
          text: willAutoExec ? 'Ejecutando automáticamente...' : 'Esperando confirmación',
        },
      });
      this.ui.renderProposalCard({
        proposal: result.proposal,
        rawJson: rawProposal,
        provider: this.config.provider,
        latencyMs: latency,
        continuousMode: this.controller.continuousMode,
      });
      this.ui.appendConsole({
        level: 'info',
        source: 'IA',
        message: `Propuesta validada (${this.config.provider.toUpperCase()}): "${result.proposal.transcripcion}" → ${result.proposal.codigo} · ${result.proposal.nombre_comando}.`,
        latencyMs: latency,
      });

      if (willAutoExec) {
        await this.controller.confirmProposal(result.proposal.proposalId);
      }
    } else {
      this.ui.setPipelineStages({
        s1: { state: 'done', text: rawProposal?.transcripcion ? `"${rawProposal.transcripcion}"` : 'Sin voz válida' },
        s2: { state: 'error', text: 'Rechazada sin disparo' },
        s3: { state: 'idle', text: 'Bloqueado' },
      });
      this.ui.renderProposalCard({
        rawJson: rawProposal,
        rejectedReason: result.reason,
        provider: this.config.provider,
        latencyMs: latency,
        continuousMode: this.controller.continuousMode,
      });
    }
  }

  _handleAiError(error) {
    if (error?.code === 'ABORTED') {
      return;
    }
    const source = error?.status === 429 ? 'QUOTA_429' : 'AI_ERROR';
    this.ui.setPipelineStages({
      s2: { state: 'error', text: error?.code || 'Error IA' },
    });
    this.ui.renderProposalCard({
      rawJson: { error: error.code, status: error.status, detalle: error.message },
      rejectedReason: error.message,
      provider: this.config.provider,
      latencyMs: error.latencyMs || null,
    });
    this.controller.handleSafetyInterrupt(source, error.message);
  }

  async _confirmCurrentProposal() {
    const proposal = this.controller.currentProposal;
    if (!proposal) return;
    await this.controller.confirmProposal(proposal.proposalId);
  }

  _cancelCurrentProposal() {
    this.controller.cancel('Propuesta cancelada explícitamente sin ejecutar.');
    this.ui.renderProposalCard({});
    this.ui.resetPipeline();
  }

  async _triggerDirectStop(reason) {
    this.aiClient.abort();
    if (this.audioManager.isRecording) {
      await this.audioManager.cancel();
    }
    this.ui.setRecordProgress(0, APP_LIMITS.MAX_RECORDING_SECONDS);
    await this.controller.stopImmediate(reason);
  }

  async _handleVisibilityHidden() {
    const state = this.controller.state;
    if (state === CONTROLLER_STATES.DESARMADO && !this.audioManager.isRecording) {
      return;
    }
    this.aiClient.abort();
    if (this.audioManager.isRecording) {
      await this.audioManager.cancel();
    }
    this.ui.setRecordProgress(0, APP_LIMITS.MAX_RECORDING_SECONDS);
    this.controller.handleSafetyInterrupt(
      'VISIBILITY_HIDDEN',
      'Pestaña o app en segundo plano: grabación/propuesta cancelada y sistema desarmado.',
    );
  }

  /**
   * Ejecutor de comandos inyectado en VoiceCommandController (DIP).
   * - En modo LOCAL: simula aceptación HTTP y eco WSS sin enviar POST real a AWS.
   * - En modo REAL: envía estrictamente POST /api/vehiculos/{id}/movimiento con JWT real.
   */
  async _executeVehicleCommand({ codigoFisico, idComando, nombre, duracionMs, esEmergencia, mode, reason }) {
    if (mode === MODES.LOCAL) {
      const simulatedEventId = `local-${Date.now()}`;
      this.ui.setPipelineStages({
        s3: { state: 'done', text: `LOCAL OK · cód. ${codigoFisico}` },
        s4: { state: 'done', text: `Simulado (${simulatedEventId})` },
      });
      this.ui.appendConsole({
        level: 'success',
        source: 'LOCAL',
        message: `[SIMULADO] ${codigoFisico} · ${nombre} (${duracionMs} ms, motivo=${reason})`,
        eventoId: simulatedEventId,
      });
      return { simulated: true, codigoFisico, eventoId: simulatedEventId };
    }

    this.ui.setPipelineStages({
      s3: { state: 'active', text: `POST cód. ${codigoFisico}...` },
    });

    const result = await this.apiClient.sendMovement(this.activeVehicleId, {
      idComando,
      codigoFisico,
      esEmergencia,
    });

    const eventoId =
      result.response?.evento_id ??
      result.response?.id_historial ??
      result.response?.id ??
      null;

    this.lastCommandSent = {
      codigoFisico,
      idComando,
      eventoId,
      timestamp: Date.now(),
    };

    this.ui.setPipelineStages({
      s3: { state: 'done', text: `HTTP ${result.status} · cód. ${codigoFisico}` },
    });

    this.ui.appendConsole({
      level: 'success',
      source: 'REST',
      message: `POST /api/vehiculos/${this.activeVehicleId}/movimiento → ${codigoFisico} · ${nombre} (id_comando=${idComando}, emergencia=${Boolean(esEmergencia)})`,
      latencyMs: result.latencyMs,
      eventoId: eventoId ? String(eventoId) : null,
    });

    return result;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const app = new VoiceControlApp();
  window.__PRACTICA_5_3_VOICE_APP__ = app;
  window.addEventListener('DOMContentLoaded', () => {
    app.init().catch((err) => {
      console.error('Error inicializando Práctica 5.3:', err);
    });
  });
}
