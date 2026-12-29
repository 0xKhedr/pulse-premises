import { RIGHTS, requireAdmin, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, flag, integer } from './config.mjs';
import { insert, one, pick, query, update } from './db.mjs';
import { ApiError, check, notFound } from './errors.mjs';
import { deviceState, effectiveRules } from './end-devices.mjs';
import { deviceIds, publish } from './events.mjs';
import { csv, redact } from './exports.mjs';

// Alarms: raised by profile rules on uplinks, by battery/signal checks and by
// the offline watchdog; acknowledged, resolved, and mailed by users or automatically.

export function ruleMatches(rule, value) {
  if (value == null) return false;
  const numeric = Number(value), a = Number(rule.threshold_value), b = Number(rule.threshold_value_2);
  const truthy = [true, 1, '1', 'true', 'True'];
  switch (rule.operator) {
    case '>': return Number.isFinite(numeric) && numeric > a;
    case '>=': return Number.isFinite(numeric) && numeric >= a;
    case '<': return Number.isFinite(numeric) && numeric < a;
    case '<=': return Number.isFinite(numeric) && numeric <= a;
    case 'between': return Number.isFinite(numeric) && numeric >= Math.min(a, b) && numeric <= Math.max(a, b);
    case 'outside': return Number.isFinite(numeric) && (numeric < Math.min(a, b) || numeric > Math.max(a, b));
    case 'contains': return String(value).toLowerCase().includes(String(rule.expected_text).toLowerCase());
    case 'is_true': return truthy.includes(value);
    case 'is_false': return [false, 0, '0', 'false', 'False'].includes(value);
    case '==': case '!=': {
      const expected = rule.expected_boolean ?? rule.expected_text ?? rule.threshold_value;
      const equal = typeof expected === 'boolean' ? truthy.includes(value) === expected
        : typeof expected !== 'string' && Number.isFinite(Number(expected)) && Number.isFinite(numeric) ? numeric === Number(expected)
          : String(value).toLowerCase() === String(expected).toLowerCase();
      return rule.operator === '==' ? equal : !equal;
    }
    default: return false;
  }
}
function messageFor(profile, rule, value) {
  const values = { profile: profile.profile_name, profile_code: profile.profile_code, profile_version: profile.profile_version, field: rule.field_key, value, threshold: rule.threshold_value, threshold2: rule.threshold_value_2, ...rule };
  return (rule.message_template || rule.rule_code).replace(/\{([a-z_0-9]+)(?::[^}]*)?\}/gi, (match, key) => (values[key] == null ? match : String(values[key])));
}

/** Evaluates the device's profile rules against one telemetry sample; returns raised alarms. */
export async function evaluateAlarms(row, profile, telemetry, at = new Date()) {
  const raised = [];
  if (!profile) return raised;
  const key = [row.application_id, row.device_id];
  for (const rule of await effectiveRules(row, profile)) {
    const value = telemetry[rule.field_key];
    // A missing value does not clear a latched alarm; a later reading can.
    if (value == null && rule.enabled) continue;
    const old = await one('SELECT * FROM pulse.alarm_rule_states WHERE application_id=$1 AND device_id=$2 AND rule_code=$3', [...key, rule.rule_code]);
    const state = { is_condition_active: false, first_matched_at: null, last_triggered_at: old?.last_triggered_at ?? null, last_cleared_at: old?.last_cleared_at ?? null, alarm_id: old?.alarm_id ?? null, occurrence_count: old?.occurrence_count ?? 0 };
    if (rule.enabled && ruleMatches(rule, value)) {
      const first = old?.is_condition_active ? old.first_matched_at ?? at : at;
      Object.assign(state, { is_condition_active: true, first_matched_at: first });
      const open = state.alarm_id ? await one('SELECT id FROM pulse.alarms WHERE id=$1 AND resolved_at IS NULL', [state.alarm_id]) : null;
      const debounced = (at - first) / 1000 >= (rule.debounce_seconds || 0);
      const cooled = !state.last_triggered_at || (at - state.last_triggered_at) / 1000 >= (rule.cooldown_seconds || 0);
      if (debounced && !open && cooled) {
        const alarm = await insert('alarms', {
          application_id: row.application_id, device_id: row.device_id, node_type: profile.node_type, alarm_type: rule.alarm_type || profile.node_type,
          alarm_message: messageFor(profile, rule, value), source: 'profile', severity: rule.severity, profile_id: profile.id, profile_version: profile.profile_version,
          ...pick(rule, ['rule_code', 'field_key', 'operator', 'threshold_value', 'threshold_value_2']), actual_value: JSON.stringify(value), telemetry: JSON.stringify(telemetry),
        });
        Object.assign(state, { alarm_id: alarm.id, last_triggered_at: at, occurrence_count: state.occurrence_count + 1 });
        raised.push(alarm);
      }
    } else {
      state.last_cleared_at = at;
      if (rule.auto_resolve && state.alarm_id) {
        await query("UPDATE pulse.alarms SET resolved_at=now(), resolved_by='system', resolved_reason='Condition cleared', updated_at=now() WHERE id=$1 AND resolved_at IS NULL", [state.alarm_id]);
        state.alarm_id = null;
      }
    }
    if (old) await update('alarm_rule_states', old.id, state);
    else await insert('alarm_rule_states', { application_id: row.application_id, device_id: row.device_id, rule_code: rule.rule_code, ...state });
  }
  return raised;
}

