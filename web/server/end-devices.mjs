import { randomBytes } from 'node:crypto';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, integer } from './config.mjs';
import { insert, one, pick, query, transaction, update } from './db.mjs';
import { check, notFound, number } from './errors.mjs';
import { csv } from './exports.mjs';
import { deriveDevEui, hex, sanitizeLabel } from './identity.mjs';
import { ID_PATTERN, newId } from './ids.mjs';
import { registerDevice, setFormatter } from './integrations.mjs';
import { masked, maskPaths, placementMessage, premisesIndex, resolvePlacement } from './premises.mjs';
import { profileDetail } from './profiles.mjs';
import { devicePath, enc, isNotFound, tts } from './tts.mjs';
import { linkApplication } from './uplinks.mjs';

// Pulse's part of an end device: where it is placed, its sensor profile, its
// latest telemetry and alarm state. TTS keeps everything else (name, keys,
// sessions, formatters, locations); clients merge the two by device ID.

export const ICONS = ['sensor', 'thermometer', 'humidity', 'energy', 'shield', 'occupancy', 'water', 'meter', 'light', 'door', 'solar'];

export async function deviceRow(applicationId, deviceId) {
  return one('SELECT * FROM pulse.end_devices WHERE application_id=$1 AND device_id=$2', [applicationId, deviceId]);
}
export async function requireDevice(applicationId, deviceId) {
  const row = await deviceRow(applicationId, deviceId);
  if (!row) throw notFound('end device');
  return row;
}

/** Connection state from the last uplink: online, stale, offline or never_connected. */
export function deviceState(row, at = Date.now()) {
  const last = row.last_seen_at ? new Date(row.last_seen_at).getTime() : null;
  const expected = Math.max(Number(row.scheduled_interval) || 0, Number(row.telemetry?.bridge_interval_seconds) || 0);
  const offline = Math.max(1, expected * 3, integer('DEVICE_OFFLINE_AFTER_SECONDS', 86400));
  const stale = Math.max(1, Math.min(offline, Math.max(expected * 2, integer('DEVICE_STALE_AFTER_SECONDS', 300))));
  const age = last == null ? null : Math.max(0, Math.floor((at - last) / 1000));
  const sleepEnd = row.sleeping_until ? new Date(row.sleeping_until).getTime() : null;
  const sleeping = sleepEnd != null && at < sleepEnd + 20 * 60 * 1000;
  return {
    connection_state: age == null ? 'never_connected' : sleeping ? 'online' : age >= offline ? 'offline' : age >= stale ? 'stale' : 'online',
    last_seen_age_seconds: age,
    commissioned: !!row.placed,
    stale_after_seconds: stale,
    offline_after_seconds: offline,
    sleeping_until: row.sleeping_until || null,
  };
}

