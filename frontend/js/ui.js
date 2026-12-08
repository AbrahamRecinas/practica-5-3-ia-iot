/**
 * Capa de presentación segura (SRP).
 * - Usa EXCLUSIVAMENTE textContent y creación segura de nodos DOM para datos remotos (NUNCA innerHTML).
 * - Renderiza onda de audio en <canvas>, propuesta JSON legible, cinta de 4 etapas,
 *   pastillas independientes IA / API AWS / WSS / RDS y consola con hora y latencia.
 */

import { CONTROLLER_STATES } from './command-controller.js';
import { MODES, PROVIDERS } from './config.js';

function formatClock(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

export class VoiceUI {
  constructor(doc = document) {
    this._doc = doc;
    this.el = {
      activeVehicleHeader: doc.getElementById('activeVehicleHeader'),
      btnModeLocal: doc.getElementById('btnModeLocal'),
      btnModeReal: doc.getElementById('btnModeReal'),
      modeHintText: doc.getElementById('modeHintText'),

      pillIa: doc.getElementById('pillIa'),
      pillIaText: doc.getElementById('pillIaText'),
      pillApi: doc.getElementById('pillApi'),
      pillApiText: doc.getElementById('pillApiText'),
      pillWss: doc.getElementById('pillWss'),
      pillWssText: doc.getElementById('pillWssText'),
      pillRds: doc.getElementById('pillRds'),
      pillRdsText: doc.getElementById('pillRdsText'),

      fsmStateBadge: doc.getElementById('fsmStateBadge'),
      btnProviderGemini: doc.getElementById('btnProviderGemini'),
      btnProviderGroq: doc.getElementById('btnProviderGroq'),
      chkAutoExecute: doc.getElementById('chkAutoExecute'),
      chkContinuousMode: doc.getElementById('chkContinuousMode'),

      audioStatusLabel: doc.getElementById('audioStatusLabel'),
      recordTimerText: doc.getElementById('recordTimerText'),
      recordProgressBar: doc.getElementById('recordProgressBar'),
      waveformCanvas: doc.getElementById('waveformCanvas'),

      btnRecord: doc.getElementById('btnRecord'),
      btnFinishRecord: doc.getElementById('btnFinishRecord'),
      btnCancelRecord: doc.getElementById('btnCancelRecord'),
      btnStopDirect: doc.getElementById('btnStopDirect'),

      btnToggleTextFallback: doc.getElementById('btnToggleTextFallback'),
      textFallbackBox: doc.getElementById('textFallbackBox'),
      textFallbackForm: doc.getElementById('textFallbackForm'),
      fallbackTextInput: doc.getElementById('fallbackTextInput'),
      btnSendFallbackText: doc.getElementById('btnSendFallbackText'),

      proposalMetaText: doc.getElementById('proposalMetaText'),
      proposalSummaryBox: doc.getElementById('proposalSummaryBox'),
      proposalTranscriptText: doc.getElementById('proposalTranscriptText'),
      proposalCommandText: doc.getElementById('proposalCommandText'),
      proposalDurationBadge: doc.getElementById('proposalDurationBadge'),
      proposalRejectionText: doc.getElementById('proposalRejectionText'),
      proposalJsonPre: doc.getElementById('proposalJsonPre'),
      btnConfirmProposal: doc.getElementById('btnConfirmProposal'),
      btnCancelProposal: doc.getElementById('btnCancelProposal'),

      lastLatencyText: doc.getElementById('lastLatencyText'),
      stage1: doc.getElementById('stage1'),
      stage1Text: doc.getElementById('stage1Text'),
      stage2: doc.getElementById('stage2'),
      stage2Text: doc.getElementById('stage2Text'),
      stage3: doc.getElementById('stage3'),
      stage3Text: doc.getElementById('stage3Text'),
      stage4: doc.getElementById('stage4'),
      stage4Text: doc.getElementById('stage4Text'),

      sessionStatusBadge: doc.getElementById('sessionStatusBadge'),
      loginForm: doc.getElementById('loginForm'),
      loginEmail: doc.getElementById('loginEmail'),
      loginPassword: doc.getElementById('loginPassword'),
      btnLoginSubmit: doc.getElementById('btnLoginSubmit'),
      btnLogout: doc.getElementById('btnLogout'),
      loginFeedbackText: doc.getElementById('loginFeedbackText'),

      vehicleSelect: doc.getElementById('vehicleSelect'),
      btnWsConnect: doc.getElementById('btnWsConnect'),
      btnWsDisconnect: doc.getElementById('btnWsDisconnect'),
      wsMaskedUrlText: doc.getElementById('wsMaskedUrlText'),

      voiceApiUrlInput: doc.getElementById('voiceApiUrlInput'),
      btnPresetLocalVoice: doc.getElementById('btnPresetLocalVoice'),
      btnPresetProdVoice: doc.getElementById('btnPresetProdVoice'),
      btnSaveVoiceUrl: doc.getElementById('btnSaveVoiceUrl'),
      btnRefreshHealth: doc.getElementById('btnRefreshHealth'),

      catalogTableBody: doc.getElementById('catalogTableBody'),
      consoleOutput: doc.getElementById('consoleOutput'),
      btnClearConsole: doc.getElementById('btnClearConsole'),
    };

    this._maxConsoleEntries = 120;
    this._continuousMode = true;
    this.drawWaveform(null, 0);
  }

  setExecutionOptions({ autoExecute, continuousMode }) {
    this._continuousMode = Boolean(continuousMode);
    if (this.el.chkAutoExecute) {
      this.el.chkAutoExecute.checked = Boolean(autoExecute);
    }
    if (this.el.chkContinuousMode) {
      this.el.chkContinuousMode.checked = Boolean(continuousMode);
    }
  }

  setStatusPill(pillKey, { text, level = 'neutral' }) {
    const map = {
      ia: [this.el.pillIa, this.el.pillIaText],
      api: [this.el.pillApi, this.el.pillApiText],
      wss: [this.el.pillWss, this.el.pillWssText],
      rds: [this.el.pillRds, this.el.pillRdsText],
    };
    const pair = map[pillKey];
    if (!pair) return;
    const [pillNode, textNode] = pair;
    pillNode.dataset.level = level;
    textNode.textContent = String(text ?? '');
  }

  setMode(mode) {
    const isReal = mode === MODES.REAL;
    this.el.btnModeLocal.classList.toggle('active', !isReal);
    this.el.btnModeLocal.setAttribute('aria-pressed', String(!isReal));
    this.el.btnModeReal.classList.toggle('active', isReal);
    this.el.btnModeReal.setAttribute('aria-pressed', String(isReal));
    this.el.modeHintText.textContent = isReal
      ? 'Modo REAL activo: tras confirmar envía POST a AWS y escucha evento WSS.'
      : 'Modo LOCAL activo: simulación segura sin enviar POST real a AWS.';
  }

  setProvider(provider) {
    const isGroq = provider === PROVIDERS.GROQ;
    this.el.btnProviderGemini.classList.toggle('active', !isGroq);
    this.el.btnProviderGemini.setAttribute('aria-pressed', String(!isGroq));
    this.el.btnProviderGroq.classList.toggle('active', isGroq);
    this.el.btnProviderGroq.setAttribute('aria-pressed', String(isGroq));
  }

  setVoiceApiUrlInput(url) {
    this.el.voiceApiUrlInput.value = String(url || '');
  }

  setActiveVehicleHeader(vehicleId, vehicleName, modelCode) {
    const cleanName = vehicleName || 'Grúa RC IoT';
    const cleanModel = modelCode ? ` (${modelCode})` : '';
    this.el.activeVehicleHeader.textContent = `Unidad #${vehicleId} · ${cleanName}${cleanModel}`;
  }

  setSessionInfo({ authenticated, user, feedback = '' }) {
    if (authenticated && user) {
      const label = user.correo || user.nombre || 'Autenticado';
      this.el.sessionStatusBadge.textContent = user.rol ? `${user.rol}` : 'Activa';
      this.el.sessionStatusBadge.className = 'badge text-bg-success';
      this.el.btnLogout.disabled = false;
      this.el.loginFeedbackText.textContent = feedback || `Sesión activa: ${label}`;
    } else {
      this.el.sessionStatusBadge.textContent = 'Sin sesión';
      this.el.sessionStatusBadge.className = 'badge text-bg-secondary';
      this.el.btnLogout.disabled = true;
      this.el.loginFeedbackText.textContent = feedback || 'Inicia sesión con tu cuenta de la API AWS.';
    }
  }

  setWsMaskedUrl(text) {
    this.el.wsMaskedUrlText.textContent = text || 'Canal WSS inactivo';
  }

  setAudioStatus(label) {
    this.el.audioStatusLabel.textContent = String(label || '');
  }

  setRecordProgress(elapsedSeconds, maxSeconds = 8) {
    const clamped = Math.max(0, Math.min(maxSeconds, Number(elapsedSeconds) || 0));
    this.el.recordTimerText.textContent = `${clamped.toFixed(1)}s / ${maxSeconds.toFixed(1)}s`;
    const pct = Math.round((clamped / maxSeconds) * 100);
    this.el.recordProgressBar.style.width = `${pct}%`;
  }

  showTextFallback(visible, reasonMessage = '') {
    this.el.textFallbackBox.classList.toggle('d-none', !visible);
    this.el.btnToggleTextFallback.setAttribute('aria-expanded', String(Boolean(visible)));
    if (reasonMessage) {
      this.setAudioStatus(reasonMessage);
    }
  }

  renderState(snapshot) {
    const { state, proposal, activeMovement, lastError } = snapshot;
    this.el.fsmStateBadge.dataset.state = state;
    this.el.fsmStateBadge.textContent = state;

    const isRecording = state === CONTROLLER_STATES.GRABANDO;
    const isInterpreting = state === CONTROLLER_STATES.INTERPRETANDO;
    const isProposal = state === CONTROLLER_STATES.PROPUESTA && Boolean(proposal);
    const isConfirmed = state === CONTROLLER_STATES.CONFIRMADO || Boolean(activeMovement);
    const allowVoiceWhileMoving = Boolean(snapshot.continuousMode && activeMovement);

    this.el.btnRecord.disabled = isRecording || isInterpreting || (isConfirmed && !allowVoiceWhileMoving);
    this.el.btnFinishRecord.disabled = !isRecording;
    this.el.btnCancelRecord.disabled = !(isRecording || isInterpreting);
    this.el.btnSendFallbackText.disabled = isRecording || isInterpreting || (isConfirmed && !allowVoiceWhileMoving);

    this.el.btnConfirmProposal.disabled = !isProposal;
    this.el.btnCancelProposal.disabled = !isProposal;

    if (isInterpreting) {
      this.setAudioStatus('Consultando servicio auxiliar IA...');
    } else if (isConfirmed && activeMovement) {
      this.setAudioStatus(
        snapshot.continuousMode
          ? `En movimiento continuo: ${activeMovement.codigo} · ${activeMovement.nombre} (di "Detener" o pulsa DETENER 12)`
          : `Ejecutando pulso ${activeMovement.codigo} · ${activeMovement.nombre}...`,
      );
    } else if (!isRecording && lastError) {
      this.setAudioStatus(lastError);
    } else if (!isRecording && state === CONTROLLER_STATES.DESARMADO) {
      this.setAudioStatus('Micrófono en espera');
    }
  }

  renderProposalCard({ proposal = null, rawJson = null, rejectedReason = '', provider = '', latencyMs = null, continuousMode = this._continuousMode }) {
    if (latencyMs !== null && Number.isFinite(latencyMs)) {
      this.el.lastLatencyText.textContent = `Latencia IA: ${latencyMs} ms`;
    }

    if (proposal && proposal.valido) {
      this.el.proposalSummaryBox.dataset.valid = 'true';
      this.el.proposalMetaText.textContent = `Propuesta #${proposal.proposalId} · ${String(proposal.proveedor || provider).toUpperCase()}`;
      this.el.proposalTranscriptText.textContent = `"${proposal.transcripcion}"`;
      this.el.proposalCommandText.textContent = `${proposal.codigo} · ${proposal.nombre_comando}`;
      this.el.proposalDurationBadge.textContent =
        continuousMode && proposal.permite_temporizado ? 'Continuo (hasta DETENER)' : `${proposal.duracion_ms} ms`;
      this.el.proposalDurationBadge.className = 'badge text-bg-warning';
      this.el.proposalRejectionText.classList.add('d-none');
      this.el.proposalRejectionText.textContent = '';
    } else if (rejectedReason) {
      this.el.proposalSummaryBox.dataset.valid = 'false';
      this.el.proposalMetaText.textContent = provider ? `Rechazada · ${provider.toUpperCase()}` : 'Rechazada sin disparo';
      this.el.proposalTranscriptText.textContent = rawJson?.transcripcion ? `"${rawJson.transcripcion}"` : '(sin comando válido)';
      this.el.proposalCommandText.textContent = 'Ningún comando habilitado';
      this.el.proposalDurationBadge.textContent = '0 ms';
      this.el.proposalDurationBadge.className = 'badge text-bg-danger';
      this.el.proposalRejectionText.classList.remove('d-none');
      this.el.proposalRejectionText.textContent = rejectedReason;
    } else {
      this.el.proposalSummaryBox.dataset.valid = 'neutral';
      this.el.proposalMetaText.textContent = 'Sin propuesta activa';
      this.el.proposalTranscriptText.textContent = '—';
      this.el.proposalCommandText.textContent = 'Esperando instrucción...';
      this.el.proposalDurationBadge.textContent = '—';
      this.el.proposalDurationBadge.className = 'badge text-bg-secondary';
      this.el.proposalRejectionText.classList.add('d-none');
      this.el.proposalRejectionText.textContent = '';
    }

    const previewObject = rawJson || (proposal ? {
      valido: proposal.valido,
      transcripcion: proposal.transcripcion,
      codigo: proposal.codigo,
      nombre_comando: proposal.nombre_comando,
      duracion_ms: proposal.duracion_ms,
      proveedor: proposal.proveedor,
      latencia_ms: proposal.latencia_ms,
    } : { estado: 'esperando_audio' });

    this.el.proposalJsonPre.textContent = JSON.stringify(previewObject, null, 2);
  }

  setPipelineStages({ s1, s2, s3, s4 }) {
    const entries = [
      [this.el.stage1, this.el.stage1Text, s1],
      [this.el.stage2, this.el.stage2Text, s2],
      [this.el.stage3, this.el.stage3Text, s3],
      [this.el.stage4, this.el.stage4Text, s4],
    ];
    for (const [box, label, info] of entries) {
      if (!info) continue;
      box.dataset.stage = info.state || 'idle';
      label.textContent = String(info.text || '');
    }
  }

  resetPipeline() {
    this.setPipelineStages({
      s1: { state: 'idle', text: 'Pendiente' },
      s2: { state: 'idle', text: 'Pendiente' },
      s3: { state: 'idle', text: 'Sin envío' },
      s4: { state: 'idle', text: 'Sin evento' },
    });
  }

  renderVehicleOptions(vehicles, selectedId) {
    const select = this.el.vehicleSelect;
    while (select.firstChild) {
      select.removeChild(select.firstChild);
    }

    const list = Array.isArray(vehicles) && vehicles.length > 0
      ? vehicles
      : [{ id_vehiculo: 1, nombre: 'Grúa RC IoT', codigo_modelo: 'MOD-GRUA-12F' }];

    for (const vehicle of list) {
      const id = Number(vehicle.id_vehiculo ?? vehicle.id ?? 1);
      const name = String(vehicle.nombre || `Vehículo #${id}`);
      const model = vehicle.codigo_modelo || vehicle.modelo || '';
      const option = this._doc.createElement('option');
      option.value = String(id);
      option.textContent = model ? `#${id} · ${name} (${model})` : `#${id} · ${name}`;
      if (id === Number(selectedId)) {
        option.selected = true;
      }
      select.appendChild(option);
    }
  }

  renderCatalogTable(catalog) {
    const tbody = this.el.catalogTableBody;
    while (tbody.firstChild) {
      tbody.removeChild(tbody.firstChild);
    }

    for (const item of catalog || []) {
      const tr = this._doc.createElement('tr');

      const tdCode = this._doc.createElement('td');
      const badge = this._doc.createElement('span');
      badge.className = item.codigo_fisico === 12 ? 'badge text-bg-danger' : 'badge text-bg-secondary';
      badge.textContent = String(item.codigo_fisico);
      tdCode.appendChild(badge);

      const tdName = this._doc.createElement('td');
      tdName.textContent = String(item.nombre || '');

      const tdPhrase = this._doc.createElement('td');
      tdPhrase.className = 'text-secondary';
      tdPhrase.textContent = String(item.ejemplo || '');

      tr.appendChild(tdCode);
      tr.appendChild(tdName);
      tr.appendChild(tdPhrase);
      tbody.appendChild(tr);
    }
  }

  appendConsole({ level = 'info', source = 'APP', message = '', latencyMs = null, eventoId = null }) {
    const container = this.el.consoleOutput;
    const row = this._doc.createElement('div');
    row.className = 'console-entry';
    row.dataset.level = level;

    const parts = [`[${formatClock()}]`, `[${source}]`, String(message)];
    if (latencyMs !== null && Number.isFinite(Number(latencyMs))) {
      parts.push(`(${Math.round(Number(latencyMs))} ms)`);
    }
    if (eventoId) {
      parts.push(`evento_id=${eventoId}`);
    }

    row.textContent = parts.join(' ');
    container.prepend(row);

    while (container.childElementCount > this._maxConsoleEntries) {
      container.removeChild(container.lastElementChild);
    }
  }

  clearConsole() {
    while (this.el.consoleOutput.firstChild) {
      this.el.consoleOutput.removeChild(this.el.consoleOutput.firstChild);
    }
  }

  drawWaveform(timeDomainData, rms = 0) {
    const canvas = this.el.waveformCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cssWidth = canvas.clientWidth || 320;
    const cssHeight = canvas.clientHeight || 76;
    if (canvas.width !== Math.round(cssWidth * dpr) || canvas.height !== Math.round(cssHeight * dpr)) {
      canvas.width = Math.round(cssWidth * dpr);
      canvas.height = Math.round(cssHeight * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    // Línea base de referencia
    const midY = cssHeight / 2;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(cssWidth, midY);
    ctx.stroke();

    if (!timeDomainData || timeDomainData.length === 0) {
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(cssWidth, midY);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const activeColor = rms > 0.14 ? '#22c55e' : '#38bdf8';
    ctx.strokeStyle = activeColor;
    ctx.lineWidth = 2.2;
    ctx.beginPath();

    const sliceWidth = cssWidth / timeDomainData.length;
    let x = 0;
    for (let i = 0; i < timeDomainData.length; i += 1) {
      const v = timeDomainData[i] / 128.0;
      const y = (v * cssHeight) / 2;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
      x += sliceWidth;
    }
    ctx.lineTo(cssWidth, midY);
    ctx.stroke();
    ctx.restore();
  }
}
