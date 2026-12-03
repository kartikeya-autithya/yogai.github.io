import test from 'node:test';
import assert from 'node:assert/strict';
import { createContinuousMount } from '../tracker/continuous-mount.mjs';

const settle = () => new Promise((r) => setTimeout(r, 5));

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

function landmarksAt(cx, cy) {
  return Array.from({ length: 33 }, (_, i) => ({
    x: Math.min(1, Math.max(0, cx + ((i % 6) - 2.5) * 0.03)),
    y: Math.min(1, Math.max(0, cy + (Math.floor(i / 6) - 2) * 0.05)),
    visibility: 0.95,
  }));
}

// A stand-in for the Arduino: answers the protocol and records every line it receives.
function makeRig({ banner = 'READY,YOGAI-CR,1', identifyReply = 'READY,YOGAI-CR,1', answerIdentify = true, positional = false, failWrites = false, hangWrites = false, rxTimeoutMs } = {}) {
  const log = [];
  let callbacks = null;
  let clock = 1000;
  const transport = {
    connected: false,
    async connect() { transport.connected = true; if (banner) callbacks.onLine(banner); return true; },
    async disconnect() { transport.connected = false; },
    async sendRaw(text) {
      if (failWrites) throw new Error('USB write failed');
      if (hangWrites && hangWrites()) return new Promise(() => {});
      log.push(text.trimEnd());
      const body = text.split('*')[0];
      const [cmd, seq] = body.split(',');
      const reply = (line) => setTimeout(() => callbacks.onLine(line), 0);
      if (cmd === 'I') { if (positional) reply('ERR'); else if (answerIdentify) reply(identifyReply); }
      else if (['A', 'D', 'N', 'M', 'P', 'W'].includes(cmd)) reply(`OK,${seq}`);
      return text;
    },
  };
  const events = [];
  const messages = [];
  const mount = createContinuousMount({
    storage: memoryStorage(),
    now: () => clock,
    autoLoop: false,
    handshakeTimeoutMs: 20,
    requestTimeoutMs: 200,
    writeTimeoutMs: 30,
    ...(rxTimeoutMs !== undefined ? { rxTimeoutMs } : { rxTimeoutMs: 0 }),
    onEvent: (e) => events.push(e),
    onStatus: (m, k) => messages.push([m, k]),
    transportFactory: (_kind, cb) => { callbacks = cb; return transport; },
  });
  return {
    mount, transport, log, events, messages,
    lines: (c) => log.filter((l) => l.startsWith(`${c},`) || l === c || l.startsWith(`${c}*`)),
    velocities: () => log.filter((l) => l.startsWith('V,')).map((l) => l.split('*')[0].split(',').slice(2).map(Number)),
    advance: async (ms) => { clock += ms; await mount.tick(); },
    emitLine: (line) => callbacks.onLine(line),
    loseUsb: (e) => callbacks.onDisconnect(e),
  };
}

async function readyRig(opts, connectOpts) {
  const rig = makeRig(opts);
  await rig.mount.connect('web-usb', connectOpts);
  await rig.mount.arm();
  rig.log.length = 0;
  return rig;
}

test('connect: handshake succeeds and calibration is uploaded, servos start disarmed', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  const s = rig.mount.getState();
  assert.equal(s.connected, true);
  assert.equal(s.handshakeOk, true);
  assert.equal(s.armed, false);
  assert.equal(rig.lines('N').length, 1);
  assert.equal(rig.lines('M').length, 4);
  assert.equal(rig.lines('P').length, 5);
  assert.equal(rig.velocities().length, 0, 'no speed command before arming');
});

test('positional firmware is rejected with a clear message', async () => {
  const rig = makeRig({ banner: 'READY' });
  await assert.rejects(() => rig.mount.connect('web-usb'), /positional servo firmware/);
  assert.equal(rig.mount.isConnected(), false);
  assert.equal(rig.transport.connected, false);
});

test('positional firmware that only answers ERR is also rejected', async () => {
  const rig = makeRig({ banner: null, positional: true });
  await assert.rejects(() => rig.mount.connect('web-usb'), /positional servo firmware/);
});

test('no firmware answer is reported', async () => {
  const rig = makeRig({ banner: null, answerIdentify: false });
  await assert.rejects(() => rig.mount.connect('web-usb'), /No YOGAI-CR firmware/);
  assert.equal(rig.mount.isConnected(), false);
});

