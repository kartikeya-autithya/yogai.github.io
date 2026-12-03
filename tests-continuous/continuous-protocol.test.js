import test from 'node:test';
import assert from 'node:assert/strict';
import { checksum, encode, commands, parseReply, nextSeq, PARAM_KEYS } from '../tracker/continuous-protocol.mjs';

test('checksum matches the value computed independently by the firmware harness', () => {
  assert.equal(checksum('V,12,-350,0'), '52');
});

test('encode appends the checksum and a newline', () => {
  assert.equal(encode('V,12,-350,0'), 'V,12,-350,0*52\n');
});

test('every encoded line verifies with the same XOR rule the firmware uses', () => {
  for (const line of [commands.arm(1), commands.velocity(2, 1000, -1000), commands.neutral(3, 1487, 1512), commands.range(4, 1, -1, 30, 200), commands.param(5, 'watchdogMs', 400), commands.save(6)]) {
    const [body, hex] = line.trimEnd().split('*');
    let x = 0; for (const c of body) x ^= c.charCodeAt(0);
    assert.equal(x.toString(16).toUpperCase().padStart(2, '0'), hex);
    assert.ok(line.length <= 52);
  }
});

test('velocity command range is enforced before anything is sent', () => {
  assert.throws(() => commands.velocity(1, 1001, 0), RangeError);
  assert.throws(() => commands.velocity(1, 0, -1001), RangeError);
  assert.throws(() => commands.velocity(1, 1.5, 0), RangeError);
  assert.equal(commands.velocity(1, 0, 0).startsWith('V,1,0,0*'), true);
});

test('calibration commands validate their arguments', () => {
  assert.throws(() => commands.neutral(1, 1200, 1500), RangeError);
  assert.throws(() => commands.range(1, 2, 1, 10, 100), RangeError);
  assert.throws(() => commands.range(1, 0, 0, 10, 100), RangeError);
  assert.throws(() => commands.range(1, 0, 1, 100, 100), RangeError);
  assert.throws(() => commands.param(1, 'nonsense', 5), RangeError);
  assert.equal(PARAM_KEYS.watchdogMs, 1);
});

test('emergency stop line starts with X', () => {
  assert.ok(commands.emergencyStop().startsWith('X'));
});

test('sequence numbers wrap', () => {
  assert.equal(nextSeq(1), 2);
  assert.equal(nextSeq(65535), 1);
});

test('replies are parsed', () => {
  assert.deepEqual(parseReply('READY,YOGAI-CR,1'), { type: 'ready', name: 'YOGAI-CR', version: 1 });
  assert.deepEqual(parseReply('OK,12'), { type: 'ok', seq: 12 });
  assert.equal(parseReply('ERR,12,4').code, 4);
  assert.match(parseReply('ERR,12,4').text, /not armed/);
  assert.deepEqual(parseReply('ST,1,0,1500,1488,20'), { type: 'status', armed: true, latched: false, yawUs: 1500, tiltUs: 1488, ageMs: 20 });
  assert.deepEqual(parseReply('EV,WATCHDOG'), { type: 'event', name: 'WATCHDOG' });
  assert.deepEqual(parseReply('EV,MAXRUN,1'), { type: 'event', name: 'MAXRUN', axis: 1 });
});

test('the positional firmware banner and error replies are recognised', () => {
  assert.equal(parseReply('READY').type, 'positional-ready');
  assert.equal(parseReply('ERR').type, 'positional-err');
});

test('malformed lines never throw', () => {
  for (const l of ['', 'OK', 'OK,x', 'ST,1', 'EV', 'ERR,1', 'READY,A', '\u0000', null, undefined]) {
    assert.doesNotThrow(() => parseReply(l));
    assert.ok(['unknown', 'positional-ready', 'positional-err', 'ready-invalid'].includes(parseReply(l).type));
  }
});

test('READY lines without an integer version never produce a NaN version', () => {
  for (const l of ['READY,YOGAI-CR,', 'READY,YOGAI-CR,1x', 'READY,,1', 'READY,YOGAI-CR,1,2', 'READY,YOGAI-CR,v1', 'READY,YOGAI-CR,1\u0000']) {
    const r = parseReply(l);
    assert.equal(r.type, 'ready-invalid', l);
    assert.equal('version' in r, false);
  }
  assert.deepEqual(parseReply('READY,YOGAI-CR,1'), { type: 'ready', name: 'YOGAI-CR', version: 1 });
});
