import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTROLLER_STATES, VoiceCommandController } from '../../frontend/js/command-controller.js';
import { MODES, REAL_MOD_GRUA_12F_CATALOG, normalizeVoiceBaseUrl } from '../../frontend/js/config.js';
import {
  OperatorWsClient,
  buildOperatorWsUrl,
  maskWsTokenUrl,
  parseJwtPayload,
  validateJwtForWs,
} from '../../frontend/js/ws-client.js';

function createFakeTimers() {
  let seq = 0;
  const scheduled = new Map();
  return {
    setTimer(fn, ms) {
      seq += 1;
      const id = seq;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      scheduled.delete(id);
    },
    async flushAll() {
      const entries = Array.from(scheduled.entries());
      scheduled.clear();
      for (const [, item] of entries) {
        await item.fn();
      }
    },
    get pendingCount() {
      return scheduled.size;
    },
  };
}

test('FSM completa: DESARMADO -> GRABANDO -> INTERPRETANDO -> PROPUESTA -> CONFIRMADO -> pulso + 12 DETENER', async () => {
  const executed = [];
  const states = [];
  const timers = createFakeTimers();

  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    executeCommand: async (cmd) => {
      executed.push(cmd);
      return { ok: true };
    },
    onStateChange: (snap) => states.push(snap.state),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);

  assert.equal(controller.beginRecording().ok, true);
  assert.equal(controller.state, CONTROLLER_STATES.GRABANDO);

  assert.equal(controller.beginInterpreting().ok, true);
  assert.equal(controller.state, CONTROLLER_STATES.INTERPRETANDO);

  const received = controller.receiveProposal({
    valido: true,
    transcripcion: 'Avanza',
    codigo: 1,
    duracion_ms: 700,
    proveedor: 'gemini',
    latencia_ms: 210,
  });
  assert.equal(received.accepted, true);
  assert.equal(controller.state, CONTROLLER_STATES.PROPUESTA);
  // Nunca dispara antes de confirmación explícita
  assert.equal(executed.length, 0);

  const confirmed = await controller.confirmProposal(received.proposal.proposalId);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.autoStopScheduled, true);
  assert.equal(controller.state, CONTROLLER_STATES.CONFIRMADO);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].codigoFisico, 1);
  assert.equal(timers.pendingCount, 1);

  // Bloquea iniciar otro movimiento mientras el pulso está activo
  assert.equal(controller.beginRecording().ok, false);

  // Al vencer el pulso (700 ms), emite 12 · DETENER automáticamente y desarma
  await timers.flushAll();
  assert.equal(executed.length, 2);
  assert.equal(executed[1].codigoFisico, 12);
  assert.equal(executed[1].esEmergencia, true);
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.deepEqual(states.slice(0, 4), [
    CONTROLLER_STATES.GRABANDO,
    CONTROLLER_STATES.INTERPRETANDO,
    CONTROLLER_STATES.PROPUESTA,
    CONTROLLER_STATES.CONFIRMADO,
  ]);
});

test('Rechazo de propuestas inválidas sin ningún disparo', async () => {
  const executed = [];
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    executeCommand: async (cmd) => executed.push(cmd),
  });

  const invalidCases = [
    { valido: false, transcripcion: 'No avances', codigo: null, duracion_ms: 0, motivo_rechazo: 'Negación' },
    { valido: true, transcripcion: 'Salta', codigo: 99, duracion_ms: 700 },
    { valido: true, transcripcion: 'Avanza', codigo: 1, duracion_ms: 1500 },
    { valido: true, transcripcion: 'Avanza', codigo: 1, duracion_ms: 200 },
    { valido: true, transcripcion: '', codigo: 1, duracion_ms: 700 },
    { valido: true, transcripcion: 'Avanza', codigo: '1', duracion_ms: 700 },
  ];

  for (const payload of invalidCases) {
    assert.equal(controller.beginRecording().ok, true);
    assert.equal(controller.beginInterpreting().ok, true);
    const res = controller.receiveProposal(payload);
    assert.equal(res.accepted, false);
    assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
    assert.equal(controller.currentProposal, null);
  }

  // Intentar confirmar sin propuesta vigente falla y no ejecuta nada
  const confirmAttempt = await controller.confirmProposal(1);
  assert.equal(confirmAttempt.ok, false);
  assert.equal(executed.length, 0);
});