/** The TTS-style message for a Pulse end device. surface picks display_telemetry fields. */
export function endDeviceMessage(row, { index, profile, surface = 'dashboard' }) {
  const telemetry = row.telemetry || {};
  const fields = (profile?.fields || []).map(field => pick(field, ['field_key', 'label', 'unit', 'data_type', 'display_order', 'precision_digits', 'min_value', 'max_value', 'visible_floor', 'visible_dashboard']));
  // Keep probe labels local to the bridge, never the shared Cayenne profile.
  if (row.role === 'ble_bridge' && (telemetry.temperature_2 != null ||
      (telemetry.temperature_1 != null && telemetry.humidity == null && telemetry.relative_humidity_2 == null))) {
    const template = fields.find(field => field.field_key === 'temperature');
    const probe = (field_key, label) => ({
      visible_floor: true, visible_dashboard: true, ...template,
      field_key, label, data_type: 'number', unit: '°C', precision_digits: 1,
    });
    const others = fields.filter(field => !['temperature', 'temperature_1', 'temperature_2', 'humidity'].includes(field.field_key));
    fields.splice(0, fields.length, probe('temperature_1', 'Ambient temperature'),
      probe('temperature_2', 'Surface temperature'), ...others);
  }
  return {
    ids: { device_id: row.device_id, application_ids: { application_id: row.application_id }, ...(row.dev_eui ? { dev_eui: row.dev_eui } : {}) },
    created_at: row.created_at,
    updated_at: row.updated_at,
    transport: row.transport,
    role: row.role,
    name: row.name,
    map_icon: row.map_icon,
    placed: row.placed,
    placement: row.placed ? placementMessage(row, index) : null,
    profile_ids: profile ? { profile_id: profile.profile_id } : null,
    profile: profile ? pick(profile, ['profile_code', 'profile_name', 'profile_version', 'payload_version', 'node_type', 'capabilities', 'icon_type', 'icon_color']) : null,
    capabilities: profile?.capabilities || row.capabilities || [],
    configuration: { status: row.configuration_status, checksum: row.configuration_checksum, error: row.configuration_error, updated_at: row.configuration_updated_at },
    telemetry,
    telemetry_fields: fields,
    display_telemetry: fields.filter(field => surface === 'all' || field[`visible_${surface}`]).map(field => ({ ...field, value: telemetry[field.field_key] ?? null })),
    alarm_active: row.alarm_active,
    alarm_message: row.alarm_message || 'OK',
    last_seen_at: row.last_seen_at,
    ...deviceState(row),
    ble: row.transport === 'ble' ? { sensor_id: row.ble_sensor_id, bridge_device_ids: { device_id: row.bridge_device_id }, enabled: row.ble_enabled, sequence: row.ble_sequence == null ? null : Number(row.ble_sequence), rssi: row.ble_rssi, sample_age_seconds: row.ble_sample_age } : null,
    tracking: row.role === 'ble_tracker' ? { bridge_count: Number(telemetry.tracking_bridge_count ?? 0), confidence: telemetry.tracking_confidence || 'none', bridges: Array.isArray(telemetry.tracking_bridges) ? telemetry.tracking_bridges : [] } : null,
  };
}

/** Builds messages for many rows, loading each profile once. */
export async function endDeviceMessages(applicationId, rows, surface) {
  const index = await premisesIndex(applicationId);
  const profiles = new Map();
  const result = [];
  for (const row of rows) {
    if (row.profile_id && !profiles.has(row.profile_id)) profiles.set(row.profile_id, await profileDetail(row.profile_id).catch(() => null));
    result.push(endDeviceMessage(row, { index, profile: profiles.get(row.profile_id) ?? null, surface }));
  }
  return result;
}

/** The profile new devices start with: Cayenne LPP when active, else the first active one. */
export async function defaultProfile() {
  const row = await one("SELECT id FROM pulse.profiles WHERE enabled AND status='active' ORDER BY (profile_code='CAYENNE_LPP_V1') DESC, created_at LIMIT 1");
  check(row, 'No active sensor profile is available', 'failed_precondition', 'no_active_profile');
  return profileDetail(row.id);
}

/** Creates a Pulse device row (unplaced), if there is none yet. */
export async function createDeviceRow(applicationId, deviceId, values = {}) {
  await query(`INSERT INTO pulse.end_devices (created_at, updated_at, application_id, device_id, dev_eui, transport, role, placed, alarm_active, alarm_message)
    VALUES (now(), now(), $1, $2, $3, $4, 'sensor', false, false, 'OK') ON CONFLICT (application_id, device_id) DO NOTHING`, [applicationId, deviceId, values.dev_eui ?? null, values.transport ?? 'lorawan']);
  return deviceRow(applicationId, deviceId);
}

/** The Pulse row of a TTS device, created on first use (TTS must know the device). */
export async function ensureDevice(context, applicationId, deviceId) {
  const existing = await deviceRow(applicationId, deviceId);
  if (existing) return existing;
  let device;
  try { device = await tts(context.session, 'GET', `${devicePath(applicationId, deviceId)}?field_mask=ids`); } catch (error) {
    if (isNotFound(error)) throw notFound('end device');
    throw error;
  }
  return createDeviceRow(applicationId, deviceId, { dev_eui: device.ids?.dev_eui });
}

