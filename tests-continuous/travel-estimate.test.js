import test from 'node:test';
import assert from 'node:assert/strict';
import { createTravelEstimator } from '../tracker/travel-estimate.mjs';

test('integrates signed speed over time', () => {
  const e = createTravelEstimator({ dpsAtFull: [60, 30] });
  e.step(0, 1000, 1000);
  assert.equal(e.get().yaw, 60);
  e.step(0, -500, 1000);
  assert.equal(e.get().yaw, 30);
  e.step(1, 1000, 2000);
  assert.equal(e.get().tilt, 60);
});

test('uncertainty grows with distance travelled, not with net position', () => {
  const e = createTravelEstimator({ dpsAtFull: [100, 100], uncertaintyFraction: 0.1 });
  e.step(0, 1000, 1000);
  e.step(0, -1000, 1000);
  const s = e.get();
  assert.equal(s.yaw, 0);
  assert.equal(s.yawTravel, 200);
  assert.equal(s.yawUncertainty, 20);
});

test('measured speed table is interpolated', () => {
  const e = createTravelEstimator({ tables: [[{ permille: 200, dps: 10 }, { permille: 1000, dps: 90 }], null] });
  e.step(0, 200, 1000);
  assert.equal(e.get().yaw, 10);
  e.reset();
  e.step(0, 600, 1000);
  assert.equal(e.get().yaw, 50);
  e.reset();
  e.step(0, 50, 1000);
  assert.equal(e.get().yaw, 10, 'below the first point uses the first measured speed');
});

test('reset zeroes the estimate and serialize/restore round-trips', () => {
  const e = createTravelEstimator();
  e.step(0, 1000, 500);
  const saved = e.serialize();
  e.reset();
  assert.equal(e.get().yaw, 0);
  assert.equal(e.restore(saved), true);
  assert.equal(e.get().yaw, 30);
  assert.equal(e.restore({ pos: ['x'], travel: [] }), false);
  assert.equal(e.restore(null), false);
});

test('zero speed or zero time changes nothing', () => {
  const e = createTravelEstimator();
  e.step(0, 0, 1000); e.step(0, 500, 0);
  assert.equal(e.get().yaw, 0);
});