test('DETENER (12) directo sin IA desde estado PROPUESTA y CONFIRMADO', async () => {
  const executed = [];
  const timers = createFakeTimers();
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    executeCommand: async (cmd) => executed.push(cmd),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  controller.beginRecording();
  controller.beginInterpreting();
  const prop = controller.receiveProposal({
    valido: true,
    transcripcion: 'Sube la pala',
    codigo: 5,
    duracion_ms: 900,
    proveedor: 'groq',
  });
  await controller.confirmProposal(prop.proposal.proposalId);
  assert.equal(timers.pendingCount, 1);

  const stopRes = await controller.stopImmediate('Paro de emergencia');
  assert.equal(stopRes.ok, true);
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.equal(timers.pendingCount, 0);
  assert.equal(executed.at(-1).codigoFisico, 12);
  assert.equal(executed.at(-1).reason, 'DIRECT_EMERGENCY_STOP');
});

test('Desarme ante pérdida WSS en modo REAL sin reenvío automático al reconectar', async () => {
  const executed = [];
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.REAL,
    executeCommand: async (cmd) => executed.push(cmd),
  });

  controller.setAuthStatus(true);
  controller.setWsStatus(true);
  controller.beginRecording();
  controller.beginInterpreting();
  const prop = controller.receiveProposal({
    valido: true,
    transcripcion: 'Retrocede',
    codigo: 2,
    duracion_ms: 600,
    proveedor: 'gemini',
  });
  assert.equal(prop.accepted, true);
  assert.equal(controller.state, CONTROLLER_STATES.PROPUESTA);

  // Pérdida de WSS cancela propuesta y pasa a ERROR
  controller.setWsStatus(false);
  assert.equal(controller.state, CONTROLLER_STATES.ERROR);
  assert.equal(controller.currentProposal, null);

  // Al reconectar WSS NO reenvía nada automáticamente
  controller.setWsStatus(true);
  assert.equal(executed.length, 0);
  assert.equal(controller.currentProposal, null);
});

test('Desarme ante HTTP 429, fallo HTTP en confirmación, pantalla oculta y cambio de modo', async () => {
  const executed = [];
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    executeCommand: async (cmd) => {
      executed.push(cmd);
      if (cmd.codigoFisico === 3) {
        throw new Error('HTTP 500 fallo en API');
      }
      return { ok: true };
    },
  });

  // Caso 1: 429 en IA
  controller.beginRecording();
  controller.beginInterpreting();
  controller.handleSafetyInterrupt('QUOTA_429', 'Cuota gratuita agotada');
  assert.equal(controller.state, CONTROLLER_STATES.ERROR);
  assert.equal(controller.currentProposal, null);

  // Caso 2: Error HTTP al confirmar
  controller.beginRecording();
  controller.beginInterpreting();
  const p = controller.receiveProposal({
    valido: true,
    transcripcion: 'Gira a la derecha',
    codigo: 3,
    duracion_ms: 600,
    proveedor: 'gemini',
  });
  const failConfirm = await controller.confirmProposal(p.proposal.proposalId);
  assert.equal(failConfirm.ok, false);
  assert.equal(controller.state, CONTROLLER_STATES.ERROR);

  // Caso 3: Pantalla oculta (visibilitychange) cancela propuesta y desarma
  controller.beginRecording();
  controller.beginInterpreting();
  controller.receiveProposal({
    valido: true,
    transcripcion: 'Luces',
    codigo: 9,
    duracion_ms: 500,
    proveedor: 'groq',
  });
  controller.handleSafetyInterrupt('VISIBILITY_HIDDEN', 'Pestaña oculta');
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.equal(controller.currentProposal, null);

  // Caso 4: Cambio de modo cancela propuesta
  controller.beginRecording();
  controller.beginInterpreting();
  controller.receiveProposal({
    valido: true,
    transcripcion: 'Sonido',
    codigo: 10,
    duracion_ms: 500,
    proveedor: 'gemini',
  });
  controller.setMode(MODES.REAL);
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.equal(controller.currentProposal, null);
});

