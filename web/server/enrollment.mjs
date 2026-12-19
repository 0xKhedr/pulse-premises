import { createHash } from 'node:crypto';
import { RIGHTS, requireRights, sessionById } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, flag, integer, ttsUrl } from './config.mjs';
import { insert, one, query, update } from './db.mjs';
import { ApiError, check, notFound } from './errors.mjs';
import { applyProfile, createDeviceRow, defaultProfile, deviceRow } from './end-devices.mjs';
import { hex, parseJoin, recoverMac, verifyJoin } from './identity.mjs';
import { deleteDevice, inspectDevice, registerDevice } from './integrations.mjs';
import { enc, tts } from './tts.mjs';

// Over-the-air enrollment: while a user keeps a window open on an application,
// Pulse follows TTS's gateway event stream with that user's token and collects
// join requests whose MIC verifies with the shared AppKey (LORAWAN_APP_KEY).
// Accepting a candidate registers the device in TTS.

const windows = (globalThis[Symbol.for('pulse.enrollment')] ||= new Map());
const keyHash = key => createHash('sha256').update(key).digest('hex');
const sharedKey = () => Buffer.from(hex(env('LORAWAN_APP_KEY'), 32, 'LORAWAN_APP_KEY'), 'hex');

function windowOf(applicationId) {
  if (!windows.has(applicationId)) windows.set(applicationId, { opened_by: '', session_id: null, expires: 0, discovered: [], rejected: [], controller: null, running: false, timer: null });
  return windows.get(applicationId);
}

export function closeEnrollment(applicationId) {
  for (const [id, state] of windows) {
    if (applicationId && id !== applicationId) continue;
    state.controller?.abort();
    clearTimeout(state.timer);
    Object.assign(state, { expires: 0, running: false, opened_by: '', session_id: null });
  }
}

function candidateMessage(row, devices) {
  let status = row.status;
  const waiting = status === 'awaiting_join' && row.decided_at ? Math.max(0, Math.floor((Date.now() - row.decided_at) / 1000)) : 0;
  const device = devices.get(row.device_id);
  return {
    ids: { device_id: row.device_id, dev_eui: row.dev_eui, join_eui: row.join_eui, application_ids: { application_id: row.application_id } },
    device_id: row.device_id,
    dev_eui: row.dev_eui,
    join_eui: row.join_eui,
    local_device_id: device ? row.device_id : null,
    first_seen_at: row.created_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    status,
    last_seen_at: row.last_seen_at,
    seen_count: row.seen_count,
    gateway_id: row.gateway_id,
    rssi: row.rssi == null ? null : Number(row.rssi),
    snr: row.snr == null ? null : Number(row.snr),
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    registration_error: row.registration_error,
    online_at: row.online_at,
    ttn_check: row.ttn_check,
    waiting_seconds: waiting,
    attention_required: status === 'registration_failed' || waiting >= integer('AUTO_ENROLLMENT_JOIN_WAIT_SECONDS', 900),
    registered: !!device,
  };
}

async function enrollmentStatus(applicationId) {
  const state = windowOf(applicationId);
  const remaining = Math.max(0, Math.floor((state.expires - Date.now()) / 1000));
  const rows = await query('SELECT * FROM pulse.enrollment_candidates WHERE application_id=$1 ORDER BY last_seen_at DESC', [applicationId]);
  const devices = new Map((await query('SELECT device_id FROM pulse.end_devices WHERE application_id=$1', [applicationId])).map(row => [row.device_id, row]));
  const candidates = rows.map(row => candidateMessage(row, devices));
  return {
    enabled: flag('AUTO_ENROLLMENT_ENABLED', true),
    open: remaining > 0,
    opened_by: remaining ? state.opened_by : '',
    seconds_remaining: remaining,
    discovered: state.discovered,
    rejected: state.rejected,
    quota: integer('AUTO_ENROLLMENT_MAX_PER_WINDOW', 10),
    quota_used: state.discovered.length,
    listener_running: state.running,
    candidates,
    enrollment_candidates: candidates,
  };
}

/** Records a verified join request as a candidate. */
async function observeJoin(applicationId, join, radio) {
  const state = windowOf(applicationId);
  if (state.expires <= Date.now()) return;
  let expected, key;
  try {
    expected = hex(env('JOIN_EUI', '0000000000000000'), 16, 'JOIN_EUI');
    key = sharedKey();
  } catch { return; }
  if (join.join_eui !== expected) return;
  if (!verifyJoin(join, key)) {
    if (!state.rejected.includes(join.dev_eui) && state.rejected.length < 100) state.rejected.push(join.dev_eui);
    return;
  }
  const existing = await one('SELECT * FROM pulse.enrollment_candidates WHERE application_id=$1 AND dev_eui=$2', [applicationId, join.dev_eui]);
  if (existing) {
    await update('enrollment_candidates', existing.id, { last_seen_at: new Date(), seen_count: existing.seen_count + 1, gateway_id: radio.gateway_id ?? existing.gateway_id, rssi: radio.rssi ?? existing.rssi, snr: radio.snr ?? existing.snr, verified_key_hash: keyHash(key) });
    return;
  }
  if (await one('SELECT 1 FROM pulse.end_devices WHERE dev_eui=$1', [join.dev_eui])) return;
  if (state.discovered.length >= integer('AUTO_ENROLLMENT_MAX_PER_WINDOW', 10)) return;
  const mac = recoverMac(join.dev_eui);
  await insert('enrollment_candidates', { application_id: applicationId, dev_eui: join.dev_eui, join_eui: join.join_eui, device_id: mac ? `node-${mac}` : `eui-${join.dev_eui.toLowerCase()}`, status: 'pending', verified_key_hash: keyHash(key), last_seen_at: new Date(), seen_count: 1, ...radio });
  state.discovered.push(join.dev_eui);
}

