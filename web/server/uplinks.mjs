import { timingSafeEqual } from 'node:crypto';
import { audit } from './audit.mjs';
import { env, flag, integer } from './config.mjs';
import { insert, one, pick, query, transaction, update } from './db.mjs';
import { ApiError, check } from './errors.mjs';
import { evaluateAlarms, evaluateHealth, publishAlarm, refreshAlarmState, sendAlarmEmail } from './alarms.mjs';
import { routeBleSample, requireBridge } from './ble.mjs';
import { routeBleAcknowledgment } from './ble-control.mjs';
import { applyProfile, createDeviceRow, defaultProfile, deviceRow } from './end-devices.mjs';
import { deviceIds, publish } from './events.mjs';
import { sanitizeLabel } from './identity.mjs';
import { profileDetail } from './profiles.mjs';
import { enc, tts } from './tts.mjs';

// Uplinks reach Pulse through a TTS webhook ("pulse") on each application. The
// webhook is set up with the signed-in user's token the first time Pulse sees
// the application; TTS authenticates its calls with a shared secret header.

const WEBHOOK_ID = 'pulse';
const SECRET_HEADER = 'X-Pulse-Webhook-Secret';
const linked = (globalThis[Symbol.for('pulse.webhooks')] ||= new Set());

/** Creates or updates the application's Pulse webhook (once per process). */
export async function linkApplication(session, applicationId) {
  if (linked.has(applicationId) || !env('PULSE_WEBHOOK_SECRET')) return;
  linked.add(applicationId);
  try {
    await tts(session, 'PUT', `/api/v3/as/webhooks/${enc(applicationId)}/${WEBHOOK_ID}`, {
      webhook: {
        ids: { application_ids: { application_id: applicationId }, webhook_id: WEBHOOK_ID },
        base_url: `${env('PULSE_WEBHOOK_URL', `http://host.docker.internal:${env('PORT', env('SBMS_HTTP_PORT', '8000'))}`).replace(/\/$/, '')}/api/v3/pulse/webhooks`,
        format: 'json',
        headers: { [SECRET_HEADER]: env('PULSE_WEBHOOK_SECRET') },
        uplink_message: { path: '/uplink' },
      },
      field_mask: { paths: ['base_url', 'format', 'headers', 'uplink_message'] },
    });
  } catch (error) {
    linked.delete(applicationId);
    console.error(`Could not set up the Pulse webhook of application ${applicationId}:`, error.message);
  }
}

const SYSTEM_KEYS = new Set(['alarm_active', 'alarm_message', 'battery_percent', 'battery_status', 'battery_voltage', 'node_type', 'payload_version', 'power_source', 'profile_code', 'profile_version', 'rssi', 'snr', 'signal_status', 'spreading_factor', 'bandwidth', 'frequency', 'consumed_airtime', 'received_by_gateways', 'gateway_id', 'transport', 'ble_sensor_id', 'bridge_device_id', 'ble_rssi', 'sample_age_seconds', 'ble_sequence', 'tracking_bridge_count', 'tracking_confidence']);
SYSTEM_KEYS.add('reference_rssi');
const ALIASES = { relative_humidity: 'humidity', presence: 'motion', luminosity: 'lux', barometric_pressure: 'pressure', concentration: 'co2' };

// SolarSensors.h sends either or both working DS18B20 probes on FPort 1.
// A generic gateway formatter can omit these channels or misidentify the second.
export function bridgeTemperatures(encoded) {
  const bytes = Buffer.from(encoded || '', 'base64');
  if (bytes.length !== 4 && bytes.length !== 8) return null;
  const channels = {};
  for (let offset = 0; offset < bytes.length; offset += 4) {
    const channel = bytes[offset];
    const key = 'temperature_' + channel;
    if (![1, 2].includes(channel) || bytes[offset + 1] !== 0x67 || key in channels) return null;
    channels[key] = bytes.readInt16BE(offset + 2) / 10;
  }
  return channels;
}