test('WSS URL usa /ws/vehiculo/{id}, nunca /ws/dispositivo y enmascara ?token=***', () => {
  const url = buildOperatorWsUrl('https://grua-abraham.duckdns.org', 1, 'eyJhbGciOiJIUzI1NiJ9.secret.sig');
  assert.match(url, /^wss:\/\/grua-abraham\.duckdns\.org\/ws\/vehiculo\/1\?token=/);
  assert.equal(url.includes('/ws/dispositivo/'), false);

  const masked = maskWsTokenUrl(url);
  assert.equal(masked, 'wss://grua-abraham.duckdns.org/ws/vehiculo/1?token=***');
  assert.equal(masked.includes('secret'), false);
});

test('normalizeVoiceBaseUrl soporta local 127.0.0.1:8001 y producción HTTPS /voice sin duplicar ruta', () => {
  assert.equal(normalizeVoiceBaseUrl('http://127.0.0.1:8001'), 'http://127.0.0.1:8001/voice');
  assert.equal(normalizeVoiceBaseUrl('http://127.0.0.1:8001/voice/'), 'http://127.0.0.1:8001/voice');
  assert.equal(normalizeVoiceBaseUrl('https://grua-abraham.duckdns.org/voice'), 'https://grua-abraham.duckdns.org/voice');
});

function makeTestJwt(payloadObj) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${header}.${payload}.test_signature`;
}

test('buildOperatorWsUrl limpia prefijo Bearer, espacios y evita barra extra o doble ?', () => {
  const jwt = makeTestJwt({ sub: '1', exp: 9999999999 });
  const url = buildOperatorWsUrl('https://grua-abraham.duckdns.org///', 1, `  Bearer ${jwt}  `);
  assert.equal(url, `wss://grua-abraham.duckdns.org/ws/vehiculo/1?token=${jwt}`);
  assert.equal(url.includes('/1/?'), false);
  assert.equal((url.match(/\?/g) || []).length, 1);
  assert.equal(maskWsTokenUrl(url), 'wss://grua-abraham.duckdns.org/ws/vehiculo/1?token=***');
});

test('validateJwtForWs y parseJwtPayload aceptan JWT vigente y rechazan expirado o malformado', () => {
  const nowMs = 1_700_000_000_000;
  const validJwt = makeTestJwt({ id_usuario: 1, exp: Math.floor(nowMs / 1000) + 600 });
  const expiredJwt = makeTestJwt({ id_usuario: 1, exp: Math.floor(nowMs / 1000) - 30 });

  assert.equal(parseJwtPayload(validJwt)?.id_usuario, 1);
  assert.equal(parseJwtPayload('invalido'), null);

  const ok = validateJwtForWs(`Bearer ${validJwt}`, nowMs);
  assert.equal(ok.valid, true);
  assert.equal(ok.expired, false);
  assert.equal(ok.token, validJwt);

  const exp = validateJwtForWs(expiredJwt, nowMs);
  assert.equal(exp.valid, false);
  assert.equal(exp.expired, true);

  const bad = validateJwtForWs('no-es-jwt', nowMs);
  assert.equal(bad.valid, false);
  assert.equal(bad.expired, false);
});

test('OperatorWsClient: no abre socket ni reintenta si el JWT expiró e invoca onAuthExpired', () => {
  const nowMs = 1_700_000_000_000;
  const expiredJwt = makeTestJwt({ sub: '1', exp: Math.floor(nowMs / 1000) - 60 });
  const socketsCreated = [];
  const statuses = [];
  let expiredReason = null;

  class MockWebSocket {
    constructor(...args) {
      socketsCreated.push(args);
    }
  }

  const client = new OperatorWsClient({
    apiBaseUrl: 'https://grua-abraham.duckdns.org',
    WebSocketImpl: MockWebSocket,
    now: () => nowMs,
    onStatusChange: (s) => statuses.push(s),
    onAuthExpired: (r) => {
      expiredReason = r;
    },
  });

  const started = client.connect(1, expiredJwt);
  assert.equal(started, false);
  assert.equal(socketsCreated.length, 0);
  assert.equal(statuses.at(-1).authExpired, true);
  assert.equal(statuses.at(-1).statusText, 'Sesión expirada');
  assert.ok(expiredReason);
});

