import test from 'node:test';
import assert from 'node:assert/strict';
import {
  intervalPayload,
  periodAt,
  secondsUntilDay,
  sleepPayload,
  targetDaySeconds,
  targets,
  validateSchedule,
} from '../server/operations.mjs';
import { deviceState } from '../server/end-devices.mjs';

const plan = {
  enabled: true,
  day_start: '06:00',
  night_start: '18:00',
  day_seconds: 60,
  night_seconds: 3600,
  night_mode: 'sleep',
  device_intervals: { camera: 300, tilt: 10 },
};

test('Cairo day and night boundaries follow local time, including daylight saving and positive intervals', () => {
  assert.equal(periodAt(plan, new Date('2026-12-30T03:59Z')), 'night');
  assert.equal(periodAt(plan, new Date('2026-12-30T04:00Z')), 'day');
  assert.equal(periodAt(plan, new Date('2026-12-30T16:00Z')), 'night');
  assert.equal(periodAt(plan, new Date('2026-07-30T03:00Z')), 'day');
  assert.equal(periodAt({ ...plan, day_start: '23:00' }, new Date('2026-12-30T22:00Z')), 'day');

  // 18:00 Cairo -> 06:00 Cairo next morning = 12 hours (43200 s).
  assert.equal(secondsUntilDay(plan, new Date('2026-12-30T16:00:00Z')), 43200);
  // 05:30 Cairo -> 06:00 Cairo = 30 minutes (1800 s).
  assert.equal(secondsUntilDay(plan, new Date('2026-12-30T03:30:00Z')), 1800);

  // Per-sensor daytime overrides fall back cleanly to asset default.
  assert.equal(targetDaySeconds(plan, 'camera'), 300);
  assert.equal(targetDaySeconds(plan, 'tilt'), 10);
  assert.equal(targetDaySeconds(plan, 'gateway'), 60);

  // Any positive integer interval is accepted (no 30..86400 artificial caps).
  validateSchedule(plan);
  validateSchedule({ ...plan, day_seconds: 1, night_seconds: 100000, night_mode: 'interval', device_intervals: { camera: 5, tilt: 200000 } });
  for (const bad of [
    { day_start: '25:00' },
    { night_start: plan.day_start },
    { day_seconds: 0 },
    { day_seconds: -10 },
    { night_seconds: 0, night_mode: 'interval' },
    { night_mode: 'invalid' },
    { device_intervals: { camera: 0 } },
    { enabled: 1 },
  ]) {
    assert.throws(() => validateSchedule({ ...plan, ...bad }));
  }

  assert.equal(Buffer.from(intervalPayload(3600), 'base64').toString('hex'), '010100000e10');
  assert.equal(Buffer.from(sleepPayload(42300), 'base64').toString('hex'), '01020000a53c');
});

test('include a dedicated parent but protect shared bridges and skip trackers', () => {
  const bridge = { device_id: 'gateway', role: 'ble_bridge', transport: 'lorawan' };
  const camera = { device_id: 'camera', asset_id: 'roof', transport: 'ble', ble_enabled: true, bridge_device_id: 'gateway' };
  const other = { ...camera, device_id: 'other', asset_id: null };
  const tracker = { ...camera, device_id: 'tracker', role: 'ble_tracker' };
  assert.equal(targets('roof', [bridge, camera]).filter(d => !d.skip).length, 2);
  const list = targets('roof', [bridge, camera, other, tracker]);
  assert.deepEqual(list.filter(d => !d.skip).map(d => d.device_id), ['camera']);
  assert.match(list[0].skip, /Shared/);
  assert.match(targets('roof', [{ ...bridge, asset_id: 'other' }, camera])[0].skip, /Shared/);
});

test('nightly reporting and overnight deep sleep do not mark devices stale or offline', () => {
  const now = Date.now();
  const slow = deviceState({ last_seen_at: new Date(now - 3500000), scheduled_interval: 3600 }, now);
  assert.equal(slow.connection_state, 'online');

  const asleep = deviceState({ last_seen_at: new Date(now - 10 * 3600 * 1000), sleeping_until: new Date(now + 2 * 3600 * 1000) }, now);
  assert.equal(asleep.connection_state, 'online');
});
