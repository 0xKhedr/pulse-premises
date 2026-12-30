import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

process.env.BLE_RELAY_KEY = '11'.repeat(32);

const { decodeBleSample } = await import('../server/ble.mjs');
const { ApiError } = await import('../server/errors.mjs');

function buildMeterFrame(version, value100, { sequence = 7, rssi = -62, age = 4 } = {}) {
  const raw = Buffer.alloc(27);
  raw[0] = version;
  Buffer.from('A1B2C3D4E5F6', 'hex').copy(raw, 1);
  raw.writeUIntBE(sequence, 7, 6);
  raw.writeUIntBE(value100, 13, 3);
  createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex'))
    .update(raw.subarray(0, 16))
    .digest()
    .subarray(0, 8)
    .copy(raw, 16);
  raw.writeInt8(rssi, 24);
  raw.writeUInt16BE(age, 25);
  return raw;
}

test('BLE meter frames decode confirmed, candidate, and unreadable payloads', () => {
  const confirmed = decodeBleSample(buildMeterFrame(0xb4, 1848).toString('base64'));
  assert.equal(confirmed.sensor_id, 'A1B2C3D4E5F6');
  assert.equal(confirmed.sequence, 7);
  assert.equal(confirmed.meter, true);
  assert.equal(confirmed.tracker, false);
  assert.equal(confirmed.meter_reading, 18.48);
  assert.equal(confirmed.meter_status, 'ok');
  assert.equal(confirmed.rssi, -62);
  assert.equal(confirmed.age_seconds, 4);
  for (const key of ['temperature', 'humidity', 'pitch', 'roll', 'reference_rssi']) {
    assert.equal(Object.hasOwn(confirmed, key), false);
  }

  const maxConfirmed = decodeBleSample(buildMeterFrame(0xb4, 0xffffff).toString('base64'));
  assert.equal(maxConfirmed.meter_reading, 167772.15);
  assert.equal(maxConfirmed.meter_status, 'ok');

  const candidate = decodeBleSample(buildMeterFrame(0xb5, 12345).toString('base64'));
  assert.equal(candidate.meter, true);
  assert.equal(candidate.meter_reading, 123.45);
  assert.equal(candidate.meter_status, 'candidate');

  const unreadable = decodeBleSample(buildMeterFrame(0xb6, 0).toString('base64'));
  assert.equal(unreadable.meter, true);
  assert.equal(unreadable.meter_status, 'unreadable');
  assert.equal(Object.hasOwn(unreadable, 'meter_reading'), false);

  // Unreadable frame must have zeroed payload bytes.
  assert.throws(() => decodeBleSample(buildMeterFrame(0xb6, 1).toString('base64')), ApiError);

  // Tampered MAC and stale samples are rejected.
  const tampered = buildMeterFrame(0xb4, 1848);
  tampered[16] ^= 0xff;
  assert.throws(() => decodeBleSample(tampered.toString('base64')), ApiError);
  assert.throws(() => decodeBleSample(buildMeterFrame(0xb4, 1848, { age: 301 }).toString('base64')), ApiError);
});

test('solar batch separates both local probes and authenticates each child independently', async () => {
  const { decodeBridgeBatch } = await import('../server/uplinks.mjs');
  const meter = buildMeterFrame(0xb4, 1848);
  const tilt = buildMeterFrame(0xb3, 0x064f9c);
  tilt[1] = 12;
  createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex')).update(tilt.subarray(0, 16)).digest().copy(tilt, 16, 0, 8);
  const bytes = Buffer.concat([Buffer.from([0xd2, 1, 103, 0, 200, 2, 103, 0, 215]), meter, tilt]);
  const split = raw => decodeBridgeBatch(raw.toString('base64'));
  const batch = split(bytes);
  assert.deepEqual(batch.local, { temperature_1: 20, temperature_2: 21.5 });
  assert.equal(decodeBleSample(batch.frames[0]).meter_reading, 18.48);
  assert.equal(decodeBleSample(batch.frames[1]).pitch, 10);
  assert.equal(decodeBleSample(batch.frames[1]).roll, -10);
  const context = {};
  runInNewContext(await readFile(new URL('../../firmware/solar_device/main_node_ble/ttn_uplink_formatter.js', import.meta.url), 'utf8'), context);
  const result = context.decodeUplink({ fPort: 33, bytes: [...bytes] }).data;
  assert.equal(result.ble_count, 2);
  assert.equal(result.temperature_2, 21.5);
  bytes[25] ^= 1;
  assert.throws(() => decodeBleSample(split(bytes).frames[0]), ApiError);
  assert.equal(decodeBleSample(split(bytes).frames[1]).roll, -10);
  assert.throws(() => split(bytes.subarray(0, 62)), ApiError);
  assert.throws(() => split(Buffer.from([0xd0])), ApiError);
  assert.equal(split(Buffer.concat([Buffer.from([0xd0]), tilt, meter])).local, null);
  assert.deepEqual(split(Buffer.concat([Buffer.from([0xd1, 2, 103, 0xff, 0xf6]), meter])).local, { temperature_2: -1 });
});

test('bridge formatter accepts meter BLE relay frames on FPort 30', async () => {
  const source = await readFile(new URL('../../firmware/solar_device/main_node_ble/ttn_uplink_formatter.js', import.meta.url), 'utf8');
  const context = {};
  runInNewContext(source, context);
  const decode = (fPort, bytes) => JSON.parse(JSON.stringify(context.decodeUplink({ fPort, bytes })));
  for (const version of [0xb4, 0xb5, 0xb6]) {
    const bytes = Array(27).fill(0);
    bytes[0] = version;
    assert.deepEqual(decode(30, bytes), { data: { bridge_frame: true } });
  }
});