// FPort 33 carries zero to two local LPP temperatures and whole FPort 30
// records. Each child still goes through the normal HMAC and replay checks.
export function decodeBridgeBatch(encoded) {
  check(typeof encoded === 'string' && encoded.length <= 296, 'Invalid bridge batch');
  const raw = Buffer.from(encoded, 'base64');
  check(raw.toString('base64') === encoded && [0xd0, 0xd1, 0xd2].includes(raw[0]), 'Invalid bridge batch header');
  const start = 1 + 4 * (raw[0] - 0xd0);
  check(raw.length > start && (raw.length - start) % 27 === 0, 'Incomplete bridge batch');
  const local = start === 1 ? null : bridgeTemperatures(raw.subarray(1, start));
  check(start === 1 || local, 'Invalid bridge temperature channels');
  const frames = [];
  for (let i = start; i < raw.length; i += 27) frames.push(raw.subarray(i, i + 27).toString('base64'));
  return { local, frames };
}

/** Validates a decoded payload against the profile's fields; Cayenne channels map to plain keys. */
export function normalizeTelemetry(profile, payload, bridge = false) {
  check(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded_payload must be a JSON object');
  const normalized = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== '__proto__' && key !== 'constructor').map(([key, value]) => [key.trim().toLowerCase(), value]));
  for (const [key, value] of Object.entries(normalized)) {
    if (/^gps_\d+$/.test(key) && value && typeof value === 'object') {
      const valid = [['latitude', -90, 90], ['longitude', -180, 180], ['altitude', -83886.08, 83886.07]].every(([part, min, max]) => typeof value[part] === 'number' && value[part] >= min && value[part] <= max);
      if (valid) {
        const channel = key.split('_').at(-1);
        for (const part of ['latitude', 'longitude', 'altitude']) normalized[`${part}_${channel}`] = value[part];
        delete normalized[key];
      }
    }
    const match = key.match(/^([a-z_]+)_\d+$/);
    if (match && ['string', 'number', 'boolean'].includes(typeof value)) {
      const name = ALIASES[match[1]] || match[1];
      if (!Object.hasOwn(normalized, name)) normalized[name] = value;
    }
  }
  // Only ambient temperature belongs in room averages and temperature alarms.
  if (bridge && normalized.temperature_2 != null) {
    if (normalized.temperature_1 == null) delete normalized.temperature;
    else normalized.temperature = normalized.temperature_1;
  }
  const telemetry = {};
  const errors = [];
  for (const field of profile.fields) {
    if (!Object.hasOwn(normalized, field.field_key)) { if (field.required) errors.push(`Required telemetry field is missing: ${field.field_key}`); continue; }
    let value = normalized[field.field_key];
    if (value == null) { if (!field.nullable) errors.push(`${field.field_key} cannot be null`); else telemetry[field.field_key] = null; continue; }
    if (['number', 'integer'].includes(field.data_type)) {
      if (typeof value === 'boolean' || typeof value === 'object' || !Number.isFinite(Number(value)) || (field.data_type === 'integer' && !Number.isInteger(Number(value)))) { errors.push(`${field.field_key} must be ${field.data_type}`); continue; }
      value = Number(value);
      if ((field.min_value != null && value < field.min_value) || (field.max_value != null && value > field.max_value)) { errors.push(`${field.field_key} is outside its allowed range`); continue; }
      if (field.precision_digits != null) value = Number(value.toFixed(field.precision_digits));
    } else if (field.data_type === 'boolean') {
      if ([true, 1, '1', 'true', 'True', 'yes', 'on', 'active', 'detected'].includes(value)) value = true;
      else if ([false, 0, '0', 'false', 'False', 'no', 'off', 'inactive', 'clear'].includes(value)) value = false;
      else { errors.push(`${field.field_key} must be boolean`); continue; }
    } else if (field.data_type === 'string') {
      if (typeof value === 'object') { errors.push(`${field.field_key} must be a string`); continue; }
      value = String(value);
    }
    telemetry[field.field_key] = value;
  }
  for (const [key, value] of Object.entries(normalized)) {
    if (['string', 'number', 'boolean'].includes(typeof value) && (SYSTEM_KEYS.has(key) || /^[a-z_]+_\d+$/.test(key) || profile.profile_code === 'CAYENNE_LPP_V1')) telemetry[key] = value;
  }
  check(!errors.length, errors.join('; '));
  if (telemetry.payload_version != null) check(Number(telemetry.payload_version) === profile.payload_version, 'Reported payload_version does not match the profile', 'failed_precondition', 'payload_version_mismatch');
  if (telemetry.profile_code != null) check(telemetry.profile_code === profile.profile_code, 'Reported profile_code does not match the profile', 'failed_precondition', 'profile_mismatch');
  return { ...telemetry, profile_code: profile.profile_code, profile_version: profile.profile_version, payload_version: profile.payload_version, node_type: profile.node_type };
}