/** Battery and radio health alarms ('system' source), raised and cleared with each uplink. */
export async function evaluateHealth(row, profile, telemetry) {
  const wanted = [];
  if (telemetry.battery_status === 'critical') wanted.push('Critical battery level');
  else if (telemetry.battery_status === 'low') wanted.push('Low battery level');
  if (telemetry.signal_status === 'poor') wanted.push('Poor LoRa signal quality');
  const open = await query("SELECT * FROM pulse.alarms WHERE application_id=$1 AND device_id=$2 AND source='system' AND resolved_at IS NULL", [row.application_id, row.device_id]);
  const raised = [];
  for (const message of wanted) {
    if (open.some(alarm => alarm.alarm_message === message)) continue;
    raised.push(await insert('alarms', { application_id: row.application_id, device_id: row.device_id, node_type: profile?.node_type, alarm_type: 'system', alarm_message: message, source: 'system', severity: 'warning', telemetry: JSON.stringify(telemetry) }));
  }
  for (const alarm of open) if (!wanted.includes(alarm.alarm_message)) await update('alarms', alarm.id, { resolved_at: new Date(), resolved_by: 'system', resolved_reason: 'Condition cleared' });
  return raised;
}

/** Recomputes the device's alarm summary from its open alarms. */
export async function refreshAlarmState(row) {
  const open = await query('SELECT alarm_message FROM pulse.alarms WHERE application_id=$1 AND device_id=$2 AND resolved_at IS NULL ORDER BY created_at', [row.application_id, row.device_id]);
  const values = { alarm_active: open.length > 0, alarm_message: open.length ? [...new Set(open.map(alarm => alarm.alarm_message))].join(', ') : 'OK' };
  await query('UPDATE pulse.end_devices SET alarm_active=$2, alarm_message=$3 WHERE id=$1', [row.id, values.alarm_active, values.alarm_message]);
  return values;
}

export function alarmMessage(row) {
  return {
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    end_device_ids: { device_id: row.device_id, application_ids: { application_id: row.application_id } },
    ...pick(row, ['node_type', 'alarm_type', 'alarm_message', 'source', 'severity', 'rule_code', 'field_key', 'operator', 'actual_value', 'telemetry', 'acknowledged_at', 'acknowledged_by', 'resolved_at', 'resolved_by', 'resolved_reason']),
    threshold_value: row.threshold_value == null ? null : Number(row.threshold_value),
    threshold_value_2: row.threshold_value_2 == null ? null : Number(row.threshold_value_2),
    place: { building: row.building_name ?? null, floor: row.floor_name ?? null, zone: row.zone_name ?? null },
  };
}