/** Points the device at a profile: resets profile alarms and records the change. */
export async function applyProfile(row, profile, status, actor = 'system', source = 'profile_assignment') {
  await transaction(async () => {
    if (row.profile_id && (row.profile_id !== profile.id || row.profile_version !== profile.profile_version)) {
      await query("UPDATE pulse.alarms SET resolved_at=now(), resolved_by='system', resolved_reason='Device profile changed', updated_at=now() WHERE application_id=$1 AND device_id=$2 AND source='profile' AND resolved_at IS NULL", [row.application_id, row.device_id]);
      await query('DELETE FROM pulse.alarm_rule_states WHERE application_id=$1 AND device_id=$2', [row.application_id, row.device_id]);
    }
    await update('end_devices', row.id, { profile_id: profile.id, profile_version: profile.profile_version, capabilities: profile.capabilities, configuration_status: status, configuration_checksum: profile.schema_checksum || '', configuration_error: null, configuration_updated_at: new Date() });
    await insert('end_device_configurations', { application_id: row.application_id, device_id: row.device_id, profile_id: profile.id, profile_version: profile.profile_version, configuration_status: status, configuration_checksum: profile.schema_checksum || '', source, requested_by: actor });
  });
}

/** Assigns a profile and sets the matching formatter in TTS for the user. */
export async function assignProfile(context, row, profile) {
  check(profile.enabled && profile.status === 'active' && profile.fields.length, 'Choose an enabled, active sensor profile with telemetry fields', 'failed_precondition', 'profile_inactive');
  await applyProfile(row, profile, 'formatter_pending', context.session.user_id);
  if (row.transport === 'ble') {
    await query("UPDATE pulse.end_devices SET configuration_status='applied' WHERE id=$1", [row.id]);
  } else {
    try {
      await setFormatter(context.session, row.application_id, row.device_id, profile);
      await query("UPDATE pulse.end_devices SET configuration_status='applied' WHERE id=$1 AND profile_id=$2", [row.id, profile.id]);
    } catch (error) {
      await query('UPDATE pulse.end_devices SET configuration_error=$2 WHERE id=$1', [row.id, error.message?.slice(0, 300) || 'The formatter could not be set in TTS']);
    }
  }
  await audit(context, 'device_profile_changed', 'end_device', row.device_id, { profile_code: profile.profile_code }, row.application_id);
}

const PATHS = ['name', 'placement', 'map_icon', 'profile_ids', 'capabilities', 'role'];

async function setPlacement(context, row, placement) {
  if (placement == null) return { placed: false, building_id: null, floor_id: null, zone_id: null, asset_id: null, x: null, y: null };
  const resolved = await resolvePlacement(row.application_id, placement);
  // x/y are floor plan pixels; on the site map TTS keeps a device's position
  // (locations.user), so Pulse keeps one only for devices TTS does not know (BLE).
  const own = resolved.floor_id || row.transport === 'ble';
  return { placed: true, ...resolved, x: own ? number(placement.x, 'placement.x', { optional: true }) : null, y: own ? number(placement.y, 'placement.y', { optional: true }) : null };
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && ch === ',') { row.push(cell); cell = ''; }
    else if (!quoted && ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  check(!quoted, 'Unterminated CSV field');
  const headers = rows.shift()?.map(header => header.replace(/^﻿/, '').trim()) || [];
  return rows.filter(cells => cells.some(Boolean)).map(cells => Object.fromEntries(headers.map((key, i) => [key, (cells[i] || '').trim()])));
}