test('a firmware version mismatch is rejected', async () => {
  const rig = makeRig({ banner: 'READY,YOGAI-CR,9', identifyReply: 'READY,YOGAI-CR,9' });
  await assert.rejects(() => rig.mount.connect('web-usb'), /does not match/);
});

test('tracking and manual control are refused until the servos are armed', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  assert.throws(() => rig.mount.startTracking(), /Arm the servos/);
  assert.equal(rig.mount.jog('yaw', 1), false);
  await rig.advance(50);
  assert.equal(rig.velocities().length, 0);
});

test('arming sends A and then a zero-speed heartbeat on every tick', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  assert.equal(rig.lines('A').length, 1);
  for (let i = 0; i < 4; i += 1) await rig.advance(50);
  // one zero-speed V queued directly behind Arm, then one per tick
  assert.deepEqual(rig.velocities(), [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
});

test('tracking turns a person right of centre into a ramped positive yaw speed', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  for (let i = 0; i < 12; i += 1) {
    rig.mount.updateFromLandmarks(landmarksAt(0.85, 0.5), 1000 + i * 50);
    await rig.advance(50);
  }
  const v = rig.velocities();
  assert.ok(v[0][0] > 0 && v[0][0] < v.at(-1)[0], 'ramps up instead of jumping');
  assert.ok(v.at(-1)[0] > 0);
  assert.equal(v.at(-1)[1], 0);
  assert.equal(rig.mount.getState().trackStatus, 'TRACKING');
});

test('yaw direction setting reverses the commanded sign', async () => {
  const rig = await readyRig();
  rig.mount.setSettings({ yawDirection: -1 });
  rig.mount.startTracking();
  for (let i = 0; i < 10; i += 1) { rig.mount.updateFromLandmarks(landmarksAt(0.85, 0.5), 1000 + i * 50); await rig.advance(50); }
  assert.ok(rig.velocities().at(-1)[0] < 0);
});

test('person lost: speeds ramp to zero and the heartbeat keeps going', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  for (let i = 0; i < 12; i += 1) { rig.mount.updateFromLandmarks(landmarksAt(0.85, 0.5), 1000 + i * 50); await rig.advance(50); }
  assert.ok(rig.velocities().at(-1)[0] > 0);
  rig.log.length = 0;
  for (let i = 0; i < 16; i += 1) await rig.advance(50);
  const v = rig.velocities();
  assert.ok(v.length >= 16, 'commands keep flowing so the firmware watchdog stays fed');
  assert.deepEqual(v.at(-1), [0, 0]);
  assert.equal(rig.mount.getState().trackStatus, 'NO PERSON');
});

test('a centred person produces no motion', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  for (let i = 0; i < 6; i += 1) { rig.mount.updateFromLandmarks(landmarksAt(0.5, 0.5), 1000 + i * 50); await rig.advance(50); }
  assert.ok(rig.velocities().every(([y, t]) => y === 0 && t === 0));
  assert.equal(rig.mount.getState().trackStatus, 'CENTRED');
});

test('stopTracking sends zero speed immediately, without waiting for a tick', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  for (let i = 0; i < 8; i += 1) { rig.mount.updateFromLandmarks(landmarksAt(0.9, 0.5), 1000 + i * 50); await rig.advance(50); }
  rig.log.length = 0;
  rig.mount.stopTracking();
  await settle();
  assert.deepEqual(rig.velocities(), [[0, 0]]);
  assert.equal(rig.mount.isTracking(), false);
  assert.equal(rig.mount.isArmed(), true);
});

test('emergency stop sends X twice, disarms, latches and stops all further commands', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  for (let i = 0; i < 8; i += 1) { rig.mount.updateFromLandmarks(landmarksAt(0.9, 0.5), 1000 + i * 50); await rig.advance(50); }
  rig.log.length = 0;
  await rig.mount.emergencyStop('Test stop.');
  assert.equal(rig.log.filter((l) => l.startsWith('X')).length, 2);
  const s = rig.mount.getState();
  assert.deepEqual([s.armed, s.latched, s.tracking, s.speeds[0], s.speeds[1]], [false, true, false, 0, 0]);
  rig.log.length = 0;
  await rig.advance(50);
  assert.equal(rig.velocities().length, 0, 'no speed command after an emergency stop');
  await rig.mount.arm();
  assert.equal(rig.mount.getState().latched, false, 'arming clears the latch');
});