test('OperatorWsClient: 1 solo argumento en new WebSocket, idempotencia en CONNECTING y sin reintentos en 4401/4403/4404', () => {
  const nowMs = 1_700_000_000_000;
  const validJwt = makeTestJwt({ sub: '1', exp: Math.floor(nowMs / 1000) + 1800 });
  const created = [];
  const statuses = [];
  let authExpiredCount = 0;

  class MockWebSocket {
    constructor(...args) {
      this.args = args;
      this.readyState = 0; // CONNECTING
      this.sent = [];
      created.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const client = new OperatorWsClient({
    apiBaseUrl: 'https://grua-abraham.duckdns.org',
    WebSocketImpl: MockWebSocket,
    heartbeatMs: 0,
    now: () => nowMs,
    onStatusChange: (s) => statuses.push(s),
    onAuthExpired: () => {
      authExpiredCount += 1;
    },
  });

  assert.equal(client.connect(1, validJwt), true);
  assert.equal(created.length, 1);
  // Estrictamente 1 argumento en new WebSocket(url)
  assert.equal(created[0].args.length, 1);

  // Llamada repetida mientras sigue CONNECTING al mismo vehículo+token no abre segundo socket
  assert.equal(client.connect(1, validJwt), true);
  assert.equal(created.length, 1);

  // Simular cierre inmediato del servidor con 4401, 4403 y 4404 (no debe reintentar)
  created[0].onclose({ code: 4401, reason: 'Token inválido.' });
  assert.equal(authExpiredCount, 1);
  assert.equal(statuses.at(-1).statusText, 'Sesión expirada');

  for (const nonRetryCode of [4403, 4404]) {
    const before = created.length;
    assert.equal(client.connect(1, validJwt), true);
    assert.equal(created.length, before + 1);
    created.at(-1).onclose({ code: nonRetryCode, reason: 'Rechazo' });
    assert.equal(statuses.at(-1).statusText, `Cerrado (${nonRetryCode})`);
  }

  client.disconnect({ silent: true });
});

test('Modo continuo: Avanza (1) sigue activo sin auto-stop hasta recibir Detener (12) por voz', async () => {
  const executed = [];
  const timers = createFakeTimers();

  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    continuousMode: true,
    autoExecute: true,
    executeCommand: async (cmd) => {
      executed.push(cmd);
      return { ok: true };
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // 1. Grabar e interpretar "Avanza" -> ejecuta sin timer auto-stop y queda CONFIRMADO
  assert.equal(controller.beginRecording().ok, true);
  assert.equal(controller.beginInterpreting().ok, true);
  const advanceProp = controller.receiveProposal({
    valido: true,
    transcripcion: 'Avanza',
    codigo: 1,
    duracion_ms: 700,
    proveedor: 'gemini',
  });
  assert.equal(advanceProp.accepted, true);

  const execAdvance = await controller.confirmProposal(advanceProp.proposal.proposalId);
  assert.equal(execAdvance.ok, true);
  assert.equal(execAdvance.autoStopScheduled, false);
  assert.equal(execAdvance.continuous, true);
  assert.equal(timers.pendingCount, 0);
  assert.equal(controller.state, CONTROLLER_STATES.CONFIRMADO);
  assert.equal(controller.activeMovement?.codigo, 1);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].codigoFisico, 1);

  // 2. Mientras avanza continuamente, puede grabar "Detener" por voz -> detiene y pasa a DESARMADO
  assert.equal(controller.beginRecording().ok, true);
  assert.equal(controller.beginInterpreting().ok, true);
  const stopProp = controller.receiveProposal({
    valido: true,
    transcripcion: 'Detener',
    codigo: 12,
    duracion_ms: 500,
    proveedor: 'gemini',
  });
  assert.equal(stopProp.accepted, true);

  const execStop = await controller.confirmProposal(stopProp.proposal.proposalId);
  assert.equal(execStop.ok, true);
  assert.equal(execStop.continuous, false);
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.equal(controller.activeMovement, null);
  assert.equal(executed.length, 2);
  assert.equal(executed[1].codigoFisico, 12);
  assert.equal(executed[1].esEmergencia, true);
});

test('Modo continuo: permite cambiar de movimiento (1 -> 2) y mantiene CONFIRMADO ante rechazo ambiguo', async () => {
  const executed = [];
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.LOCAL,
    continuousMode: true,
    autoExecute: true,
    executeCommand: async (cmd) => {
      executed.push(cmd);
      return { ok: true };
    },
  });

  controller.beginRecording();
  controller.beginInterpreting();
  const p1 = controller.receiveProposal({
    valido: true,
    transcripcion: 'Avanza',
    codigo: 1,
    duracion_ms: 700,
    proveedor: 'groq',
  });
  await controller.confirmProposal(p1.proposal.proposalId);
  assert.equal(controller.activeMovement?.codigo, 1);

  // Frase ambigua mientras avanza: rechaza sin disparo y mantiene CONFIRMADO con Avanza activo
  assert.equal(controller.beginRecording().ok, true);
  assert.equal(controller.beginInterpreting().ok, true);
  const rejected = controller.receiveProposal({
    valido: false,
    transcripcion: 'Gira',
    codigo: null,
    duracion_ms: 0,
    motivo_rechazo: 'Falta dirección',
  });
  assert.equal(rejected.accepted, false);
  assert.equal(controller.state, CONTROLLER_STATES.CONFIRMADO);
  assert.equal(controller.activeMovement?.codigo, 1);
  assert.equal(executed.length, 1);

  // Cambio directo de movimiento continuo: 1 Avanzar -> 2 Retroceder
  assert.equal(controller.beginRecording().ok, true);
  assert.equal(controller.beginInterpreting().ok, true);
  const p2 = controller.receiveProposal({
    valido: true,
    transcripcion: 'Retrocede',
    codigo: 2,
    duracion_ms: 700,
    proveedor: 'groq',
  });
  const exec2 = await controller.confirmProposal(p2.proposal.proposalId);
  assert.equal(exec2.ok, true);
  assert.equal(controller.state, CONTROLLER_STATES.CONFIRMADO);
  assert.equal(controller.activeMovement?.codigo, 2);
  assert.equal(executed.length, 2);
  assert.equal(executed[1].codigoFisico, 2);
});