function handleEvent(applicationId, event) {
  const result = event.result || event;
  const data = result.data || {};
  const message = data.message || data;
  const payload = message.raw_payload || data.raw_payload;
  if (!payload) return;
  const join = parseJoin(Buffer.from(payload, 'base64'));
  if (!join) return;
  const metadata = message.rx_metadata || data.rx_metadata || [];
  const radio = (Array.isArray(metadata) ? metadata : [metadata])[0] || {};
  const gateway_id = radio.gateway_ids?.gateway_id || result.identifiers?.find(id => id.gateway_ids)?.gateway_ids?.gateway_id || null;
  void observeJoin(applicationId, join, { gateway_id, rssi: Number.isFinite(Number(radio.rssi)) ? Number(radio.rssi) : null, snr: Number.isFinite(Number(radio.snr)) ? Number(radio.snr) : null }).catch(() => {});
}

/** Follows the gateways' TTS event stream until the window closes. */
async function listen(applicationId, controller) {
  const state = windowOf(applicationId);
  state.running = true;
  try {
    while (!controller.signal.aborted && state.expires > Date.now()) {
      try {
        const session = await sessionById(state.session_id);
        if (!session) return;
        let gateways = env('AUTO_ENROLLMENT_GATEWAY_IDS').split(',').map(id => id.trim()).filter(Boolean);
        if (!gateways.length) {
          const path = session.is_admin ? '/api/v3/gateways' : `/api/v3/users/${enc(session.user_id)}/gateways`;
          gateways = ((await tts(session, 'GET', `${path}?field_mask=ids&limit=1000`)).gateways || []).map(gateway => gateway.ids.gateway_id);
        }
        if (!gateways.length) return;
        const response = await fetch(`${ttsUrl()}/api/v3/events`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify({ identifiers: gateways.map(gateway_id => ({ gateway_ids: { gateway_id } })) }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error('The gateway event stream is unavailable');
        const decoder = new TextDecoder();
        let pending = '';
        for await (const bytes of response.body) {
          pending += decoder.decode(bytes, { stream: true });
          if (pending.length > 1024 * 1024) throw new Error('Gateway event too large');
          let newline;
          while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).trim().replace(/^data:\s*/, '');
            pending = pending.slice(newline + 1);
            if (!line || line.startsWith(':')) continue;
            try { handleEvent(applicationId, JSON.parse(line)); } catch {}
          }
        }
      } catch {
        if (!controller.signal.aborted && state.expires > Date.now()) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 3000);
            controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
        }
      }
    }
  } finally {
    if (state.controller === controller) state.running = false;
  }
}

async function candidate(applicationId, devEui) {
  check(/^[a-f0-9]{16}$/i.test(devEui), 'dev_eui must be 16 hexadecimal characters');
  const row = await one('SELECT * FROM pulse.enrollment_candidates WHERE application_id=$1 AND dev_eui=$2', [applicationId, devEui.toUpperCase()]);
  if (!row) throw notFound('enrollment candidate');
  return row;
}