/** Adds fields the profile does not know yet, so they show up for editing. */
async function learnFields(profile, telemetry) {
  if (!flag('PROFILE_FIELD_LEARNING_ENABLED', true)) return;
  let budget = 40 - (await one('SELECT count(*)::int AS n FROM pulse.profile_fields WHERE profile_id=$1 AND auto_learned', [profile.id])).n;
  let order = (await one('SELECT max(display_order) AS n FROM pulse.profile_fields WHERE profile_id=$1', [profile.id])).n || 0;
  for (const key of Object.keys(telemetry).sort()) {
    if (budget <= 0) break;
    if (SYSTEM_KEYS.has(key) || /^[a-z_]+_\d+$/.test(key) || !/^[a-z][a-z0-9_]{1,39}$/.test(key) || profile.fields.some(field => field.field_key === key)) continue;
    const value = telemetry[key];
    if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
    const label = key.split('_').map(part => (part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1))).join(' ');
    await query(`INSERT INTO pulse.profile_fields (created_at, updated_at, profile_id, field_key, label, data_type, scale, signed, endianness, required, nullable, display_order, visible_floor, visible_dashboard, auto_learned)
      VALUES (now(), now(), $1, $2, $3, $4, 1, false, 'big', false, true, $5, true, true, true) ON CONFLICT DO NOTHING`, [profile.id, key, label, typeof value === 'number' ? 'number' : typeof value, ++order]);
    budget--;
  }
}

/** Battery and radio quality from the sample and its TTS metadata. */
function enrich(telemetry, uplink) {
  const result = { ...telemetry };
  if (['usb', 'mains', 'external'].includes(result.power_source)) result.battery_status = 'usb_powered';
  else {
    if (result.battery_percent == null && result.battery_voltage != null && Number.isFinite(Number(result.battery_voltage))) result.battery_percent = Math.round(Math.max(0, Math.min(100, ((Number(result.battery_voltage) - 3.3) / 0.9) * 100)) * 10) / 10;
    result.battery_status = result.battery_percent == null ? 'not_reported' : Number(result.battery_percent) <= 10 ? 'critical' : Number(result.battery_percent) <= 20 ? 'low' : 'ok';
  }
  const metadata = [...(uplink.rx_metadata || [])].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  if (metadata.length) Object.assign(result, { received_by_gateways: metadata.length, gateway_id: metadata[0].gateway_ids?.gateway_id, rssi: metadata[0].rssi, snr: metadata[0].snr });
  const lora = uplink.settings?.data_rate?.lora;
  if (lora) Object.assign(result, pick(lora, ['spreading_factor', 'bandwidth']));
  if (uplink.settings?.frequency) result.frequency = Number(uplink.settings.frequency);
  result.signal_status = result.rssi == null && result.snr == null ? 'not_reported' : (result.rssi != null && result.rssi <= -120) || (result.snr != null && result.snr <= -10) ? 'poor' : (result.rssi != null && result.rssi <= -110) || (result.snr != null && result.snr <= -5) ? 'weak' : 'good';
  return result;
}