/** Registers a device in TTS and gives it a Pulse profile and placement. */
async function provision(context, applicationId, data) {
  const mac = hex(data.chip_mac, 12, 'chip_mac').toLowerCase();
  const device = {
    device_id: data.device_id || `node-${mac}`,
    dev_eui: deriveDevEui(mac),
    join_eui: hex(env('JOIN_EUI', '0000000000000000'), 16, 'JOIN_EUI'),
    app_key: hex(env('LORAWAN_APP_KEY'), 32, 'LORAWAN_APP_KEY'),
    name: String(data.name || '').trim() || null,
  };
  check(ID_PATTERN.test(device.device_id), 'Invalid device ID');
  const profile = await profileDetail(data.profile_ids?.profile_id || '');
  check(profile.enabled && profile.status === 'active', 'The sensor profile must be enabled and active', 'failed_precondition', 'profile_inactive');
  for (const field of ['profile_code', 'profile_version', 'payload_version', 'payload_encoder_key', 'uplink_interval_seconds', 'node_type']) {
    if (data[field] !== undefined) check(data[field] === profile[field], `${field} does not match the sensor profile`, 'failed_precondition', 'profile_mismatch');
  }
  await registerDevice(context.session, applicationId, { ...device, name: device.name || profile.profile_name }, profile);
  const row = await createDeviceRow(applicationId, device.device_id, { dev_eui: device.dev_eui });
  await update('end_devices', row.id, await setPlacement(context, row, data.placement ?? null));
  await applyProfile(row, profile, 'applied', context.session.user_id, 'provisioning');
  await query("UPDATE pulse.enrollment_candidates SET status='awaiting_join', decided_by=$3, decided_at=now(), registration_error=NULL, online_at=NULL, updated_at=now() WHERE application_id=$1 AND dev_eui=$2", [applicationId, device.dev_eui, context.session.user_id]);
  await audit(context, 'device_provisioned', 'end_device', device.device_id, { profile_code: profile.profile_code }, applicationId);
  return { ...device, profile_ids: { profile_id: profile.profile_id }, ...pick(profile, ['profile_code', 'profile_name', 'profile_version', 'node_type', 'capabilities', 'payload_version', 'payload_encoder_key', 'uplink_interval_seconds']), firmware_version: data.firmware_version || '1.0.0', configuration_checksum: profile.schema_checksum || '' };
}

