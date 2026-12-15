import { createHash } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { requireAdmin } from './auth.mjs';
import { audit } from './audit.mjs';
import { insert, one, pick, query, transaction, update } from './db.mjs';
import { ApiError, check, notFound } from './errors.mjs';
import { slug } from './ids.mjs';
import { masked, maskPaths } from './premises.mjs';

// The device library: sensor profiles (telemetry fields, alarm rules, payload
// formatter), the hardware sensor catalog and firmware driver modules. A
// profile's formatter uses TTS's own fields: formatters.up_formatter(_parameter).

const keyPattern = /^[a-z][a-z0-9_]*$/;
const codePattern = /^[A-Z][A-Z0-9_]*$/;
const FORMATTERS = ['FORMATTER_NONE', 'FORMATTER_JAVASCRIPT', 'FORMATTER_CAYENNELPP'];
const NUMERIC = ['>', '>=', '<', '<=', 'between', 'outside'];
const canonical = value => (Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value);
const checksum = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const num = value => (value == null ? null : Number(value));

/** A profile with its fields, rules and sensors, by uuid, profile_id or profile_code. */
export async function profileDetail(key) {
  const row = await one('SELECT * FROM pulse.profiles WHERE id::text=$1 OR profile_id=$1 OR profile_code=$1', [String(key)]);
  if (!row) throw notFound('profile');
  const fields = (await query('SELECT * FROM pulse.profile_fields WHERE profile_id=$1 ORDER BY display_order, payload_order, field_key', [row.id])).map(field => ({
    ...pick(field, ['field_key', 'label', 'unit', 'data_type', 'payload_order', 'byte_offset', 'byte_length', 'signed', 'endianness', 'required', 'nullable', 'display_order', 'precision_digits', 'visible_floor', 'visible_dashboard', 'default_value', 'auto_learned']),
    scale: num(field.scale), min_value: num(field.min_value), max_value: num(field.max_value),
  }));
  const rules = (await query('SELECT * FROM pulse.profile_rules WHERE profile_id=$1 ORDER BY rule_code', [row.id])).map(rule => ({
    ...pick(rule, ['rule_code', 'field_key', 'operator', 'expected_boolean', 'expected_text', 'severity', 'alarm_type', 'message_template', 'debounce_seconds', 'cooldown_seconds', 'auto_resolve', 'enabled']),
    threshold_value: num(rule.threshold_value), threshold_value_2: num(rule.threshold_value_2),
  }));
  const sensors = (await query(`SELECT r.*, s.sensor_id AS sensor_ref, s.sensor_code, s.manufacturer, s.model, s.protocol AS sensor_protocol, s.enabled AS sensor_enabled,
      m.module_id AS module_ref, m.module_key, m.display_name AS module_display_name, m.driver_class, m.protocol AS module_protocol, m.enabled AS module_enabled, m.library_name, m.library_version, m.supported_board
    FROM pulse.profile_sensors r JOIN pulse.sensors s ON s.id=r.sensor_id LEFT JOIN pulse.firmware_modules m ON m.id=r.firmware_module_id
    WHERE r.profile_id=$1 ORDER BY r.display_order`, [row.id])).map(sensor => ({
    sensor_ids: { sensor_id: sensor.sensor_ref },
    module_ids: sensor.module_ref ? { module_id: sensor.module_ref } : null,
    ...pick(sensor, ['role', 'required', 'configuration', 'display_order', 'sensor_code', 'manufacturer', 'model', 'sensor_protocol', 'sensor_enabled', 'module_key', 'module_display_name', 'driver_class', 'module_protocol', 'module_enabled', 'library_name', 'library_version', 'supported_board']),
  }));
  const devices = await one('SELECT count(*)::int AS n FROM pulse.end_devices WHERE profile_id=$1', [row.id]);
  return { ...row, fields, rules, sensors, end_device_count: devices.n, can_delete: !row.is_system && !devices.n };
}

export function profileMessage(profile) {
  return {
    ids: { profile_id: profile.profile_id },
    created_at: profile.created_at,
    updated_at: profile.updated_at,
    ...pick(profile, ['profile_code', 'profile_name', 'profile_version', 'node_type', 'description', 'capabilities', 'configuration_schema', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'tb_device_profile_name', 'icon_type', 'icon_color', 'status', 'enabled', 'is_system', 'schema_checksum', 'fields', 'rules', 'sensors', 'end_device_count', 'can_delete']),
    formatters: { up_formatter: profile.formatter_type, up_formatter_parameter: profile.formatter_parameter },
  };
}