/** Handles one ApplicationUp from the TTS webhook. */
export async function ingestUplink(envelope) {
  const ids = envelope.end_device_ids || {};
  const uplink = envelope.uplink_message;
  const applicationId = ids.application_ids?.application_id;
  check(applicationId && ids.device_id && uplink && typeof uplink === 'object', 'Expected an uplink message with end_device_ids');
  let row = await deviceRow(applicationId, ids.device_id);
  if (!row) {
    // Auto-discovery: a TTS device Pulse has not seen yet starts unplaced, with the default profile.
    const cap = integer('MAX_UNPLACED_DISCOVERED_DEVICES', 500);
    check(cap === 0 || (await one('SELECT count(*)::int AS n FROM pulse.end_devices WHERE NOT placed')).n < cap, 'The discovery inbox is full; place or remove unplaced devices', 'resource_exhausted', 'discovery_full');
    row = await createDeviceRow(applicationId, ids.device_id, { dev_eui: ids.dev_eui });
    await applyProfile(row, await defaultProfile(), 'valid', 'ttn_webhook', 'auto_discovery');
    await audit('ttn_webhook', 'device_auto_discovered', 'end_device', ids.device_id, {}, applicationId);
    row = await deviceRow(applicationId, ids.device_id);
  }
  check(row.transport !== 'ble', 'BLE sensors report through their bridge', 'failed_precondition', 'ble_sensor');
  const receivedAt = new Date(uplink.received_at || envelope.received_at || Date.now());
  row = await update('end_devices', row.id, { last_seen_at: receivedAt, dev_eui: row.dev_eui || ids.dev_eui || null });
  await query("UPDATE pulse.enrollment_candidates SET status='online', online_at=COALESCE(online_at, now()), registration_error=NULL, updated_at=now() WHERE application_id=$1 AND status IN ('registering','awaiting_join') AND (dev_eui=$2 OR device_id=$3)", [applicationId, (ids.dev_eui || '').toUpperCase(), row.device_id]);
  await query("UPDATE pulse.alarms SET resolved_at=now(), resolved_by='system', resolved_reason='Device telemetry resumed', updated_at=now() WHERE application_id=$1 AND device_id=$2 AND alarm_type='SYSTEM_OFFLINE' AND resolved_at IS NULL", [applicationId, row.device_id]);

  const port = Number(uplink.f_port);
  if (port === 42 && row.role === 'ble_bridge') {
    const data = Buffer.from(uplink.frm_payload || '', 'base64');
    check(data.length === 6 && data[0] === 1 && (data[1] === 1 || data[1] === 2), 'Invalid interval or sleep report');
    const seconds = data.readUInt32BE(2);
    check(seconds >= 1, 'Invalid reported duration');
    if (data[1] === 2) {
      const wakeAt = new Date(receivedAt.getTime() + seconds * 1000);
      await query("UPDATE pulse.end_devices SET sleeping_until=$3, telemetry=COALESCE(telemetry,'{}'::jsonb) || $2::jsonb WHERE id=$1",
        [row.id, JSON.stringify({ bridge_sleep_seconds: seconds, bridge_sleep_until: wakeAt.toISOString() }), wakeAt]);
      await refreshAlarmState(row);
      publish('pulse.end_device.configuration', deviceIds(applicationId, row.device_id), { bridge_sleep_seconds: seconds, sleeping_until: wakeAt.toISOString() });
      return;
    }
    await query("UPDATE pulse.end_devices SET sleeping_until=NULL, telemetry=COALESCE(telemetry,'{}'::jsonb) || $2::jsonb WHERE id=$1",
      [row.id, JSON.stringify({ bridge_interval_seconds: seconds })]);
    await refreshAlarmState(row);
    publish('pulse.end_device.configuration', deviceIds(applicationId, row.device_id), { bridge_interval_seconds: seconds });
    return;
  }
  if (port === 31) {
    await routeBleAcknowledgment(row, uplink.frm_payload, receivedAt);
    await refreshAlarmState(row);
    return;
  }
  if (port === 10) {
    // The node reports its own name.
    const bytes = Buffer.from(uplink.frm_payload || '', 'base64');
    const label = bytes.length <= 48 ? sanitizeLabel(bytes.toString('utf8')) : null;
    if (label) await update('end_devices', row.id, { name: label });
    await refreshAlarmState(row);
    return;
  }
  if (port === 32) {
    await requireBridge(applicationId, row.device_id);
    check(uplink.frm_payload === 'sQ==', 'Invalid BLE bridge heartbeat');
    await refreshAlarmState(row);
    return;
  }
  if (port === 33 || port === 30) {
    const batch = port === 33 ? decodeBridgeBatch(uplink.frm_payload) : { local: null, frames: [uplink.frm_payload] };
    if (port === 33) await requireBridge(applicationId, row.device_id);
    if (!batch.local) await refreshAlarmState(row);
    let failure;
    if (batch.local) {
      try {
        await storeSample(row, batch.local, uplink, receivedAt, true);
      } catch (error) { failure = error; }
    }
    for (const frame of batch.frames) {
      try {
        // Commit the replay counter and the actual reading together.
        const notify = await transaction(async () => {
          const child = await routeBleSample(row, frame, receivedAt);
          await query("UPDATE pulse.alarms SET resolved_at=now(), resolved_by='system', resolved_reason='Device telemetry resumed', updated_at=now() WHERE application_id=$1 AND device_id=$2 AND alarm_type='SYSTEM_OFFLINE' AND resolved_at IS NULL", [applicationId, child.row.device_id]);
          return saveSample(child.row, child.telemetry, uplink, receivedAt, false);
        });
        await notify();
      } catch (error) {
        // A disabled, damaged or repeated child must not discard its siblings.
        if (port === 30 || !(error instanceof ApiError) || error.status >= 500) failure ??= error;
        else console.warn('Skipped BLE batch record', row.device_id, error.errorName);
      }
    }
    if (failure) throw failure;
    return;
  }
  const bridge = row.role === 'ble_bridge' && port === 1;
  const payload = (bridge && bridgeTemperatures(uplink.frm_payload)) || uplink.decoded_payload;
  await storeSample(row, payload, uplink, receivedAt, bridge);
}

