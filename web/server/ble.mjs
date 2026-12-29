import { createHmac, timingSafeEqual } from 'node:crypto';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, integer } from './config.mjs';
import { one, query, transaction, update } from './db.mjs';
import { check } from './errors.mjs';
import { applyProfile, createDeviceRow, deviceRow, endDeviceMessages, ensureDevice, requireDevice } from './end-devices.mjs';
import { profileDetail } from './profiles.mjs';
import { locateTracker } from './tracking.mjs';

// BLE sensors are relayed by a LoRaWAN node acting as bridge (role 'ble_bridge').
// They are not TTS devices: they exist only as Pulse end devices (transport 'ble')
// in the bridge's application, with IDs "ble-<sensor id>".

function relayKey() {
  check(/^[a-f0-9]{64}$/i.test(env('BLE_RELAY_KEY')), 'The BLE relay key (BLE_RELAY_KEY) is not configured', 'unavailable', 'no_relay_key');
  return Buffer.from(env('BLE_RELAY_KEY'), 'hex');
}
export async function requireBridge(applicationId, deviceId) {
  const row = await deviceRow(applicationId, deviceId);
  check(row && row.transport === 'lorawan' && row.role === 'ble_bridge', 'Choose a LoRaWAN device enabled as a BLE bridge', 'failed_precondition', 'not_a_bridge');
  return row;
}
async function capacity(bridge) {
  const { n } = await one('SELECT count(*)::int AS n FROM pulse.end_devices WHERE application_id=$1 AND bridge_device_id=$2', [bridge.application_id, bridge.device_id]);
  check(n < 32, 'This bridge already has 32 sensors; choose another bridge', 'resource_exhausted', 'bridge_full');
}

/** The Pulse device of a BLE sensor, registered on the bridge on first sight. */
async function ensureSensor(bridge, sensorId, tracker = false) {
  const existing = await one('SELECT * FROM pulse.end_devices WHERE ble_sensor_id=$1', [sensorId]);
  if (existing) {
    const allowedBridge = existing.role === 'ble_tracker' || existing.bridge_device_id === bridge.device_id;
    check(existing.ble_enabled && existing.application_id === bridge.application_id && allowedBridge, 'The BLE sensor is disabled or assigned to another bridge', 'failed_precondition', 'ble_route');
    return existing;
  }
  await capacity(bridge);
  check((await one('SELECT count(*)::int AS n FROM pulse.end_devices WHERE NOT placed')).n < integer('MAX_UNPLACED_DISCOVERED_DEVICES', 500), 'The discovery inbox is full', 'resource_exhausted', 'discovery_full');
  const profile = await profileDetail('CAYENNE_LPP_V1');
  check(profile.enabled && profile.status === 'active', 'Activate the Cayenne LPP profile before adding BLE sensors', 'failed_precondition', 'profile_inactive');
  const deviceId = `ble-${sensorId.toLowerCase()}`;
  check(!(await deviceRow(bridge.application_id, deviceId)), 'The BLE identity conflicts with an existing device', 'already_exists', 'device_exists');
  let row = await createDeviceRow(bridge.application_id, deviceId, { transport: 'ble' });
  row = await update('end_devices', row.id, { name: `BLE ${sensorId}`, role: tracker ? 'ble_tracker' : 'sensor', ble_sensor_id: sensorId, bridge_device_id: bridge.device_id, ble_enabled: true, ble_sequence: -1 });
  await applyProfile(row, profile, 'valid', 'ble_relay', 'ble_discovery');
  await audit('ble_relay', 'ble_sensor_discovered', 'end_device', deviceId, { sensor_id: sensorId, bridge_device_id: bridge.device_id }, bridge.application_id);
  return deviceRow(bridge.application_id, deviceId);
}