/** Validates a profile message; returns the normalized definition and errors. */
export async function validateProfile(data, excludeId = null, allowEmptySensors = false) {
  const errors = [];
  const ok = (condition, message) => { if (!condition) errors.push(message); };
  const int = (value, field, min, max) => { const n = Number(value); ok(Number.isInteger(n) && n >= min && n <= max, `${field} must be an integer between ${min} and ${max}`); return n; };
  const flag = (value, fallback) => (value == null ? fallback : !!value);
  const formatters = data.formatters || {};
  const normalized = {
    profile_code: String(data.profile_code || '').trim().toUpperCase(),
    profile_name: String(data.profile_name || '').trim(),
    profile_version: int(data.profile_version ?? 1, 'profile_version', 1, 9999),
    node_type: String(data.node_type || '').trim().toLowerCase(),
    description: String(data.description || '').trim(),
    capabilities: Array.isArray(data.capabilities) ? [...new Set(data.capabilities.map(value => String(value).trim()).filter(Boolean))] : [],
    configuration_schema: data.configuration_schema || {},
    payload_encoder_key: String(data.payload_encoder_key || '').trim().toLowerCase(),
    payload_version: int(data.payload_version ?? 1, 'payload_version', 1, 9999),
    f_port: int(data.f_port ?? 1, 'f_port', 1, 223),
    uplink_interval_seconds: int(data.uplink_interval_seconds ?? 60, 'uplink_interval_seconds', 5, 86400),
    formatters: { up_formatter: formatters.up_formatter || 'FORMATTER_JAVASCRIPT', up_formatter_parameter: String(formatters.up_formatter_parameter || '').trim() },
    tb_device_profile_name: data.tb_device_profile_name || null,
    icon_type: data.icon_type || 'default',
    icon_color: data.icon_color || null,
    status: data.status || 'draft',
    enabled: flag(data.enabled, true),
    fields: [], sensors: [], rules: [],
  };
  ok(codePattern.test(normalized.profile_code), 'profile_code must start with an uppercase letter and contain only A-Z, 0-9 and underscores');
  ok(normalized.profile_name.length > 0 && normalized.profile_name.length <= 120, 'profile_name is required and must not exceed 120 characters');
  ok(keyPattern.test(normalized.node_type), 'Invalid node_type');
  ok(keyPattern.test(normalized.payload_encoder_key), 'Invalid payload_encoder_key');
  ok(normalized.capabilities.length && normalized.capabilities.every(c => keyPattern.test(c)), 'At least one valid capability is required');
  ok(normalized.configuration_schema && typeof normalized.configuration_schema === 'object' && !Array.isArray(normalized.configuration_schema), 'configuration_schema must be a JSON object');
  ok(['draft', 'active', 'deprecated', 'archived'].includes(normalized.status), 'Invalid profile status');
  ok(FORMATTERS.includes(normalized.formatters.up_formatter), 'Invalid formatters.up_formatter');
  ok(normalized.formatters.up_formatter !== 'FORMATTER_JAVASCRIPT' || normalized.formatters.up_formatter_parameter.includes('decodeUplink'), 'A JavaScript formatter must contain a decodeUplink function');
  const existing = await one('SELECT id FROM pulse.profiles WHERE profile_code=$1 OR profile_id=$2', [normalized.profile_code, slug(normalized.profile_code)]);
  ok(!existing || existing.id === excludeId, 'profile_code already exists');

  const fieldKeys = new Set();
  for (const [index, raw] of (Array.isArray(data.fields) ? data.fields : []).entries()) {
    const field = {
      ...pick(raw, ['field_key', 'label', 'unit', 'byte_offset', 'byte_length', 'precision_digits', 'min_value', 'max_value', 'default_value']),
      data_type: raw.data_type || 'number', payload_order: raw.payload_order ?? index + 1, scale: raw.scale ?? 1, endianness: raw.endianness || 'big', display_order: raw.display_order ?? index + 1,
      signed: flag(raw.signed, false), required: flag(raw.required, true), nullable: flag(raw.nullable, false), visible_floor: flag(raw.visible_floor, true), visible_dashboard: flag(raw.visible_dashboard, true), auto_learned: flag(raw.auto_learned, false),
    };
    ok(keyPattern.test(field.field_key || ''), `fields[${index}].field_key is invalid`);
    ok(!fieldKeys.has(field.field_key), `Duplicate field_key: ${field.field_key}`);
    fieldKeys.add(field.field_key);
    ok(!!String(field.label || '').trim(), `fields[${index}].label is required`);
    ok(['number', 'integer', 'boolean', 'string', 'json'].includes(field.data_type), `fields[${index}].data_type is invalid`);
    ok(['big', 'little'].includes(field.endianness), `fields[${index}].endianness is invalid`);
    ok(Number.isFinite(Number(field.scale)), `fields[${index}].scale must be numeric`);
    for (const [key, min, max] of [['byte_offset', 0, 65535], ['byte_length', 1, 65535], ['precision_digits', 0, 8], ['payload_order', 1, 65535], ['display_order', 0, 65535]]) {
      if (field[key] != null) ok(Number.isInteger(Number(field[key])) && Number(field[key]) >= min && Number(field[key]) <= max, `fields[${index}].${key} is invalid`);
    }
    ok(field.min_value == null || field.max_value == null || Number(field.min_value) <= Number(field.max_value), `fields[${index}].min_value exceeds max_value`);
    normalized.fields.push(field);
  }
  ok(normalized.fields.length, 'At least one telemetry field is required');

  for (const [index, raw] of (Array.isArray(data.sensors) ? data.sensors : []).entries()) {
    const sensor = { sensor_id: raw.sensor_ids?.sensor_id, module_id: raw.module_ids?.module_id, role: raw.role || 'primary', required: flag(raw.required, true), configuration: raw.configuration || {}, display_order: raw.display_order ?? index + 1 };
    ok(!!(await one('SELECT 1 FROM pulse.sensors WHERE sensor_id=$1', [sensor.sensor_id || ''])), `Unknown sensor: ${sensor.sensor_id}`);
    ok(!sensor.module_id || !!(await one('SELECT 1 FROM pulse.firmware_modules WHERE module_id=$1', [sensor.module_id])), `Unknown firmware module: ${sensor.module_id}`);
    ok(keyPattern.test(sensor.role), 'Invalid sensor role');
    ok(!normalized.sensors.some(s => s.sensor_id === sensor.sensor_id && s.role === sensor.role), 'Duplicate sensor and role combination');
    normalized.sensors.push(sensor);
  }
  ok(normalized.sensors.length || allowEmptySensors, 'At least one physical or compatibility sensor component is required');

  for (const [index, raw] of (Array.isArray(data.rules) ? data.rules : []).entries()) {
    const rule = {
      ...pick(raw, ['rule_code', 'field_key', 'operator', 'threshold_value', 'threshold_value_2', 'expected_boolean', 'expected_text', 'message_template']),
      severity: raw.severity || 'warning', alarm_type: raw.alarm_type || normalized.node_type,
      debounce_seconds: int(raw.debounce_seconds ?? 0, `rules[${index}].debounce_seconds`, 0, 86400),
      cooldown_seconds: int(raw.cooldown_seconds ?? 300, `rules[${index}].cooldown_seconds`, 0, 604800),
      auto_resolve: flag(raw.auto_resolve, true), enabled: flag(raw.enabled, true),
    };
    ok(codePattern.test(rule.rule_code || ''), 'Invalid rule_code');
    ok(!normalized.rules.some(r => r.rule_code === rule.rule_code), 'Duplicate rule_code');
    ok(fieldKeys.has(rule.field_key), 'Rule field does not exist');
    ok(['>', '>=', '<', '<=', '==', '!=', 'between', 'outside', 'contains', 'is_true', 'is_false'].includes(rule.operator), 'Invalid alarm operator');
    ok(['critical', 'warning', 'info'].includes(rule.severity), 'Invalid severity');
    ok(!!rule.message_template, 'message_template is required');
    if (NUMERIC.includes(rule.operator)) ok(rule.threshold_value != null && Number.isFinite(Number(rule.threshold_value)), 'Alarm threshold is required');
    if (['between', 'outside'].includes(rule.operator)) ok(rule.threshold_value_2 != null && Number(rule.threshold_value) <= Number(rule.threshold_value_2), 'Alarm requires ordered threshold values');
    if (rule.operator === 'contains') ok(rule.expected_text != null, 'expected_text is required');
    if (['==', '!='].includes(rule.operator)) ok(rule.threshold_value != null || rule.expected_boolean != null || rule.expected_text != null, 'Rule requires a comparison value');
    normalized.rules.push(rule);
  }
  const { status, enabled, ...schema } = normalized;
  return { valid: !errors.length, errors, normalized, schema_checksum: errors.length ? null : checksum(schema) };
}

