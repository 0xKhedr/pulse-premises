import { createHmac, timingSafeEqual } from 'node:crypto';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env } from './config.mjs';
import { one, query, transaction } from './db.mjs';
import { requireDevice } from './end-devices.mjs';
import { check } from './errors.mjs';
import { enc, tts, TtsError } from './tts.mjs';

function key() {
  check(/^[0-9a-f]{64}$/i.test(env('BLE_RELAY_KEY')), 'BLE_RELAY_KEY is not configured', 'unavailable', 'no_relay_key');
  return Buffer.from(env('BLE_RELAY_KEY'), 'hex');
}
const signature = body => createHmac('sha256', key()).update(body).digest().subarray(0, 8);
export function messageChecksum(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; ++bit) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
export function encodeBleCommand(sensorId, sequence, { kind, interval_seconds, message }) {
  check(/^[A-F0-9]{12}$/i.test(sensorId) && !/^(000000000000|FFFFFFFFFFFF)$/i.test(sensorId), 'Invalid BLE identity');
  check(Number.isSafeInteger(sequence) && sequence > 0 && sequence <= 0xffffffffffff, 'Invalid BLE command sequence');
  check(kind === 'interval' || kind === 'sleep' || kind === 'message', 'Choose interval, sleep, or message');
  const text = kind === 'message' ? Buffer.from(typeof message === 'string' ? message : '', 'utf8') : null;
  if (text) check(text.length >= 1 && text.length <= 29, 'A BLE message must contain 1–29 UTF-8 bytes');
  else check(Number.isInteger(interval_seconds) && interval_seconds >= 1 && interval_seconds <= 0xffffff, 'Enter a positive integer number of seconds');
  const body = Buffer.alloc(text ? 14 + text.length : 16);
  body[0] = text ? 0xd1 : kind === 'sleep' ? 0xc3 : 0xc1;
  Buffer.from(sensorId, 'hex').copy(body, 1); body.writeUIntBE(sequence, 7, 6);
  if (text) { body[13] = text.length; text.copy(body, 14); }
  else body.writeUIntBE(interval_seconds, 13, 3);
  return Buffer.concat([body, signature(body)]).toString('base64');
}
export function decodeBleAcknowledgment(encoded) {
  check(typeof encoded === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'Invalid BLE acknowledgement Base64');
  const raw = Buffer.from(encoded, 'base64');
  check(raw.length === 24 && [0xc2, 0xc4, 0xd4].includes(raw[0]), 'Invalid BLE command acknowledgement');
  check(timingSafeEqual(signature(raw.subarray(0, 16)), raw.subarray(16)), 'BLE acknowledgement authentication failed');
  const sensor_id = raw.subarray(1, 7).toString('hex').toUpperCase(), sequence = raw.readUIntBE(7, 6);
  check(!['000000000000', 'FFFFFFFFFFFF'].includes(sensor_id) && sequence > 0, 'Invalid acknowledgement identity or sequence');
  const message = raw[0] === 0xd4;
  const kind = message ? 'message' : raw[0] === 0xc4 ? 'sleep' : 'interval';
  const result = { sensor_id, sequence, kind, ...(message ? { length: raw[13], checksum: raw.readUInt16BE(14) } : { interval_seconds: raw.readUIntBE(13, 3) }) };
  check(message ? result.length >= 1 && result.length <= 29 : result.interval_seconds >= 1 && result.interval_seconds <= 0xffffff, 'Invalid acknowledged command value');
  return result;
}
export function acknowledgmentMatches(command, ack) {
  if (command.kind !== ack.kind || Number(command.sequence) !== ack.sequence) return false;
  return command.kind === 'interval' || command.kind === 'sleep' ? command.interval_seconds === ack.interval_seconds
    : Buffer.byteLength(command.message, 'utf8') === ack.length && messageChecksum(Buffer.from(command.message, 'utf8')) === ack.checksum;
}
const publicCommand = row => row ? {
  kind: row.kind, sequence: Number(row.sequence), interval_seconds: row.interval_seconds,
  message: row.message, status: row.status, bridge_device_id: row.bridge_device_id,
  queued_at: row.created_at, applied_at: row.applied_at, error: row.error,
} : null;
async function target(applicationId, deviceId) {
  const sensor = await requireDevice(applicationId, deviceId);
  check(sensor.transport === 'ble' && sensor.ble_enabled && sensor.role !== 'ble_tracker', 'Choose an enabled BLE environmental sensor; the RSSI emitter does not receive downlinks', 'failed_precondition', 'ble_control_target');
  const bridge = await requireDevice(applicationId, sensor.bridge_device_id);
  check(bridge.transport === 'lorawan' && bridge.role === 'ble_bridge', 'The assigned BLE bridge is not enabled', 'failed_precondition', 'ble_control_bridge');
  return { sensor, bridge };
}