test('Modo continuo: VISIBILITY_HIDDEN y WSS_LOST envían 12 · DETENER automático y desarman', async () => {
  const executed = [];
  const controller = new VoiceCommandController({
    catalog: REAL_MOD_GRUA_12F_CATALOG,
    mode: MODES.REAL,
    continuousMode: true,
    autoExecute: true,
    executeCommand: async (cmd) => {
      executed.push(cmd);
      return { ok: true };
    },
  });

  controller.setAuthStatus(true);
  controller.setWsStatus(true);

  controller.beginRecording();
  controller.beginInterpreting();
  const p1 = controller.receiveProposal({
    valido: true,
    transcripcion: 'Avanza',
    codigo: 1,
    duracion_ms: 700,
    proveedor: 'gemini',
  });
  await controller.confirmProposal(p1.proposal.proposalId);
  assert.equal(controller.activeMovement?.codigo, 1);

  // Pérdida de visibilidad envía 12 · DETENER y desarma
  controller.handleSafetyInterrupt('VISIBILITY_HIDDEN', 'Pestaña oculta');
  assert.equal(controller.state, CONTROLLER_STATES.DESARMADO);
  assert.equal(controller.activeMovement, null);
  assert.equal(executed.at(-1).codigoFisico, 12);

  // Nuevo movimiento continuo + pérdida WSS en modo REAL envía 12 · DETENER y pasa a ERROR
  controller.beginRecording();
  controller.beginInterpreting();
  const p2 = controller.receiveProposal({
    valido: true,
    transcripcion: 'Retrocede',
    codigo: 2,
    duracion_ms: 700,
    proveedor: 'gemini',
  });
  await controller.confirmProposal(p2.proposal.proposalId);
  controller.setWsStatus(false);
  assert.equal(controller.state, CONTROLLER_STATES.ERROR);
  assert.equal(controller.activeMovement, null);
  assert.equal(executed.at(-1).codigoFisico, 12);
});