/** Creates (previous null) or replaces a profile definition. */
async function saveProfile(context, data, previous = null, allowEmptySensors = false) {
  const validation = await validateProfile(data, previous?.id ?? null, allowEmptySensors);
  if (!validation.valid) throw new ApiError('invalid_argument', 'invalid_profile', validation.errors.join('; '), { errors: validation.errors });
  const p = validation.normalized;
  const user = context.session.user_id;
  return transaction(async () => {
    const values = {
      ...pick(p, ['profile_code', 'profile_name', 'profile_version', 'node_type', 'description', 'capabilities', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'tb_device_profile_name', 'icon_type', 'icon_color', 'status', 'enabled']),
      profile_id: previous?.profile_id ?? slug(p.profile_code),
      configuration_schema: JSON.stringify(p.configuration_schema),
      formatter_type: p.formatters.up_formatter,
      formatter_parameter: p.formatters.up_formatter_parameter,
      schema_checksum: validation.schema_checksum,
      updated_by: user,
    };
    const row = previous ? await update('profiles', previous.id, values) : await insert('profiles', { ...values, is_system: false, created_by: user });
    for (const table of ['profile_fields', 'profile_rules', 'profile_sensors']) await query(`DELETE FROM pulse.${table} WHERE profile_id=$1`, [row.id]);
    for (const field of p.fields) await insert('profile_fields', { ...field, profile_id: row.id, default_value: JSON.stringify(field.default_value ?? null) });
    for (const rule of p.rules) await insert('profile_rules', { ...rule, profile_id: row.id });
    for (const sensor of p.sensors) {
      await insert('profile_sensors', {
        profile_id: row.id,
        sensor_id: (await one('SELECT id FROM pulse.sensors WHERE sensor_id=$1', [sensor.sensor_id])).id,
        firmware_module_id: sensor.module_id ? (await one('SELECT id FROM pulse.firmware_modules WHERE module_id=$1', [sensor.module_id])).id : null,
        ...pick(sensor, ['role', 'required', 'display_order']),
        configuration: JSON.stringify(sensor.configuration),
      });
    }
    await query('INSERT INTO pulse.profile_versions (created_at, updated_at, profile_id, version, snapshot, change_note, created_by) VALUES (now(), now(), $1, $2, $3, $4, $5) ON CONFLICT (profile_id, version) DO UPDATE SET snapshot=excluded.snapshot, updated_at=now()', [row.id, p.profile_version, JSON.stringify(p), data.change_note || (previous ? 'Profile updated' : 'Profile created'), user]);
    await audit(context, previous ? 'update_profile' : 'create_profile', 'profile', row.profile_id, { profile_code: row.profile_code });
    return profileDetail(row.id);
  });
}