export function publishAlarm(name, alarm) {
  publish(name, deviceIds(alarm.application_id, alarm.device_id), { alarm_id: alarm.id, alarm_message: alarm.alarm_message, severity: alarm.severity, resolved: !!alarm.resolved_at, acknowledged: !!alarm.acknowledged_at });
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_EMAIL_TEMPLATE = {
  subject_template: 'Building alarm [{severity}]: {device_id}',
  body_template: 'Alarm: {alarms}\nSeverity: {severity}\nDevice: {device_id} ({node_type})\nLocation: {site} / {building} / {floor} / {zone} / {asset}\nTime: {timestamp}\nTelemetry: {telemetry}',
};

/** Current SMTP and automatic alert-email configuration (secrets redacted). */
export function emailConfigStatus() {
  const from = env('ALERT_EMAIL_FROM').trim();
  const hasPassword = Boolean(env('ALERT_EMAIL_PASSWORD'));
  const smtpServer = env('SMTP_SERVER', 'smtp.gmail.com').trim();
  const smtpPort = integer('SMTP_PORT', 587);
  const allowUnauth = flag('SMTP_ALLOW_UNAUTHENTICATED');
  const fallbackRecipients = env('ALERT_EMAIL_TO').split(',').map(e => e.trim()).filter(Boolean);
  return {
    enabled: flag('ALERT_EMAIL_ENABLED'),
    configured: Boolean(smtpServer && from && (hasPassword || allowUnauth)),
    smtp_server: smtpServer,
    smtp_port: smtpPort,
    from: from || null,
    fallback_recipients: fallbackRecipients,
  };
}

/** Renders {variable} placeholders in an email subject or body template. */
export function renderEmailTemplate(template, values) {
  const safe = values || {};
  return String(template || '').replace(/\{([a-z_]+)\}/g, (match, key) => (safe[key] == null ? match : String(safe[key])));
}

async function emailTemplate() {
  return (await one('SELECT subject_template, body_template FROM pulse.alarm_email_templates ORDER BY created_at LIMIT 1')) || DEFAULT_EMAIL_TEMPLATE;
}

async function resolveDevicePlace(applicationId, deviceId) {
  const row = await one(
    `SELECT b.name AS building, f.name AS floor, z.name AS zone, a.name AS asset
     FROM pulse.end_devices d
     LEFT JOIN pulse.buildings b ON b.id=d.building_id
     LEFT JOIN pulse.floors f ON f.id=d.floor_id
     LEFT JOIN pulse.zones z ON z.id=d.zone_id
     LEFT JOIN pulse.assets a ON a.id=d.asset_id
     WHERE d.application_id=$1 AND d.device_id=$2`,
    [applicationId, deviceId],
  );
  return row || {};
}

async function collectRecipients(explicitTo = null) {
  if (explicitTo) {
    const list = (Array.isArray(explicitTo) ? explicitTo : String(explicitTo).split(','))
      .map(e => e.trim().toLowerCase())
      .filter(Boolean);
    for (const email of list) check(EMAIL_PATTERN.test(email), `Invalid e-mail address: ${email}`);
    return [...new Set(list)];
  }
  const dbRecipients = (await query('SELECT email FROM pulse.alarm_recipients WHERE enabled ORDER BY created_at')).map(item => item.email);
  const envRecipients = env('ALERT_EMAIL_TO').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);
  return [...new Set([...dbRecipients, ...envRecipients])];
}

async function createMailTransport() {
  const status = emailConfigStatus();
  if (!status.configured) {
    throw new ApiError(
      'failed_precondition',
      'email_not_configured',
      'Alert email SMTP is not configured. Set SMTP_SERVER, SMTP_PORT, ALERT_EMAIL_FROM and ALERT_EMAIL_PASSWORD in web/.env.local.',
    );
  }
  const { default: nodemailer } = await import('nodemailer');
  const password = env('ALERT_EMAIL_PASSWORD');
  return {
    from: status.from,
    transport: nodemailer.createTransport({
      host: status.smtp_server,
      port: status.smtp_port,
      secure: status.smtp_port === 465,
      ...(password ? { auth: { user: status.from, pass: password } } : {}),
    }),
  };
}

/**
 * E-mails alarms to enabled recipients (or explicit `to`).
 * When `force` is false (automatic triggers), exits quietly if email alerts are disabled,
 * unconfigured, or have no recipients. When `force` is true (manual mail / test email),
 * validates SMTP and recipients and surfaces actionable errors.
 */