test('the firmware watchdog event stops everything locally', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  rig.emitLine('EV,WATCHDOG');
  const s = rig.mount.getState();
  assert.deepEqual([s.armed, s.latched, s.tracking], [false, true, false]);
  assert.ok(rig.events.some((e) => e.type === 'watchdog'));
});

test('a firmware status line saying disarmed stops tracking', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  rig.emitLine('ST,0,1,1500,1500,0');
  assert.equal(rig.mount.isTracking(), false);
  assert.equal(rig.mount.isArmed(), false);
});

test('USB loss stops tracking and the control loop', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  rig.transport.connected = false;
  rig.loseUsb(new Error('cable unplugged'));
  const s = rig.mount.getState();
  assert.deepEqual([s.connected, s.armed, s.tracking], [false, false, false]);
  assert.ok(rig.events.some((e) => e.type === 'usb-lost'));
  rig.log.length = 0;
  await rig.advance(50);
  assert.equal(rig.log.length, 0);
});

test('a failed speed write stops everything', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  rig.mount.startTracking();
  rig.transport.sendRaw = async () => { throw new Error('USB write failed'); };
  await rig.advance(50);
  assert.equal(rig.mount.isArmed(), false);
  assert.equal(rig.mount.isTracking(), false);
});

test('manual jog moves while held and stops when the hold expires', async () => {
  const rig = await readyRig();
  assert.equal(rig.mount.jog('yaw', 1), true);
  for (let i = 0; i < 4; i += 1) await rig.advance(50);
  assert.ok(rig.velocities().at(-1)[0] > 0);
  for (let i = 0; i < 20; i += 1) await rig.advance(50);
  assert.deepEqual(rig.velocities().at(-1), [0, 0], 'no refresh means the jog ends by itself');
});

test('manual jog is refused while tracking', async () => {
  const rig = await readyRig();
  rig.mount.startTracking();
  assert.equal(rig.mount.jog('tilt', 1), false);
});

test('soft limits stop a held jog once the estimate reaches the limit', async () => {
  const rig = await readyRig();
  rig.mount.setSettings({ softLimitYawDeg: 5, manualSpeedPct: 100 });
  for (let i = 0; i < 60; i += 1) { rig.mount.jog('yaw', 1); await rig.advance(50); }
  const est = rig.mount.getState().estimate.yaw;
  assert.ok(est >= 5 && est < 15, `estimate ${est} should stop near the 5 degree limit`);
  assert.deepEqual(rig.velocities().at(-1), [0, 0]);
});

test('disarm sends D, stops the loop and clears speeds', async () => {
  const rig = await readyRig();
  await rig.mount.disarm('Practice ended.');
  assert.equal(rig.lines('D').length, 1);
  assert.equal(rig.mount.isArmed(), false);
  rig.log.length = 0;
  await rig.advance(50);
  assert.equal(rig.velocities().length, 0);
});

test('saving to the Arduino needs the servos disarmed', async () => {
  const rig = await readyRig();
  await assert.rejects(() => rig.mount.saveToArduino(), /Disarm/);
  await rig.mount.disarm();
  await rig.mount.saveToArduino();
  assert.equal(rig.lines('W').length, 1);
});

test('changing calibration while connected uploads it again and is validated', async () => {
  const rig = await readyRig();
  rig.log.length = 0;
  await rig.mount.setCalibration({ neutralUs: [1487, 9999], minOff: [[30, 30], [30, 30]] });
  assert.equal(rig.mount.getCalibration().neutralUs[0], 1487);
  assert.equal(rig.mount.getCalibration().neutralUs[1], 1700, 'out-of-range neutral clamped');
  assert.equal(rig.lines('N').length, 1);
  assert.equal(rig.lines('M').length, 4);
});

test('neutral trim moves the neutral by the requested microseconds', async () => {
  const rig = await readyRig();
  await rig.mount.trimNeutral(0, -3);
  assert.equal(rig.mount.getCalibration().neutralUs[0], 1497);
});

test('disconnect sends a stop and releases the transport', async () => {
  const rig = await readyRig();
  await rig.mount.disconnect();
  assert.ok(rig.log.some((l) => l.startsWith('X')));
  assert.equal(rig.transport.connected, false);
  assert.equal(rig.mount.isConnected(), false);
});