// Message fields a profile update may set; the rest of the definition is kept.
const PROFILE_PATHS = ['profile_name', 'profile_code', 'node_type', 'description', 'capabilities', 'configuration_schema', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'formatters', 'tb_device_profile_name', 'icon_type', 'icon_color', 'status', 'enabled', 'fields', 'rules', 'sensors'];

/** A profile summary for lists: no formatter code, sub-records counted. */
async function profileSummaries(onlyActive) {
  const rows = await query(`SELECT p.*, (SELECT count(*)::int FROM pulse.profile_fields f WHERE f.profile_id=p.id) AS field_count,
      (SELECT count(*)::int FROM pulse.profile_rules r WHERE r.profile_id=p.id) AS rule_count,
      (SELECT count(*)::int FROM pulse.profile_sensors s WHERE s.profile_id=p.id) AS sensor_count,
      (SELECT count(*)::int FROM pulse.end_devices d WHERE d.profile_id=p.id) AS end_device_count
    FROM pulse.profiles p ${onlyActive ? "WHERE p.enabled AND p.status='active'" : ''} ORDER BY p.profile_name`);
  return rows.map(row => {
    const { formatters, ...message } = profileMessage({ ...row, fields: undefined, rules: undefined, sensors: undefined });
    return { ...message, formatters: { up_formatter: formatters.up_formatter }, field_count: row.field_count, rule_count: row.rule_count, sensor_count: row.sensor_count, end_device_count: row.end_device_count, can_delete: !row.is_system && !row.end_device_count };
  });
}