export async function sendAlarmEmail(row, alarms, telemetry, place = null, { force = false, to = null } = {}) {
  if (!alarms.length) return null;
  const status = emailConfigStatus();
  if (!force && (!status.enabled || !status.configured)) return null;
  const recipients = await collectRecipients(to);
  if (!recipients.length) {
    if (force) throw new ApiError('failed_precondition', 'no_email_recipients', 'Add and enable at least one alert recipient email first (or specify a recipient address).');
    return null;
  }
  const { from, transport } = await createMailTransport();
  const resolvedPlace = place || await resolveDevicePlace(row.application_id, row.device_id);
  const template = await emailTemplate();
  const severities = [...new Set(alarms.map(alarm => alarm.severity).filter(Boolean))];
  const values = {
    device_id: row.device_id,
    node_type: alarms[0]?.node_type || row.role || 'sensor',
    application_id: row.application_id,
    site: row.application_id,
    building: resolvedPlace.building || '—',
    floor: resolvedPlace.floor || '—',
    zone: resolvedPlace.zone || '—',
    asset: resolvedPlace.asset || '—',
    severity: severities.join(', ') || 'warning',
    alarms: alarms.map(alarm => alarm.alarm_message).join(', '),
    telemetry: JSON.stringify(telemetry || {}),
    timestamp: new Date().toISOString(),
  };
  const subject = renderEmailTemplate(template.subject_template, values);
  const text = renderEmailTemplate(template.body_template, values);
  try {
    await transport.sendMail({ from, to: recipients, subject, text });
  } catch (error) {
    if (force) throw new ApiError('unavailable', 'email_delivery_failed', `Failed to deliver email via ${status.smtp_server}:${status.smtp_port}: ${error.message}`);
    throw error;
  }
  return { sent_to: recipients, subject };
}

/** Raises an offline alarm for placed devices that stopped reporting (runs every 30 s). */
export async function offlineWatchdog() {
  const rows = await query(`SELECT d.* FROM pulse.end_devices d WHERE d.placed AND d.last_seen_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pulse.alarms a WHERE a.application_id=d.application_id AND a.device_id=d.device_id AND a.alarm_type='SYSTEM_OFFLINE' AND a.resolved_at IS NULL)`);
  for (const row of rows) {
    if (deviceState(row).connection_state !== 'offline') continue;
    const alarm = await insert('alarms', { application_id: row.application_id, device_id: row.device_id, alarm_type: 'SYSTEM_OFFLINE', alarm_message: 'Device offline', source: 'system', severity: 'warning' });
    await refreshAlarmState(row);
    publishAlarm('pulse.alarm.raise', alarm);
    void sendAlarmEmail(row, [alarm], row.telemetry || {}).catch(err => console.error('Failed to send offline alarm email:', err.message));
  }
}

const SELECT_ALARMS = `SELECT a.*, b.name AS building_name, f.name AS floor_name, z.name AS zone_name FROM pulse.alarms a
  LEFT JOIN pulse.end_devices d ON d.application_id=a.application_id AND d.device_id=a.device_id
  LEFT JOIN pulse.buildings b ON b.id=d.building_id LEFT JOIN pulse.floors f ON f.id=d.floor_id LEFT JOIN pulse.zones z ON z.id=d.zone_id`;

async function listAlarms(applicationId, params) {
  const conditions = ['a.application_id=$1'];
  const args = [applicationId];
  const status = params.get('status');
  if (status === 'active') conditions.push('a.acknowledged_at IS NULL AND a.resolved_at IS NULL');
  else if (status === 'acknowledged') conditions.push('a.acknowledged_at IS NOT NULL AND a.resolved_at IS NULL');
  else if (status === 'resolved') conditions.push('a.resolved_at IS NOT NULL');
  else if (status === 'open') conditions.push('a.resolved_at IS NULL');
  for (const key of ['device_id', 'alarm_type', 'severity']) {
    if (params.get(key)) { args.push(params.get(key)); conditions.push(`a.${key}=$${args.length}`); }
  }
  for (const [key, operator] of [['after', '>='], ['before', '<=']]) {
    if (params.get(key)) { args.push(new Date(params.get(key))); conditions.push(`a.created_at ${operator} $${args.length}`); }
  }
  if (params.get('search')) { args.push(`%${params.get('search')}%`); conditions.push(`(a.device_id ILIKE $${args.length} OR a.alarm_message ILIKE $${args.length})`); }
  const limit = Math.min(10000, Math.max(1, Number(params.get('limit')) || 1000));
  return (await query(`${SELECT_ALARMS} WHERE ${conditions.join(' AND ')} ORDER BY a.created_at DESC LIMIT ${limit}`, args)).map(alarmMessage);
}

