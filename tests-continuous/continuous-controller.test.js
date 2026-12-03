import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CR_SETTINGS_DEFAULTS, sanitizeCrSettings, createVelocityController, createSpeedShaper, applySoftLimits,
} from '../tracker/continuous-controller.mjs';

function make(overrides = {}) {
  const c = createVelocityController({ emaAlpha: 1, ...overrides });
  return c;
}
function feed(c, x, y, t) { c.observe({ x, y, t }); return c.compute(t); }

test('inside the comfort zone both axes stay at zero', () => {
  const c = make();
  const r = feed(c, 0.52, 0.48, 1000);
  assert.deepEqual([r.yaw, r.tilt, r.status], [0, 0, 'CENTRED']);
});

test('person right of centre gives a positive yaw speed, left gives negative', () => {
  const c = make();
  assert.ok(feed(c, 0.8, 0.5, 1000).yaw > 0);
  const c2 = make();
  assert.ok(feed(c2, 0.2, 0.5, 1000).yaw < 0);
});

test('person below centre gives a positive tilt speed, above gives negative', () => {
  assert.ok(feed(make(), 0.5, 0.8, 1000).tilt > 0);
  assert.ok(feed(make(), 0.5, 0.2, 1000).tilt < 0);
});

test('direction settings reverse the sign', () => {
  assert.ok(feed(make({ yawDirection: -1 }), 0.8, 0.5, 1000).yaw < 0);
  assert.ok(feed(make({ tiltDirection: -1 }), 0.5, 0.8, 1000).tilt < 0);
});

test('speed grows with the error and never exceeds the cap', () => {
  const small = feed(make(), 0.58, 0.5, 1000).yaw;
  const big = feed(make(), 0.75, 0.5, 1000).yaw;
  const huge = feed(make({ maxSpeedPct: 40 }), 0.99, 0.5, 1000).yaw;
  assert.ok(big > small && small > 0);
  assert.equal(huge, 400);
});

test('hysteresis: starts outside the outer band, keeps moving until inside the inner band', () => {
  const c = make({ deadZone: 0.1, innerFraction: 0.5 });
  assert.equal(feed(c, 0.55, 0.5, 1000).yaw, 0, 'inside the outer band: no start');
  assert.ok(feed(c, 0.62, 0.5, 1050).yaw > 0, 'outside the outer band: start');
  assert.ok(feed(c, 0.57, 0.5, 1100).yaw > 0, 'between the bands: keeps moving');
  assert.equal(feed(c, 0.54, 0.5, 1150).yaw, 0, 'inside the inner band: stops');
  assert.equal(feed(c, 0.57, 0.5, 1200).yaw, 0, 'between the bands again: stays stopped');
});

test('no detection for longer than lostMs gives zero speed', () => {
  const c = make({ lostMs: 250 });
  assert.ok(feed(c, 0.9, 0.5, 1000).yaw > 0);
  assert.ok(c.compute(1200).yaw > 0, 'still fresh');
  const r = c.compute(1300);
  assert.deepEqual([r.yaw, r.tilt, r.status], [0, 0, 'NO PERSON']);
});

test('never observed means zero speed', () => {
  assert.equal(createVelocityController().compute(5000).status, 'NO PERSON');
});

test('smoothing restarts after a long gap so the old position is forgotten', () => {
  const c = createVelocityController({ emaAlpha: 0.2, reacquireResetMs: 700 });
  c.observe({ x: 0.95, y: 0.5, t: 1000 });
  c.observe({ x: 0.5, y: 0.5, t: 3000 });
  assert.equal(c.compute(3010).yaw, 0);
});

test('soft limits block motion further in the same direction but allow the way back', () => {
  const s = sanitizeCrSettings({ softLimitYawDeg: 40, softLimitTiltDeg: 20 });
  assert.deepEqual(applySoftLimits([300, 0], { yaw: 40, tilt: 0 }, s), { speeds: [0, 0], blocked: true });
  assert.deepEqual(applySoftLimits([-300, 0], { yaw: 40, tilt: 0 }, s), { speeds: [-300, 0], blocked: false });
  assert.deepEqual(applySoftLimits([0, -200], { yaw: 0, tilt: -20 }, s), { speeds: [0, 0], blocked: true });
});

test('the controller reports LIMIT when the estimate is at a limit', () => {
  const c = make({ softLimitYawDeg: 30 });
  c.observe({ x: 0.9, y: 0.5, t: 1000 });
  assert.equal(c.compute(1000, { estimate: { yaw: 31, tilt: 0 } }).status, 'LIMIT');
});

test('settings are sanitised', () => {
  const s = sanitizeCrSettings({ deadZone: 5, rampPerSec: 99999, yawDirection: 7, dwellMs: 0, maxSpeedPct: 'fast' });
  assert.equal(s.deadZone, 0.25);
  assert.equal(s.rampPerSec, 4000);
  assert.equal(s.yawDirection, 1);
  assert.equal(s.dwellMs, 150);
  assert.equal(s.maxSpeedPct, CR_SETTINGS_DEFAULTS.maxSpeedPct);
});

test('shaper ramps instead of jumping', () => {
  const sh = createSpeedShaper({ rampPerSec: 2000, dwellMs: 200 });
  const first = sh.step([1000, 0], 1000, 50);
  assert.equal(first[0], 100);
  assert.equal(sh.step([1000, 0], 1050, 50)[0], 200);
});

test('shaper brakes to zero and dwells before reversing', () => {
  const sh = createSpeedShaper({ rampPerSec: 4000, dwellMs: 200 });
  let t = 1000;
  for (let i = 0; i < 20; i += 1) { t += 50; sh.step([800, 0], t, 50); }
  assert.equal(sh.current()[0], 800);
  const seen = [];
  for (let i = 0; i < 30; i += 1) { t += 50; seen.push(sh.step([-800, 0], t, 50)[0]); }
  const firstZero = seen.indexOf(0);
  assert.ok(firstZero > 0, 'passes through zero');
  assert.ok(seen.slice(0, firstZero).every((v) => v > 0), 'still positive while braking');
  const firstNegative = seen.findIndex((v) => v < 0);
  assert.ok(firstNegative - firstZero >= 4, 'dwells at zero for at least ~200 ms');
  assert.ok(seen.every((v, i) => i === 0 || Math.abs(v - seen[i - 1]) <= 200), 'no step larger than the ramp allows');
});

test('shaper never outputs a direct sign flip', () => {
  const sh = createSpeedShaper({ rampPerSec: 4000, dwellMs: 150 });
  let t = 0; let prev = 0;
  for (let i = 0; i < 400; i += 1) {
    t += 20;
    const target = Math.sin(i / 7) > 0 ? 900 : -900;
    const v = sh.step([target, 0], t, 20)[0];
    assert.ok(!(prev > 0 && v < 0) && !(prev < 0 && v > 0), `direct reversal at step ${i}`);
    prev = v;
  }
});

test('shaper reset stops immediately', () => {
  const sh = createSpeedShaper();
  sh.step([1000, 1000], 1000, 500);
  sh.reset();
  assert.deepEqual(sh.current(), [0, 0]);
});