// Catalog records: [table, path, id column, message key, writable fields, required fields].
const CATALOG = [
  ['sensors', 'sensors', 'sensor_id', 'sensor', ['sensor_code', 'manufacturer', 'model', 'use_case', 'protocol', 'default_bus', 'default_address', 'datasheet_url', 'description', 'enabled'], ['sensor_code', 'model', 'protocol']],
  ['firmware_modules', 'firmware_modules', 'module_id', 'firmware_module', ['module_key', 'display_name', 'driver_class', 'protocol', 'library_name', 'library_version', 'supported_board', 'min_firmware_version', 'source_file', 'notes', 'enabled'], ['module_key', 'display_name', 'driver_class', 'protocol']],
];

export function profileRoutes(add) {
  add('GET', '/profiles', async context => ({ profiles: await profileSummaries(context.query.get('active') === 'true') }));
  add('GET', '/profiles/{profile_id}', async context => masked(profileMessage(await profileDetail(context.params.profile_id)), context.query));
  add('POST', '/profiles/validate', async context => {
    const result = await validateProfile(context.body.profile || {});
    return pick(result, ['valid', 'errors', 'schema_checksum']);
  });
  add('POST', '/profiles', async context => {
    requireAdmin(context);
    return profileMessage(await saveProfile(context, context.body.profile || {}));
  });
  add('PUT', '/profiles/{profile_id}', async context => {
    requireAdmin(context);
    const previous = await profileDetail(context.params.profile_id);
    const paths = maskPaths(context.body, PROFILE_PATHS);
    const message = context.body.profile || {};
    const definitionChanged = paths.some(path => !['enabled', 'status'].includes(path));
    if (!definitionChanged) {
      const values = pick(message, paths);
      if ('enabled' in values) values.enabled = !!values.enabled;
      if ('status' in values) check(['draft', 'active', 'deprecated', 'archived'].includes(values.status), 'Invalid profile status');
      await update('profiles', previous.id, { ...values, updated_by: context.session.user_id });
      await audit(context, values.enabled === false ? 'disable_profile' : 'update_profile', 'profile', previous.profile_id, values);
      return profileMessage(await profileDetail(previous.id));
    }
    check(!previous.is_system, 'Built-in profiles must be cloned before editing', 'failed_precondition', 'system_profile');
    const merged = { ...profileMessage(previous), ...pick(message, paths), profile_version: previous.profile_version + 1 };
    return profileMessage(await saveProfile(context, merged, previous));
  });
  add('POST', '/profiles/{profile_id}/clone', async context => {
    requireAdmin(context);
    const source = await profileDetail(context.params.profile_id);
    const message = context.body.profile || {};
    const name = String(message.profile_name || '').trim();
    check(name, 'profile.profile_name is required');
    const base = String(message.profile_code || name.replace(/[^a-z0-9]+/gi, '_')).toUpperCase().replace(/^_+|_+$/g, '');
    let code = codePattern.test(base) ? base : `CUSTOM_${base}`;
    for (let index = 2; await one('SELECT 1 FROM pulse.profiles WHERE profile_code=$1 OR profile_id=$2', [code, slug(code)]); index++) code = `${base}_${index}`;
    const clone = { ...profileMessage(source), profile_name: name, profile_code: code, profile_version: 1, status: message.status || 'draft' };
    return profileMessage(await saveProfile(context, clone, null, source.sensors.length === 0));
  });
  add('DELETE', '/profiles/{profile_id}', async context => {
    requireAdmin(context);
    const profile = await profileDetail(context.params.profile_id);
    check(profile.can_delete, 'Built-in profiles and profiles assigned to devices cannot be deleted', 'failed_precondition', 'profile_in_use');
    await transaction(async () => {
      for (const table of ['profile_fields', 'profile_rules', 'profile_sensors', 'profile_versions']) await query(`DELETE FROM pulse.${table} WHERE profile_id=$1`, [profile.id]);
      await query('DELETE FROM pulse.profiles WHERE id=$1', [profile.id]);
    });
    await audit(context, 'delete_profile', 'profile', profile.profile_id);
    return {};
  });

  for (const [table, path, idColumn, key, fields, requiredFields] of CATALOG) {
    const usage = table === 'sensors' ? 'sensor_id' : 'firmware_module_id';
    const message = async row => ({
      ids: { [idColumn]: row[idColumn] },
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...pick(row, fields),
      profile_count: (await one(`SELECT count(DISTINCT profile_id)::int AS n FROM pulse.profile_sensors WHERE ${usage}=$1`, [row.id])).n,
    });
    const find = async id => {
      const row = await one(`SELECT * FROM pulse.${table} WHERE ${idColumn}=$1`, [id]);
      if (!row) throw notFound(key.replaceAll('_', ' '));
      return row;
    };
    const clean = values => {
      if ('enabled' in values) values.enabled = !!values.enabled;
      if (values.sensor_code) values.sensor_code = String(values.sensor_code).trim().toUpperCase();
      if (values.module_key) values.module_key = String(values.module_key).trim().toLowerCase();
      return values;
    };
    add('GET', `/${path}`, async () => ({ [path]: await Promise.all((await query(`SELECT * FROM pulse.${table} ORDER BY created_at DESC`)).map(message)) }));
    add('GET', `/${path}/{${idColumn}}`, async context => message(await find(context.params[idColumn])));
    add('POST', `/${path}`, async context => {
      requireAdmin(context);
      const values = clean(pick(context.body[key] || {}, fields));
      for (const field of requiredFields) check(String(values[field] ?? '').trim(), `${field} is required`);
      const id = slug(values.sensor_code || values.module_key);
      const row = await insert(table, { supported_board: table === 'firmware_modules' ? 'LILYGO LoRa32' : undefined, enabled: true, ...values, [idColumn]: id });
      await audit(context, `create_${key}`, key, id, values);
      return message(row);
    });
    add('PUT', `/${path}/{${idColumn}}`, async context => {
      requireAdmin(context);
      const row = await find(context.params[idColumn]);
      const paths = maskPaths(context.body, fields.filter(field => !['sensor_code', 'module_key'].includes(field)));
      const values = clean(pick(context.body[key] || {}, paths));
      for (const field of requiredFields) if (field in values) check(String(values[field] ?? '').trim(), `${field} is required`);
      await audit(context, `update_${key}`, key, row[idColumn], values);
      return message(await update(table, row.id, values));
    });
    add('DELETE', `/${path}/{${idColumn}}`, async context => {
      requireAdmin(context);
      const row = await find(context.params[idColumn]);
      check(!(await one(`SELECT 1 FROM pulse.profile_sensors WHERE ${usage}=$1`, [row.id])), 'This record is used by a sensor profile', 'failed_precondition', 'in_use');
      await query(`DELETE FROM pulse.${table} WHERE id=$1`, [row.id]);
      await audit(context, `delete_${key}`, key, row[idColumn]);
      return {};
    });
  }

  // A starting point for a new firmware sensor driver, as a zip.
  add('GET', '/firmware_modules/template', async context => {
    const name = context.query.get('name') || '';
    check(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name), 'Invalid sensor name. Use a C identifier (max 64 characters).');
    const header = `#ifndef ${name.toUpperCase()}_SENSOR_MODULE_H\n#define ${name.toUpperCase()}_SENSOR_MODULE_H\n#include "SensorModule.h"\nclass ${name}SensorModule : public SensorModule {\npublic:\n  ${name}SensorModule();\n  void setup() override;\n  void readData() override;\n};\n#endif\n`;
    const source = `#include "${name}SensorModule.h"\n${name}SensorModule::${name}SensorModule() : SensorModule("${name}") {}\nvoid ${name}SensorModule::setup() {\n  // Initialize hardware here.\n}\nvoid ${name}SensorModule::readData() {\n  // Read sensor data with addData("temperature", value).\n}\n`;
    const encoder = `#include "PayloadEncoder.h"\n#include "${name}SensorModule.h"\nclass ${name}Encoder : public PayloadEncoder {\npublic:\n  void encode(std::vector<uint8_t>& payload, SensorModule* module) override {\n    // Encode module readings into LoRaWAN bytes.\n  }\n};\n`;
    const zip = zipSync({
      [`src/sensors/${name}SensorModule.h`]: strToU8(header),
      [`src/sensors/${name}SensorModule.cpp`]: strToU8(source),
      [`src/payloads/${name}Encoder.cpp`]: strToU8(encoder),
      'instructions.txt': strToU8(`Copy the files to your firmware source tree. Register ${name}SensorModule in SensorRegistry.cpp and ${name}Encoder in PayloadRegistry.cpp. Enable ENABLE_${name.toUpperCase()} in BuildConfig.h.`),
    });
    return new Response(zip, { headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${name}_Firmware_Template.zip"`, 'cache-control': 'no-store' } });
  });
}