async function storeSample(...args) {
  const notify = await transaction(() => saveSample(...args));
  await notify();
}

async function saveSample(row, payload, uplink, receivedAt, bridge) {
  const applicationId = row.application_id;
  let profile = row.profile_id ? await profileDetail(row.profile_id).catch(() => null) : null;
  if (!profile) {
    profile = await defaultProfile();
    await applyProfile(row, profile, 'valid', 'ttn_webhook', 'auto_discovery');
    row = await deviceRow(applicationId, row.device_id);
  }
  check(profile.enabled && profile.status === 'active', 'The assigned sensor profile is disabled or not active', 'failed_precondition', 'profile_inactive');
  check(!row.profile_version || row.profile_version === profile.profile_version, 'The device profile version is outdated; assign the profile again', 'failed_precondition', 'profile_outdated');
  check(!row.configuration_checksum || !profile.schema_checksum || row.configuration_checksum === profile.schema_checksum, 'The device configuration does not match its profile', 'failed_precondition', 'checksum_mismatch');
  const telemetry = enrich(normalizeTelemetry(profile, payload || {}, bridge), uplink);
  if (Array.isArray(payload?.tracking_bridges)) telemetry.tracking_bridges = payload.tracking_bridges;
  let raised = [];
  await learnFields(profile, telemetry);
  if (row.role === 'ble_bridge' && row.telemetry?.bridge_interval_seconds != null)
    telemetry.bridge_interval_seconds = row.telemetry.bridge_interval_seconds;
  if (row.placed) raised = [...(await evaluateAlarms(row, profile, telemetry, receivedAt)), ...(await evaluateHealth(row, profile, telemetry))];
  Object.assign(telemetry, await refreshAlarmState(row));
  await update('end_devices', row.id, { telemetry: JSON.stringify(telemetry), last_seen_at: receivedAt, sleeping_until: null });
  await insert('uplink_messages', { application_id: applicationId, device_id: row.device_id, received_at: receivedAt, decoded_payload: JSON.stringify(telemetry) });
  return () => publishSample(row, raised, telemetry, receivedAt);
}

async function publishSample(row, raised, telemetry, receivedAt) {
  const applicationId = row.application_id;
  for (const alarm of raised) publishAlarm('pulse.alarm.raise', alarm);
  publish('pulse.end_device.telemetry', deviceIds(applicationId, row.device_id), { telemetry, received_at: receivedAt });
  if (raised.length) {
    const place = await one(
      `SELECT b.name AS building, f.name AS floor, z.name AS zone, a.name AS asset FROM pulse.end_devices d
       LEFT JOIN pulse.buildings b ON b.id=d.building_id LEFT JOIN pulse.floors f ON f.id=d.floor_id
       LEFT JOIN pulse.zones z ON z.id=d.zone_id LEFT JOIN pulse.assets a ON a.id=d.asset_id WHERE d.id=$1`,
      [row.id],
    );
    void sendAlarmEmail(row, raised, telemetry, place).catch(err => console.error('Failed to send alarm email:', err.message));
  }
}

export function uplinkRoutes(add) {
  add('POST', '/webhooks/uplink', async context => {
    const expected = env('PULSE_WEBHOOK_SECRET');
    const given = context.request.headers.get(SECRET_HEADER) || '';
    if (!expected) throw new ApiError('unavailable', 'webhook_disabled', 'PULSE_WEBHOOK_SECRET is not configured');
    if (Buffer.byteLength(given) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) throw new ApiError('unauthenticated', 'invalid_webhook_secret', 'Invalid webhook secret');
    await ingestUplink(context.body);
    return {};
  }, { public: true });
}