export function decodeBleSample(encoded) {
  check(typeof encoded === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'Invalid BLE relay Base64');
  const raw = Buffer.from(encoded, 'base64');
  check(raw.length === 27 && [0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6].includes(raw[0]), 'Expected a 27-byte BLE environment, tracker, tilt or meter relay frame');
  const expected = createHmac('sha256', relayKey()).update(raw.subarray(0, 16)).digest().subarray(0, 8);
  check(timingSafeEqual(expected, raw.subarray(16, 24)), 'BLE sample authentication failed');
  const tracker = raw[0] === 0xb2;
  const tilt = raw[0] === 0xb3;
  const meter = [0xb4, 0xb5, 0xb6].includes(raw[0]);
  const meterUnreadable = raw[0] === 0xb6;
  const signedAngle = value => (value & 0x800 ? value - 4096 : value) / 10;
  const reading = tracker ? { reference_rssi: raw.readInt8(13) }
    : tilt ? { pitch: signedAngle((raw[13] << 4) | (raw[14] >> 4)), roll: signedAngle(((raw[14] & 0xf) << 8) | raw[15]) }
      : meter ? (meterUnreadable ? { meter_status: 'unreadable' } : { meter_reading: raw.readUIntBE(13, 3) / 100, meter_status: raw[0] === 0xb5 ? 'candidate' : 'ok' })
        : { temperature: raw.readInt16BE(13) / 10, humidity: raw[15] / 2 };
  const sample = { sensor_id: raw.subarray(1, 7).toString('hex').toUpperCase(), sequence: raw.readUIntBE(7, 6), tracker, ...(tilt ? { tilt: true } : {}), ...(meter ? { meter: true } : {}), ...reading, rssi: raw.readInt8(24), age_seconds: raw.readUInt16BE(25) };
  check(!['000000000000', 'FFFFFFFFFFFF'].includes(sample.sensor_id), 'The BLE identity is invalid');
  const validReading = tracker ? sample.reference_rssi >= -100 && sample.reference_rssi <= -20 && raw[14] === 0 && raw[15] === 0
    : tilt ? Math.abs(sample.pitch) <= 180 && Math.abs(sample.roll) <= 180
      : meter ? (!meterUnreadable || (raw[13] === 0 && raw[14] === 0 && raw[15] === 0))
        : sample.temperature >= -80 && sample.temperature <= 125 && sample.humidity <= 100;
  check(validReading, 'The BLE reading is invalid');
  check(sample.rssi >= -127 && sample.rssi <= 0 && sample.age_seconds <= 300, 'The BLE sample is too old or has an invalid signal strength');
  return sample;
}

/** Turns a bridge's f_port 30 frame into the sensor's device and telemetry. */
export async function routeBleSample(bridgeRow, encoded, receivedAt) {
  const sample = decodeBleSample(encoded);
  return transaction(async () => {
    const bridge = await requireBridge(bridgeRow.application_id, bridgeRow.device_id);
    const sensor = await ensureSensor(bridge, sample.sensor_id, sample.tracker);
    check(!sample.tracker || sensor.role === 'ble_tracker', 'Enable indoor tracker mode for this BLE identity', 'failed_precondition', 'not_a_tracker');
    const baseTelemetry = {
      ...(sample.tracker ? { reference_rssi: sample.reference_rssi } : sample.tilt ? {
        pitch: sample.pitch,
        roll: sample.roll,
      } : sample.meter ? {
        ...(sample.meter_reading != null ? { meter_reading: sample.meter_reading } : {}),
        meter_status: sample.meter_status,
      } : {
        temperature_1: sample.temperature,
        relative_humidity_2: sample.humidity,
        temperature: sample.temperature,
        humidity: sample.humidity,
      }),
      transport: 'ble',
      ble_sensor_id: sample.sensor_id,
      bridge_device_id: bridge.device_id,
      ble_rssi: sample.rssi,
      sample_age_seconds: sample.age_seconds,
      ble_sequence: sample.sequence,
    };

    if (sensor.role === 'ble_tracker') {
      // Per-bridge replay protection so multiple bridges can report the same broadcast.
      const sighting = await one(
        `INSERT INTO pulse.ble_sightings (created_at, updated_at, application_id, device_id, bridge_device_id, ble_sequence, rssi, sample_age, observed_at)
         VALUES (now(), now(), $1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (application_id, device_id, bridge_device_id)
         DO UPDATE SET ble_sequence=excluded.ble_sequence, rssi=excluded.rssi, sample_age=excluded.sample_age, observed_at=excluded.observed_at, updated_at=now()
         WHERE pulse.ble_sightings.ble_sequence < excluded.ble_sequence
         RETURNING id`,
        [bridge.application_id, sensor.device_id, bridge.device_id, sample.sequence, sample.rssi, sample.age_seconds, receivedAt],
      );
      check(sighting, 'Duplicate or replayed BLE sample', 'aborted', 'ble_replay');

      const estimate = await locateTracker(bridge.application_id, sensor.device_id, receivedAt, sample.reference_rssi);
      const patch = {
        ble_sequence: Math.max(Number(sensor.ble_sequence ?? -1), sample.sequence),
        ble_rssi: sample.rssi,
        ble_sample_age: sample.age_seconds,
        bridge_device_id: estimate?.bridges?.[0]?.bridge_device_id ?? bridge.device_id,
        last_seen_at: receivedAt,
        ...(estimate
          ? {
              placed: true,
              building_id: estimate.building_id,
              floor_id: estimate.floor_id,
              zone_id: estimate.zone_id,
              asset_id: null,
              x: estimate.x,
              y: estimate.y,
            }
          : {}),
      };
      const updated = await update('end_devices', sensor.id, patch);
      return {
        row: updated,
        telemetry: {
          ...baseTelemetry,
          tracking_bridge_count: estimate?.bridge_count ?? 0,
          tracking_confidence: estimate?.confidence ?? 'none',
          tracking_bridges: estimate?.bridges ?? [],
        },
      };
    }

    const changed = await one('UPDATE pulse.end_devices SET ble_sequence=$2, ble_rssi=$3, ble_sample_age=$4, last_seen_at=$5, updated_at=now() WHERE id=$1 AND ble_sequence < $2 RETURNING *', [sensor.id, sample.sequence, sample.rssi, sample.age_seconds, receivedAt]);
    check(changed, 'Duplicate or replayed BLE sample', 'aborted', 'ble_replay');
    return { row: changed, telemetry: baseTelemetry };
  });
}

