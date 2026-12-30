import { createHash } from 'node:crypto';
import { requireAdmin } from './auth.mjs';
import { audit } from './audit.mjs';
import { insert, one, pick, query, transaction, update } from './db.mjs';
import { ApiError, check, notFound } from './errors.mjs';
import { slug } from './ids.mjs';
import { masked, maskPaths } from './premises.mjs';

// The device library: sensor profiles (telemetry fields, alarm rules, payload
// formatter). A profile's formatter uses TTS's own fields: formatters.up_formatter(_parameter).

const keyPattern = /^[a-z][a-z0-9_]*$/;
const codePattern = /^[A-Z][A-Z0-9_]*$/;
const FORMATTERS = ['FORMATTER_NONE', 'FORMATTER_JAVASCRIPT', 'FORMATTER_CAYENNELPP'];
const NUMERIC = ['>', '>=', '<', '<=', 'between', 'outside'];
const canonical = value => (Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value);
const checksum = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const num = value => (value == null ? null : Number(value));

/** A profile with its fields and rules, by uuid, profile_id or profile_code. */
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
  const devices = await one('SELECT count(*)::int AS n FROM pulse.end_devices WHERE profile_id=$1', [row.id]);
  return { ...row, fields, rules, end_device_count: devices.n, can_delete: !row.is_system && !devices.n };
}

export function profileMessage(profile) {
  return {
    ids: { profile_id: profile.profile_id },
    created_at: profile.created_at,
    updated_at: profile.updated_at,
    ...pick(profile, ['profile_code', 'profile_name', 'profile_version', 'node_type', 'description', 'capabilities', 'configuration_schema', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'icon_type', 'icon_color', 'status', 'enabled', 'is_system', 'schema_checksum', 'fields', 'rules', 'end_device_count', 'can_delete']),
    formatters: { up_formatter: profile.formatter_type, up_formatter_parameter: profile.formatter_parameter },
  };
}