export function alarmRoutes(add) {
  add('GET', '/applications/{application_id}/alarms', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesRead);
    const alarms = await listAlarms(applicationId, context.query);
    if (context.query.get('format') !== 'csv') return { alarms };
    return csv(alarms.map(alarm => ({ created_at: alarm.created_at, device_id: alarm.end_device_ids.device_id, ...pick(alarm, ['severity', 'alarm_type', 'alarm_message', 'acknowledged_at', 'acknowledged_by', 'resolved_at', 'resolved_by', 'resolved_reason']), ...alarm.place })), `${applicationId}-alarms.csv`);
  });
  for (const action of ['acknowledge', 'resolve']) {
    add('POST', `/applications/{application_id}/alarms/{alarm_id}/${action}`, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.devicesWrite);
      check(/^[0-9a-f-]{36}$/.test(context.params.alarm_id), 'Invalid alarm_id');
      const alarm = await one('SELECT * FROM pulse.alarms WHERE id=$1 AND application_id=$2', [context.params.alarm_id, applicationId]);
      if (!alarm) throw notFound('alarm');
      const prefix = action === 'acknowledge' ? 'acknowledged' : 'resolved';
      const updated = await update('alarms', alarm.id, { [`${prefix}_at`]: new Date(), [`${prefix}_by`]: context.session.user_id, ...(action === 'resolve' ? { resolved_reason: 'Resolved by user' } : {}) });
      const device = await one('SELECT * FROM pulse.end_devices WHERE application_id=$1 AND device_id=$2', [applicationId, alarm.device_id]);
      if (device && action === 'resolve') await refreshAlarmState(device);
      await audit(context, `alarm_${prefix}`, 'alarm', alarm.id, {}, applicationId);
      publishAlarm('pulse.alarm.update', updated);
      const enriched = await one(`${SELECT_ALARMS} WHERE a.id=$1`, [alarm.id]);
      return alarmMessage(enriched || updated);
    });
  }

  // Mail a specific alarm on demand to enabled recipients (or an explicit `to` address).
  add('POST', '/applications/{application_id}/alarms/{alarm_id}/mail', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    check(/^[0-9a-f-]{36}$/.test(context.params.alarm_id), 'Invalid alarm_id');
    const alarm = await one(`${SELECT_ALARMS} WHERE a.id=$1 AND a.application_id=$2`, [context.params.alarm_id, applicationId]);
    if (!alarm) throw notFound('alarm');
    const device = await one('SELECT * FROM pulse.end_devices WHERE application_id=$1 AND device_id=$2', [applicationId, alarm.device_id]);
    const place = await resolveDevicePlace(applicationId, alarm.device_id);
    const result = await sendAlarmEmail(
      device || { application_id: applicationId, device_id: alarm.device_id, role: alarm.node_type },
      [alarm],
      alarm.telemetry || device?.telemetry || {},
      place,
      { force: true, to: context.body?.to || null },
    );
    await audit(context, 'alarm_emailed', 'alarm', alarm.id, { sent_to: result.sent_to }, applicationId);
    return result;
  });

  add('GET', '/alarm_recipients', async () => ({
    alarm_recipients: await query('SELECT id, created_at, updated_at, email, enabled FROM pulse.alarm_recipients ORDER BY created_at'),
    email_status: emailConfigStatus(),
  }));
  add('POST', '/alarm_recipients', async context => {
    requireAdmin(context);
    const email = String(context.body.alarm_recipient?.email || '').trim().toLowerCase();
    check(EMAIL_PATTERN.test(email), 'Invalid e-mail address');
    const row = await insert('alarm_recipients', { email, enabled: true });
    await audit(context, 'add_alarm_recipient', 'alarm_recipient', email);
    return pick(row, ['id', 'created_at', 'updated_at', 'email', 'enabled']);
  });
  add('PUT', '/alarm_recipients/{recipient_id}', async context => {
    requireAdmin(context);
    const row = await one('SELECT * FROM pulse.alarm_recipients WHERE id::text=$1', [context.params.recipient_id]);
    if (!row) throw notFound('alarm recipient');
    check(context.body.field_mask?.paths?.length === 1 && context.body.field_mask.paths[0] === 'enabled', 'Only enabled can be updated');
    const updated = await update('alarm_recipients', row.id, { enabled: !!context.body.alarm_recipient?.enabled });
    await audit(context, 'update_alarm_recipient', 'alarm_recipient', row.email, { enabled: updated.enabled });
    return pick(updated, ['id', 'created_at', 'updated_at', 'email', 'enabled']);
  });
  add('DELETE', '/alarm_recipients/{recipient_id}', async context => {
    requireAdmin(context);
    const row = await one('DELETE FROM pulse.alarm_recipients WHERE id::text=$1 RETURNING email', [context.params.recipient_id]);
    if (!row) throw notFound('alarm recipient');
    await audit(context, 'delete_alarm_recipient', 'alarm_recipient', row.email);
    return {};
  });
  add('GET', '/alarm_email_template', async () => ({
    ...(await emailTemplate()),
    email_status: emailConfigStatus(),
  }));
  add('PUT', '/alarm_email_template', async context => {
    requireAdmin(context);
    const message = context.body.alarm_email_template || {};
    const values = { subject_template: String(message.subject_template || '').trim(), body_template: String(message.body_template || '').trim() };
    check(values.subject_template && values.body_template, 'subject_template and body_template are required');
    const existing = await one('SELECT id FROM pulse.alarm_email_templates ORDER BY created_at LIMIT 1');
    if (existing) await update('alarm_email_templates', existing.id, values);
    else await insert('alarm_email_templates', values);
    await audit(context, 'update_alarm_email_template', 'alarm_email_template', null);
    return values;
  });
  add('POST', '/alarm_email/test', async context => {
    requireAdmin(context);
    const sampleAlarm = {
      node_type: 'environment',
      severity: 'info',
      alarm_message: 'Test alarm notification from Pulse Premises',
    };
    const result = await sendAlarmEmail(
      { application_id: context.body?.application_id || 'pulse-system', device_id: 'test-sensor-01', role: 'sensor' },
      [sampleAlarm],
      { temperature: 24.5, humidity: 48, co2: 650 },
      { building: 'Main Building', floor: 'Ground Floor', zone: 'Lobby', asset: 'Test Sensor' },
      { force: true, to: context.body?.to || null },
    );
    await audit(context, 'test_alarm_email', 'alarm_email', null, { sent_to: result.sent_to });
    return result;
  });

  add('GET', '/audit_events', async context => {
    requireAdmin(context);
    const params = context.query;
    const conditions = [];
    const args = [];
    for (const key of ['action', 'actor', 'target_type', 'target_id', 'application_id']) {
      if (params.get(key)) { args.push(params.get(key)); conditions.push(`${key}=$${args.length}`); }
    }
    for (const [key, operator] of [['after', '>='], ['before', '<=']]) {
      if (params.get(key)) { args.push(new Date(params.get(key))); conditions.push(`created_at ${operator} $${args.length}`); }
    }
    if (params.get('search')) { args.push(`%${params.get('search')}%`); conditions.push(`(actor ILIKE $${args.length} OR action ILIKE $${args.length} OR target_id ILIKE $${args.length} OR details::text ILIKE $${args.length})`); }
    const limit = Math.min(10000, Math.max(1, Number(params.get('limit')) || 200));
    const rows = await query(`SELECT * FROM pulse.audit_events ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${limit}`, args);
    const events = rows.map(row => ({ ...row, details: redact(row.details || {}) }));
    return params.get('format') === 'csv' ? csv(events, 'audit-events.csv') : { audit_events: events };
  });
}