test('the estimate is restored after a reconnect but flagged unverified until confirmed', async () => {
  const rig = await readyRig();
  rig.mount.setSettings({ manualSpeedPct: 100 });
  for (let i = 0; i < 10; i += 1) { rig.mount.jog('yaw', 1); await rig.advance(50); }
  const before = rig.mount.getState().estimate.yaw;
  assert.ok(before > 0);
  await rig.mount.disarm();
  await rig.mount.disconnect();
  await rig.mount.connect('web-usb');
  const s = rig.mount.getState();
  assert.ok(Math.abs(s.estimate.yaw - before) < 1e-9);
  assert.equal(s.estimateUnverified, true);
  rig.mount.setCentreHere();
  assert.equal(rig.mount.getState().estimate.yaw, 0);
  assert.equal(rig.mount.getState().estimateUnverified, false);
});

test('pausing the heartbeat stops speed commands (bench watchdog test)', async () => {
  const rig = await readyRig();
  rig.mount.pauseHeartbeat(500);
  rig.log.length = 0;
  await rig.advance(50);
  assert.equal(rig.velocities().length, 0);
  await rig.advance(600);
  assert.ok(rig.velocities().length >= 1, 'commands resume after the pause');
});

// ---- regression tests for the vNaN / watchdog investigation ----

test('a garbled boot banner is ignored: the explicit identify answer decides', async () => {
  const rig = makeRig({ banner: 'READY,YOGAI-CR,' });
  await rig.mount.connect('web-usb');
  assert.equal(rig.mount.getState().handshakeOk, true);
  assert.equal(rig.lines('I').length >= 1, true, 'identify must always be sent');
});

test('an unreadable identify answer is rejected, shows the raw text and never a NaN version', async () => {
  const rig = makeRig({ banner: null, identifyReply: 'READY,YOGAI-CR,1x' });
  await assert.rejects(() => rig.mount.connect('web-usb'), (e) => /READY,YOGAI-CR,1x/.test(e.message) && !/NaN/.test(e.message));
  assert.equal(rig.mount.isConnected(), false);
});

test('an empty version in the identify answer is rejected', async () => {
  const rig = makeRig({ banner: null, identifyReply: 'READY,YOGAI-CR,' });
  await assert.rejects(() => rig.mount.connect('web-usb'), /unreadable/);
});

test('the Arduino restarting while armed stops everything and requires a deliberate re-arm', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  rig.emitLine('READY,YOGAI-CR,1');
  assert.equal(rig.mount.isArmed(), false);
  assert.equal(rig.mount.getState().latched, true);
});

test('a stalled USB write is detected, stops the servos and does not leave the loop hung', async () => {
  let hang = false;
  const rig = makeRig({ hangWrites: () => hang });
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  await rig.advance(50);
  hang = true;
  await rig.advance(50);
  assert.equal(rig.mount.isArmed(), false);
  assert.match(rig.messages.at(-1)[0], /stalled|Servos stopped/);
});

test('silence from the Arduino while armed stops control (rx liveness)', async () => {
  const rig = makeRig({ rxTimeoutMs: 1500 });
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  await rig.advance(50);
  assert.equal(rig.mount.isArmed(), true);
  await rig.advance(1600);
  assert.equal(rig.mount.isArmed(), false);
});

test('stationary heartbeat: a zero-speed V is sent on every tick, well inside the 400 ms watchdog', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  await rig.mount.arm();
  for (let i = 0; i < 20; i += 1) await rig.advance(50);
  assert.equal(rig.velocities().length, 21); // 1 queued behind Arm + 20 ticks
  assert.ok(rig.velocities().every(([y, t]) => y === 0 && t === 0));
});

test('a zero-speed V is queued immediately behind Arm, before any tick or OK round trip', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  const before = rig.velocities().length;
  await rig.mount.arm();
  assert.equal(rig.velocities().length, before + 1, 'exactly one V sent without any timer tick');
});

test('the watchdog sent to the firmware is never below the 1000 ms floor, and is never disabled', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  const wd = rig.lines('P').filter((l) => l.includes(',watchdogMs,') || l.split('*')[0].split(',')[2] === 'watchdogMs' || l.split('*')[0].split(',')[2] === '1');
  assert.ok(wd.length >= 1, 'a watchdog parameter is uploaded');
  for (const l of wd) assert.ok(Number(l.split('*')[0].split(',')[3]) >= 1000);
});

test('diagnostics keep the raw TX and RX lines', async () => {
  const rig = makeRig();
  await rig.mount.connect('web-usb');
  const d = rig.mount.getDiagnostics();
  assert.match(d, /TX "I,\d+\*[0-9A-F]{2}"/);
  assert.match(d, /RX "READY,YOGAI-CR,1"/);
});