/** Validates a profile message; returns the normalized definition and errors. */
export async function validateProfile(data, excludeId = null) {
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
    uplink_interval_seconds: int(data.uplink_interval_seconds ?? 60, 'uplink_interval_seconds', 1, 2147483647),
    formatters: { up_formatter: formatters.up_formatter || 'FORMATTER_JAVASCRIPT', up_formatter_parameter: String(formatters.up_formatter_parameter || '').trim() },
    icon_type: data.icon_type || 'default',
    icon_color: data.icon_color || null,
    status: data.status || 'draft',
    enabled: flag(data.enabled, true),
    fields: [], rules: [],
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
async function saveProfile(context, data, previous = null) {
  const validation = await validateProfile(data, previous?.id ?? null);
  if (!validation.valid) throw new ApiError('invalid_argument', 'invalid_profile', validation.errors.join('; '), { errors: validation.errors });
  const p = validation.normalized;
  const user = context.session.user_id;
  return transaction(async () => {
    const values = {
      ...pick(p, ['profile_code', 'profile_name', 'profile_version', 'node_type', 'description', 'capabilities', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'icon_type', 'icon_color', 'status', 'enabled']),
      profile_id: previous?.profile_id ?? slug(p.profile_code),
      configuration_schema: JSON.stringify(p.configuration_schema),
      formatter_type: p.formatters.up_formatter,
      formatter_parameter: p.formatters.up_formatter_parameter,
      schema_checksum: validation.schema_checksum,
      updated_by: user,
    };
    const row = previous ? await update('profiles', previous.id, values) : await insert('profiles', { ...values, is_system: false, created_by: user });
    for (const table of ['profile_fields', 'profile_rules']) await query(`DELETE FROM pulse.${table} WHERE profile_id=$1`, [row.id]);
    for (const field of p.fields) await insert('profile_fields', { ...field, profile_id: row.id, default_value: JSON.stringify(field.default_value ?? null) });
    for (const rule of p.rules) await insert('profile_rules', { ...rule, profile_id: row.id });
    await query('INSERT INTO pulse.profile_versions (created_at, updated_at, profile_id, version, snapshot, change_note, created_by) VALUES (now(), now(), $1, $2, $3, $4, $5) ON CONFLICT (profile_id, version) DO UPDATE SET snapshot=excluded.snapshot, updated_at=now()', [row.id, p.profile_version, JSON.stringify(p), data.change_note || (previous ? 'Profile updated' : 'Profile created'), user]);
    await audit(context, previous ? 'update_profile' : 'create_profile', 'profile', row.profile_id, { profile_code: row.profile_code });
    return profileDetail(row.id);
  });
}

// Message fields a profile update may set; the rest of the definition is kept.
const PROFILE_PATHS = ['profile_name', 'profile_code', 'node_type', 'description', 'capabilities', 'configuration_schema', 'payload_encoder_key', 'payload_version', 'f_port', 'uplink_interval_seconds', 'formatters', 'icon_type', 'icon_color', 'status', 'enabled', 'fields', 'rules'];

/** A profile summary for lists: no formatter code, sub-records counted. */
async function profileSummaries(onlyActive) {
  const rows = await query(`SELECT p.*, (SELECT count(*)::int FROM pulse.profile_fields f WHERE f.profile_id=p.id) AS field_count,
      (SELECT count(*)::int FROM pulse.profile_rules r WHERE r.profile_id=p.id) AS rule_count,
      (SELECT count(*)::int FROM pulse.end_devices d WHERE d.profile_id=p.id) AS end_device_count
    FROM pulse.profiles p ${onlyActive ? "WHERE p.enabled AND p.status='active'" : ''} ORDER BY p.profile_name`);
  return rows.map(row => {
    const { formatters, ...message } = profileMessage({ ...row, fields: undefined, rules: undefined });
    return { ...message, formatters: { up_formatter: formatters.up_formatter }, field_count: row.field_count, rule_count: row.rule_count, end_device_count: row.end_device_count, can_delete: !row.is_system && !row.end_device_count };
  });
}

export function profileRoutes(add) {
  add('GET', '/profiles', async context => ({ profiles: await profileSummaries(context.query.get('active') === 'true') }));
  add('GET', '/profiles/{profile_id}', async context => masked(profileMessage(await profileDetail(context.params.profile_id)), context.query));
  add('POST', '/profiles/validate', async context => {
    const profile = context.body.profile || {};
    const profileId = profile.ids?.profile_id;
    const existing = profileId ? await one('SELECT id FROM pulse.profiles WHERE profile_id=$1', [String(profileId)]) : null;
    const result = await validateProfile(profile, existing?.id ?? null);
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
    const prefix = codePattern.test(base) ? base : `CUSTOM_${base}`;
    let code = prefix;
    for (let index = 2; await one('SELECT 1 FROM pulse.profiles WHERE profile_code=$1 OR profile_id=$2', [code, slug(code)]); index++) code = `${prefix}_${index}`;
    const clone = { ...profileMessage(source), profile_name: name, profile_code: code, profile_version: 1, status: message.status || 'draft' };
    return profileMessage(await saveProfile(context, clone));
  });
  add('DELETE', '/profiles/{profile_id}', async context => {
    requireAdmin(context);
    const profile = await profileDetail(context.params.profile_id);
    check(profile.can_delete, 'Built-in profiles and profiles assigned to devices cannot be deleted', 'failed_precondition', 'profile_in_use');
    await transaction(async () => {
      for (const table of ['profile_fields', 'profile_rules', 'profile_versions']) await query(`DELETE FROM pulse.${table} WHERE profile_id=$1`, [profile.id]);
      await query('DELETE FROM pulse.profiles WHERE id=$1', [profile.id]);
    });
    await audit(context, 'delete_profile', 'profile', profile.profile_id);
    return {};
  });
}