export function endDeviceRoutes(add) {
  const base = '/applications/{application_id}/devices';
  add('GET', base, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesRead);
    void linkApplication(context.session, applicationId);
    const rows = await query('SELECT * FROM pulse.end_devices WHERE application_id=$1 ORDER BY device_id', [applicationId]);
    return { end_devices: (await endDeviceMessages(applicationId, rows, context.query.get('surface') || 'dashboard')).map(message => masked(message, context.query)) };
  });
  add('GET', `${base}/{device_id}`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesRead);
    const row = await requireDevice(applicationId, context.params.device_id);
    return masked((await endDeviceMessages(applicationId, [row], context.query.get('surface') || 'all'))[0], context.query);
  });
  // Sets fields of the Pulse part, creating it for a TTS device on first use.
  add('PUT', `${base}/{device_id}`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const paths = maskPaths(context.body, PATHS);
    const message = context.body.end_device || {};
    let row = await ensureDevice(context, applicationId, context.params.device_id);
    const values = {};
    if (paths.includes('name')) {
      const label = message.name == null || message.name === '' ? null : sanitizeLabel(message.name);
      check(message.name == null || message.name === '' || label != null, 'name must be 1-48 characters (letters, numbers, spaces, _ . - / #)');
      values.name = label;
    }
    if (paths.includes('placement')) Object.assign(values, await setPlacement(context, row, message.placement));
    if (paths.includes('map_icon')) {
      check(message.map_icon == null || ICONS.includes(message.map_icon), 'Invalid map icon');
      values.map_icon = message.map_icon ?? null;
    }
    if (paths.includes('capabilities')) {
      check(!row.profile_id, 'Capabilities come from the assigned sensor profile', 'failed_precondition', 'profile_controlled');
      check(Array.isArray(message.capabilities) && message.capabilities.every(value => /^[a-z][a-z0-9_]*$/.test(value)), 'Invalid capabilities');
      values.capabilities = [...new Set(message.capabilities)];
    }
    if (paths.includes('role')) {
      check(row.transport === 'ble', 'Indoor tracker mode is available for BLE devices', 'failed_precondition', 'not_ble');
      check(['sensor', 'ble_tracker'].includes(message.role), 'role must be sensor or ble_tracker');
      values.role = message.role;
    }
    if (Object.keys(values).length) row = await update('end_devices', row.id, values);
    if (paths.includes('profile_ids')) await assignProfile(context, row, await profileDetail(message.profile_ids?.profile_id || ''));
    await audit(context, 'update_end_device', 'end_device', row.device_id, { paths }, applicationId);
    return (await endDeviceMessages(applicationId, [await requireDevice(applicationId, row.device_id)], 'all'))[0];
  });
  // Removes the Pulse part; the client deletes the TTS parts like the Console does.
  add('DELETE', `${base}/{device_id}`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const row = await requireDevice(applicationId, context.params.device_id);
    check(!(await one('SELECT 1 FROM pulse.end_devices WHERE application_id=$1 AND bridge_device_id=$2', [applicationId, row.device_id])), "Reassign or remove the bridge's BLE sensors first", 'failed_precondition', 'bridge_in_use');
    await transaction(async () => {
      await query("UPDATE pulse.alarms SET resolved_at=now(), resolved_by=$3, resolved_reason='Device deleted', updated_at=now() WHERE application_id=$1 AND device_id=$2 AND resolved_at IS NULL", [applicationId, row.device_id, context.session.user_id]);
      for (const table of ['alarm_rule_states', 'alarm_rule_overrides', 'ble_sightings', 'ble_downlinks']) await query(`DELETE FROM pulse.${table} WHERE application_id=$1 AND device_id=$2`, [applicationId, row.device_id]);
      await query('DELETE FROM pulse.end_devices WHERE id=$1', [row.id]);
      await query("UPDATE pulse.enrollment_candidates SET status='rejected', decided_by=$3, decided_at=now(), updated_at=now() WHERE application_id=$1 AND device_id=$2", [applicationId, row.device_id, context.session.user_id]);
    });
    await audit(context, 'delete_end_device', 'end_device', row.device_id, {}, applicationId);
    return {};
  });

  add('GET', `${base}/{device_id}/uplink_messages`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.traffic);
    const conditions = ['application_id=$1', 'device_id=$2'];
    const args = [applicationId, context.params.device_id];
    for (const [key, operator] of [['after', '>='], ['before', '<=']]) {
      const value = context.query.get(key);
      if (!value) continue;
      const time = new Date(/^\d+$/.test(value) ? Number(value) : value);
      check(!Number.isNaN(time.getTime()), `${key} must be a timestamp`);
      args.push(time);
      conditions.push(`received_at ${operator} $${args.length}`);
    }
    const limit = Math.min(5000, Math.max(1, Number(context.query.get('limit')) || 100));
    const order = context.query.get('order') === '-received_at' ? 'DESC' : 'ASC';
    const rows = await query(`SELECT received_at, decoded_payload FROM pulse.uplink_messages WHERE ${conditions.join(' AND ')} ORDER BY received_at ${order} LIMIT ${limit}`, args);
    return { uplink_messages: rows.map(row => ({ end_device_ids: { device_id: context.params.device_id, application_ids: { application_id: applicationId } }, received_at: row.received_at, decoded_payload: row.decoded_payload })) };
  });

  // Alarm rules of the device's profile, with this device's overrides applied.
  const { describeRules, setOverride, deleteOverride } = OVERRIDES;
  add('GET', `${base}/{device_id}/alarm_rules`, async context => {
    await requireRights(context, context.params.application_id, RIGHTS.devicesRead);
    return describeRules(await requireDevice(context.params.application_id, context.params.device_id));
  });
  add('PUT', `${base}/{device_id}/alarm_rules/{rule_code}`, async context => {
    await requireRights(context, context.params.application_id, RIGHTS.devicesWrite);
    return setOverride(context, await requireDevice(context.params.application_id, context.params.device_id), context.params.rule_code.toUpperCase(), context.body.alarm_rule || {});
  });
  add('DELETE', `${base}/{device_id}/alarm_rules/{rule_code}`, async context => {
    await requireRights(context, context.params.application_id, RIGHTS.devicesWrite);
    return deleteOverride(context, await requireDevice(context.params.application_id, context.params.device_id), context.params.rule_code.toUpperCase());
  });

  add('POST', '/applications/{application_id}/provision', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    return provision(context, applicationId, context.body.end_device || {});
  });

  // Registers many devices from a CSV: dev_eui, profile_id, building, floor[, zone, app_key, name].
  add('POST', `${base}/import`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite, RIGHTS.write);
    const file = (await context.request.formData()).get('file');
    check(file && typeof file.text === 'function' && file.size <= 2 * 1024 * 1024, 'Upload a CSV file up to 2 MB');
    const rows = parseCsv(await file.text());
    check(rows.length <= 1000, 'Import at most 1000 devices at a time');
    let imported = 0;
    const errors = [];
    const findOrCreate = async (table, column, where, values) => {
      const found = await one(`SELECT * FROM pulse.${table} WHERE application_id=$1 AND ${Object.keys(where).map((key, i) => `${key}=$${i + 2}`).join(' AND ')}`, [applicationId, ...Object.values(where)]);
      if (found) return found;
      return insert(table, { application_id: applicationId, [column]: await newId(table, column, applicationId, null, where.name), ...where, ...values });
    };
    for (const [index, row] of rows.entries()) {
      try {
        const devEui = hex(row.dev_eui, 16, 'dev_eui');
        const profile = await profileDetail(row.profile_id || '');
        check(row.building && row.floor, 'building and floor are required');
        const building = await findOrCreate('buildings', 'building_id', { name: row.building }, {});
        const floor = await findOrCreate('floors', 'floor_id', { name: row.floor, building_id: building.id }, {});
        const zone = row.zone ? await findOrCreate('zones', 'zone_id', { name: row.zone, floor_id: floor.id }, {}) : null;
        const deviceId = `node-${devEui.toLowerCase()}`;
        await registerDevice(context.session, applicationId, { device_id: deviceId, dev_eui: devEui, join_eui: hex(env('JOIN_EUI', '0000000000000000'), 16, 'JOIN_EUI'), app_key: row.app_key ? hex(row.app_key, 32, 'app_key') : randomBytes(16).toString('hex').toUpperCase(), name: row.name || deviceId }, profile);
        const device = await createDeviceRow(applicationId, deviceId, { dev_eui: devEui });
        await update('end_devices', device.id, { placed: true, building_id: building.id, floor_id: floor.id, zone_id: zone?.id ?? null });
        await applyProfile(device, profile, 'applied', context.session.user_id, 'bulk_import');
        imported++;
      } catch (error) {
        errors.push(`Row ${index + 2}: ${error.body?.message || error.message || 'Invalid or conflicting device data'}`);
      }
    }
    await audit(context, 'bulk_import_devices', 'application', applicationId, { imported, failed: errors.length }, applicationId);
    return { imported, errors };
  });

  // Device inventory for spreadsheets, with names from TTS.
  add('GET', '/applications/{application_id}/devices.csv', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesRead);
    const ttsDevices = (await tts(context.session, 'GET', `/api/v3/applications/${enc(applicationId)}/devices?field_mask=name,last_seen_at&limit=10000`)).end_devices || [];
    const rows = await endDeviceMessages(applicationId, await query('SELECT * FROM pulse.end_devices WHERE application_id=$1 ORDER BY device_id', [applicationId]), 'all');
    const names = new Map(ttsDevices.map(device => [device.ids.device_id, device.name]));
    return csv(rows.map(device => ({
      device_id: device.ids.device_id, name: names.get(device.ids.device_id) || device.name || '', dev_eui: device.ids.dev_eui || '', transport: device.transport,
      building: device.placement?.building_ids?.building_id || '', floor: device.placement?.floor_ids?.floor_id || '', zone: device.placement?.zone_ids?.zone_id || '', asset: device.placement?.asset_ids?.asset_id || '',
      profile_code: device.profile?.profile_code || '', connection_state: device.connection_state, last_seen_at: device.last_seen_at, alarm_message: device.alarm_message, telemetry: device.telemetry,
    })), `${applicationId}-devices.csv`);
  });
}

