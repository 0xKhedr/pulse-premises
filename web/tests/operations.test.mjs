import test from 'node:test';
import assert from 'node:assert/strict';
import { intervalPayload, periodAt, targets, validateSchedule } from '../server/operations.mjs';
import { deviceState } from '../server/end-devices.mjs';

const plan = { enabled:true, day_start:'06:00', night_start:'18:00', day_seconds:60, night_seconds:3600 };
test('Cairo day and night boundaries follow local time, including daylight saving', () => {
  assert.equal(periodAt(plan, new Date('2026-12-30T03:59Z')), 'night');
  assert.equal(periodAt(plan, new Date('2026-12-30T04:00Z')), 'day');
  assert.equal(periodAt(plan, new Date('2026-12-30T16:00Z')), 'night');
  assert.equal(periodAt(plan, new Date('2026-07-30T03:00Z')), 'day');
  assert.equal(periodAt({ ...plan, day_start:'23:00' }, new Date('2026-12-30T22:00Z')), 'day');
  validateSchedule(plan);
  for (const bad of [{ day_start:'25:00' }, { night_start:plan.day_start }, { day_seconds:29 }, { night_seconds:86401 }, { enabled:1 }])
    assert.throws(() => validateSchedule({ ...plan, ...bad }));
  assert.equal(Buffer.from(intervalPayload(3600), 'base64').toString('hex'), '010100000e10');
});

test('include a dedicated parent but protect shared bridges and skip trackers', () => {
  const bridge = { device_id:'gateway', role:'ble_bridge', transport:'lorawan' };
  const camera = { device_id:'camera', asset_id:'roof', transport:'ble', ble_enabled:true, bridge_device_id:'gateway' };
  const other = { ...camera, device_id:'other', asset_id:null };
  const tracker = { ...camera, device_id:'tracker', role:'ble_tracker' };
  assert.equal(targets('roof', [bridge,camera]).filter(d => !d.skip).length, 2);
  const list = targets('roof', [bridge,camera,other,tracker]);
  assert.deepEqual(list.filter(d => !d.skip).map(d => d.device_id), ['camera']);
  assert.match(list[0].skip, /Shared/);
  assert.match(targets('roof', [{...bridge, asset_id:'other'},camera])[0].skip, /Shared/);
});

test('nightly reporting allows an hour before a sensor is marked stale', () => {
  const now = Date.now();
  const state = deviceState({ last_seen_at:new Date(now - 3500000), scheduled_interval:3600 }, now);
  assert.equal(state.connection_state, 'online');
});