async function decide(context, applicationId, devEui, kind) {
  const row = await candidate(applicationId, devEui);
  const user = context.session.user_id;
  if (kind === 'check') {
    let result;
    try { result = await inspectDevice(context.session, applicationId, row.device_id, row.dev_eui); } catch (error) { result = { error: error.body?.message || error.message }; }
    await update('enrollment_candidates', row.id, { ttn_check: JSON.stringify(result) });
  } else if (kind === 'reconsider') {
    check(row.status === 'rejected', 'Only rejected devices can be returned to review', 'failed_precondition', 'not_rejected');
    await update('enrollment_candidates', row.id, { status: 'pending', decided_by: user, decided_at: new Date(), registration_error: null, ttn_check: null });
  } else if (kind === 'reject' && ['pending', 'rejected'].includes(row.status)) {
    await update('enrollment_candidates', row.id, { status: 'rejected', decided_by: user, decided_at: new Date(), registration_error: null });
  } else if (kind === 'revoke' || kind === 'reject') {
    check(['awaiting_join', 'registration_failed', 'registering'].includes(row.status), 'Only devices awaiting their first uplink or with failed registration can be revoked', 'failed_precondition', 'not_revocable');
    await deleteDevice(context.session, applicationId, row.device_id);
    const device = await deviceRow(applicationId, row.device_id);
    if (device) await query('DELETE FROM pulse.end_devices WHERE id=$1', [device.id]);
    await update('enrollment_candidates', row.id, { status: 'rejected', decided_by: user, decided_at: new Date(), registration_error: null });
  } else if (kind === 'accept') {
    check(flag('AUTO_ENROLLMENT_ENABLED', true), 'Device enrollment is disabled', 'failed_precondition', 'enrollment_disabled');
    if (['online', 'awaiting_join'].includes(row.status)) return;
    const key = sharedKey();
    check(row.join_eui === hex(env('JOIN_EUI', '0000000000000000'), 16, 'JOIN_EUI') && row.verified_key_hash === keyHash(key), 'The credentials changed. Scan for a fresh verified join request before accepting.', 'failed_precondition', 'credentials_changed');
    await update('enrollment_candidates', row.id, { status: 'registering', decided_by: user, decided_at: new Date(), registration_error: null });
    const profile = await defaultProfile();
    try {
      await registerDevice(context.session, applicationId, { device_id: row.device_id, dev_eui: row.dev_eui, join_eui: row.join_eui, app_key: key.toString('hex').toUpperCase() }, profile);
      const device = await createDeviceRow(applicationId, row.device_id, { dev_eui: row.dev_eui });
      await applyProfile(device, profile, 'applied', user, 'enrollment');
      await update('enrollment_candidates', row.id, { status: 'awaiting_join' });
    } catch (error) {
      await update('enrollment_candidates', row.id, { status: 'registration_failed', registration_error: error.body?.message || error.message || 'TTS registration failed' });
    }
  } else {
    throw new ApiError('invalid_argument', 'invalid_action', 'Unknown enrollment action');
  }
  await audit(context, `device_enrollment_${kind}`, 'end_device', row.device_id, { dev_eui: row.dev_eui }, applicationId);
}

export function enrollmentRoutes(add) {
  const base = '/applications/{application_id}/enrollment';
  add('GET', base, async context => {
    await requireRights(context, context.params.application_id, RIGHTS.devicesRead);
    return enrollmentStatus(context.params.application_id);
  });
  add('POST', `${base}/open`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    check(flag('AUTO_ENROLLMENT_ENABLED', true), 'Over-the-air enrollment is disabled', 'failed_precondition', 'enrollment_disabled');
    sharedKey();
    const seconds = context.body.seconds ?? integer('AUTO_ENROLLMENT_WINDOW_SECONDS', 600);
    check(Number.isInteger(seconds), 'seconds must be a whole number');
    closeEnrollment(applicationId);
    const state = windowOf(applicationId);
    Object.assign(state, { opened_by: context.session.user_id, session_id: context.session.id, expires: Date.now() + Math.max(1, Math.min(3600, seconds)) * 1000, discovered: [], rejected: [], controller: new AbortController() });
    state.timer = setTimeout(() => closeEnrollment(applicationId), state.expires - Date.now());
    state.timer.unref?.();
    void listen(applicationId, state.controller);
    await audit(context, 'enrollment_window_opened', 'application', applicationId, { seconds }, applicationId);
    return enrollmentStatus(applicationId);
  });
  add('POST', `${base}/close`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    closeEnrollment(applicationId);
    await audit(context, 'enrollment_window_closed', 'application', applicationId, {}, applicationId);
    return enrollmentStatus(applicationId);
  });
  for (const kind of ['accept', 'reject', 'reconsider', 'revoke', 'check']) {
    add('POST', `${base}/candidates/{dev_eui}/${kind}`, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.devicesWrite);
      await decide(context, applicationId, context.params.dev_eui, kind);
      return enrollmentStatus(applicationId);
    });
  }
  add('POST', `${base}/candidates/bulk`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.devicesWrite);
    const { action, dev_euis: euis } = context.body;
    check(['accept', 'reject'].includes(action), 'action must be accept or reject');
    check(Array.isArray(euis) && euis.length >= 1 && euis.length <= 50 && euis.every(eui => typeof eui === 'string'), 'Select between 1 and 50 DevEUIs');
    const results = [];
    for (const eui of new Set(euis)) {
      try {
        check((await candidate(applicationId, eui)).status === 'pending', 'Bulk decisions apply only to pending devices', 'failed_precondition', 'not_pending');
        await decide(context, applicationId, eui, action);
        const after = await candidate(applicationId, eui);
        results.push({ dev_eui: eui, success: after.status !== 'registration_failed', status: after.status, detail: after.registration_error });
      } catch (error) {
        results.push({ dev_eui: eui, success: false, detail: error.message });
      }
    }
    return { ...(await enrollmentStatus(applicationId)), results };
  });
}