// --- Per-device alarm rule overrides ---
async function overridesOf(row) {
  return query('SELECT * FROM pulse.alarm_rule_overrides WHERE application_id=$1 AND device_id=$2', [row.application_id, row.device_id]);
}
/** Profile rules with this device's overrides applied (used by alarm evaluation too). */
export async function effectiveRules(row, profile) {
  const overrides = await overridesOf(row);
  return (profile?.rules || []).map(rule => {
    const override = overrides.find(item => item.rule_code === rule.rule_code);
    const effective = { ...rule };
    if (override?.threshold_value != null) effective.threshold_value = Number(override.threshold_value);
    if (override?.threshold_value_2 != null) effective.threshold_value_2 = Number(override.threshold_value_2);
    if (override?.enabled != null) effective.enabled = override.enabled;
    return effective;
  });
}
const NUMERIC = ['>', '>=', '<', '<=', 'between', 'outside'];
const OVERRIDES = {
  async describeRules(row) {
    const profile = row.profile_id ? await profileDetail(row.profile_id) : null;
    const overrides = await overridesOf(row);
    const effective = await effectiveRules(row, profile);
    return {
      end_device_ids: { device_id: row.device_id, application_ids: { application_id: row.application_id } },
      profile_ids: profile ? { profile_id: profile.profile_id } : null,
      profile_name: profile?.profile_name ?? null,
      alarm_rules: (profile?.rules || []).map((rule, i) => {
        const override = overrides.find(item => item.rule_code === rule.rule_code);
        const field = profile.fields.find(item => item.field_key === rule.field_key);
        return {
          ...rule, field_label: field?.label || rule.field_key, unit: field?.unit ?? null, numeric: NUMERIC.includes(rule.operator), needs_second_threshold: ['between', 'outside'].includes(rule.operator),
          defaults: rule, effective: effective[i],
          override: override ? { threshold_value: override.threshold_value == null ? null : Number(override.threshold_value), threshold_value_2: override.threshold_value_2 == null ? null : Number(override.threshold_value_2), enabled: override.enabled, note: override.note, updated_by: override.updated_by, updated_at: override.updated_at } : null,
        };
      }),
      stale_overrides: overrides.filter(override => !profile?.rules.some(rule => rule.rule_code === override.rule_code)).map(override => ({ rule_code: override.rule_code, note: override.note })),
    };
  },
  async setOverride(context, row, ruleCode, data) {
    check(row.profile_id, 'Assign a sensor profile before setting thresholds', 'failed_precondition', 'no_profile');
    const profile = await profileDetail(row.profile_id);
    const rule = profile.rules.find(item => item.rule_code === ruleCode);
    if (!rule) throw notFound('alarm rule');
    const optional = value => (value === '' || value == null ? null : Number(value));
    const values = { threshold_value: optional(data.threshold_value), threshold_value_2: optional(data.threshold_value_2), enabled: data.enabled == null || data.enabled === '' ? null : !!data.enabled, note: String(data.note || '').trim(), updated_by: context.session.user_id };
    check(values.note.length <= 200, 'note must not exceed 200 characters');
    for (const key of ['threshold_value', 'threshold_value_2']) if (values[key] != null) check(Number.isFinite(values[key]), `${key} must be a number`);
    if (values.threshold_value != null || values.threshold_value_2 != null) check(NUMERIC.includes(rule.operator), 'This rule does not compare numeric thresholds');
    if (['between', 'outside'].includes(rule.operator)) check((values.threshold_value ?? rule.threshold_value) <= (values.threshold_value_2 ?? rule.threshold_value_2), 'The lower threshold cannot exceed the upper threshold');
    await query(`INSERT INTO pulse.alarm_rule_overrides (created_at, updated_at, application_id, device_id, rule_code, threshold_value, threshold_value_2, enabled, note, updated_by)
      VALUES (now(), now(), $1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (application_id, device_id, rule_code) DO UPDATE SET threshold_value=excluded.threshold_value, threshold_value_2=excluded.threshold_value_2, enabled=excluded.enabled, note=excluded.note, updated_by=excluded.updated_by, updated_at=now()`,
    [row.application_id, row.device_id, ruleCode, values.threshold_value, values.threshold_value_2, values.enabled, values.note, values.updated_by]);
    await audit(context, 'alarm_rule_override_updated', 'end_device', row.device_id, { rule_code: ruleCode, ...values }, row.application_id);
    return (await OVERRIDES.describeRules(row)).alarm_rules.find(item => item.rule_code === ruleCode);
  },
  async deleteOverride(context, row, ruleCode) {
    await query('DELETE FROM pulse.alarm_rule_overrides WHERE application_id=$1 AND device_id=$2 AND rule_code=$3', [row.application_id, row.device_id, ruleCode]);
    await audit(context, 'alarm_rule_override_deleted', 'end_device', row.device_id, { rule_code: ruleCode }, row.application_id);
    return {};
  },
};