export function bleRoutes(add) {
  // Bridges and their sensors in an application.
  add('GET', '/applications/{application_id}/ble_bridges', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesRead);
    const bridges = await query("SELECT * FROM pulse.end_devices WHERE application_id=$1 AND role='ble_bridge' ORDER BY device_id", [applicationId]);
    const sensors = await query("SELECT * FROM pulse.end_devices WHERE application_id=$1 AND transport='ble' ORDER BY device_id", [applicationId]);
    return { bridges: await endDeviceMessages(applicationId, bridges), sensors: await endDeviceMessages(applicationId, sensors), key_configured: /^[a-f0-9]{64}$/i.test(env('BLE_RELAY_KEY')) };
  });
  // Turns a LoRaWAN device into a bridge, or back.
  add('PUT', '/applications/{application_id}/ble_bridges/{device_id}', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const enabled = context.body.enabled ?? true;
    if (enabled) relayKey();
    const row = await ensureDevice(context, applicationId, context.params.device_id);
    check(row.transport === 'lorawan', 'Choose a LoRaWAN device', 'failed_precondition', 'not_lorawan');
    if (!enabled) check(!(await one('SELECT 1 FROM pulse.end_devices WHERE application_id=$1 AND bridge_device_id=$2', [applicationId, row.device_id])), "Reassign or remove the bridge's BLE sensors first", 'failed_precondition', 'bridge_in_use');
    await update('end_devices', row.id, { role: enabled ? 'ble_bridge' : 'sensor' });
    await audit(context, enabled ? 'ble_bridge_enabled' : 'ble_bridge_disabled', 'end_device', row.device_id, {}, applicationId);
    return { enabled: !!enabled };
  });
  // Registers a BLE sensor on a bridge ahead of its first sample.
  add('POST', '/applications/{application_id}/ble_bridges/{device_id}/sensors', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const bridge = await requireBridge(applicationId, context.params.device_id);
    const sensorId = String(context.body.sensor_id || '').toUpperCase();
    check(/^[A-F0-9]{12}$/.test(sensorId) && !['000000000000', 'FFFFFFFFFFFF'].includes(sensorId), 'Invalid BLE sensor identity');
    const sensor = await ensureSensor(bridge, sensorId);
    const patch = {};
    if (context.body.name) patch.name = String(context.body.name).trim().slice(0, 48);
    if (context.body.tracker) patch.role = 'ble_tracker';
    if (Object.keys(patch).length) await update('end_devices', sensor.id, patch);
    await audit(context, 'ble_sensor_registered', 'end_device', sensor.device_id, { bridge_device_id: bridge.device_id, role: patch.role ?? sensor.role }, applicationId);
    return (await endDeviceMessages(applicationId, [await requireDevice(applicationId, sensor.device_id)]))[0];
  });
  // Moves a sensor to another bridge of the application, pauses it, or toggles indoor tracker mode.
  add('PUT', '/applications/{application_id}/ble_sensors/{device_id}', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const sensor = await requireDevice(applicationId, context.params.device_id);
    check(sensor.transport === 'ble', 'Not a BLE sensor', 'not_found', 'ble_sensor_not_found');
    const bridge = await requireBridge(applicationId, context.body.bridge_device_ids?.device_id || sensor.bridge_device_id);
    if (bridge.device_id !== sensor.bridge_device_id) await capacity(bridge);
    const enabled = context.body.enabled ?? sensor.ble_enabled ?? true;
    const role = context.body.role !== undefined ? context.body.role : sensor.role;
    check(['sensor', 'ble_tracker'].includes(role), 'role must be sensor or ble_tracker');
    await update('end_devices', sensor.id, { bridge_device_id: bridge.device_id, ble_enabled: !!enabled, role });
    await audit(context, 'ble_sensor_route_updated', 'end_device', sensor.device_id, { bridge_device_id: bridge.device_id, enabled: !!enabled, role }, applicationId);
    return { bridge_device_ids: { device_id: bridge.device_id }, enabled: !!enabled, role };
  });
}