// Only a matching, signed sensor acknowledgement confirms application.
export async function routeBleAcknowledgment(bridge, encoded, receivedAt) {
  check(bridge.transport === 'lorawan' && bridge.role === 'ble_bridge', 'Acknowledgements must come through an enabled BLE bridge');
  const ack = decodeBleAcknowledgment(encoded);
  const sensor = await one('SELECT * FROM pulse.end_devices WHERE application_id=$1 AND ble_sensor_id=$2', [bridge.application_id, ack.sensor_id]);
  if (!sensor) return { ignored: true };
  const command = await one('SELECT * FROM pulse.ble_downlinks WHERE application_id=$1 AND device_id=$2', [bridge.application_id, sensor.device_id]);
  if (!command || command.bridge_device_id !== bridge.device_id || !acknowledgmentMatches(command, ack)) return { ignored: true };
  const applied = await one("UPDATE pulse.ble_downlinks SET status='applied', applied_at=COALESCE(applied_at,$3), error=NULL, updated_at=now() WHERE id=$1 AND sequence=$2 AND status <> 'applied' RETURNING *", [command.id, ack.sequence, receivedAt]);
  if (applied) await audit('ble_relay', 'ble_command_applied', 'end_device', sensor.device_id, { sequence: ack.sequence, kind: ack.kind, bridge_device_id: bridge.device_id }, bridge.application_id);
  return { command: publicCommand(applied || command) };
}
export async function queueBleCommand(context) {
  const applicationId = context.params.application_id, deviceId = context.params.device_id;
  await requireRights(context, applicationId, RIGHTS.devicesWrite, 'RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE');
  let { sensor, bridge } = await target(applicationId, deviceId);
  const command = await transaction(async () => {
    await query('SELECT id FROM pulse.end_devices WHERE id=$1 FOR UPDATE', [sensor.id]);
    ({ sensor, bridge } = await target(applicationId, deviceId));
    const previous = await one('SELECT * FROM pulse.ble_downlinks WHERE application_id=$1 AND device_id=$2', [applicationId, deviceId]);
    if (context.body.retry === true) {
      check(previous && previous.status !== 'applied', 'There is no pending command to retry');
      return await one("UPDATE pulse.ble_downlinks SET bridge_device_id=$2, status='queueing', error=NULL, updated_at=now() WHERE id=$1 RETURNING *", [previous.id, bridge.device_id]);
    }
    const sequence = Math.max(Date.now(), Number(previous?.sequence || 0) + 1);
    const { kind, interval_seconds, message } = context.body;
    encodeBleCommand(sensor.ble_sensor_id, sequence, { kind, interval_seconds, message });
    return await one(`INSERT INTO pulse.ble_downlinks (created_at,updated_at,application_id,device_id,bridge_device_id,sequence,kind,interval_seconds,message,status)
      VALUES (now(),now(),$1,$2,$3,$4,$5,$6,$7,'queueing') ON CONFLICT (application_id,device_id) DO UPDATE
      SET created_at=now(),updated_at=now(),bridge_device_id=excluded.bridge_device_id,sequence=excluded.sequence,kind=excluded.kind,interval_seconds=excluded.interval_seconds,message=excluded.message,status='queueing',applied_at=NULL,error=NULL RETURNING *`,
    [applicationId, deviceId, bridge.device_id, sequence, kind, kind === 'interval' || kind === 'sleep' ? interval_seconds : null, kind === 'message' ? message : null]);
  });
  const payload = encodeBleCommand(sensor.ble_sensor_id, Number(command.sequence), command);
  let status = 'queued', error = null;
  try {
    await tts(context.session, 'POST', `/api/v3/as/applications/${enc(applicationId)}/devices/${enc(bridge.device_id)}/down/push`, {
      downlinks: [{ f_port: 43, frm_payload: payload, confirmed: true, priority: 'NORMAL' }],
    });
  } catch (failure) {
    status = failure instanceof TtsError && failure.status >= 400 && failure.status < 500 ? 'queue_failed' : 'queue_unknown';
    error = status === 'queue_unknown' ? 'The queue result is unknown. Retrying reuses the same command safely.' : 'TTS refused the command. Check the bridge permissions and registration, then retry.';
  }
  const latest = await one("UPDATE pulse.ble_downlinks SET status=$3,error=$4,updated_at=now() WHERE id=$1 AND sequence=$2 AND status='queueing' RETURNING *", [command.id, command.sequence, status, error]);
  await audit(context, 'ble_command_queued', 'end_device', deviceId, { sequence: Number(command.sequence), kind: command.kind, bridge_device_id: bridge.device_id, status }, applicationId);
  return { bridge_device_id: bridge.device_id, command: publicCommand(latest || await one('SELECT * FROM pulse.ble_downlinks WHERE id=$1', [command.id])) };
}
export function bleControlRoutes(add) {
  const path = '/applications/{application_id}/ble_sensors/{device_id}/downlinks';
  add('GET', path, async context => {
    const { application_id: app, device_id: id } = context.params;
    await requireRights(context, app, RIGHTS.devicesRead);
    const { bridge } = await target(app, id);
    return { bridge_device_id: bridge.device_id, command: publicCommand(await one('SELECT * FROM pulse.ble_downlinks WHERE application_id=$1 AND device_id=$2', [app, id])) };
  });
  add('POST', path, queueBleCommand);
}
