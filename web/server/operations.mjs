import { requireRights, RIGHTS, sessionById } from './auth.mjs';
import { audit } from './audit.mjs';
import { queueBleCommand } from './ble-control.mjs';
import { one, query, transaction, update } from './db.mjs';
import { check } from './errors.mjs';
import { tts, enc } from './tts.mjs';
import { isDeepStrictEqual } from 'node:util';

const cairo = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const write = [RIGHTS.devicesRead, RIGHTS.devicesWrite, 'RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE'];
export function periodAt({ day_start, night_start }, date = new Date()) {
  const time = cairo.format(date);
  return (day_start < night_start ? time >= day_start && time < night_start : time >= day_start || time < night_start)
    ? 'day' : 'night';
}

export function validateSchedule(body) {
  const time = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const valid = n => Number.isInteger(n) && n >= 30 && n <= 86400;
  check(typeof body.enabled === 'boolean', 'Choose whether to enable this schedule');
  check(time(body.day_start) && time(body.night_start) && body.day_start !== body.night_start, 'Choose different start times');
  check(valid(body.day_seconds) && valid(body.night_seconds), 'Each interval must be 30 to 86,400 seconds');
}

// Resolve current membership on every transition. Never change a bridge
// used by another asset or by unassigned children.
export function targets(assetId, devices) {
  const members = devices.filter(d => d.asset_id === assetId);
  const parents = new Set(members.filter(d => d.transport === 'ble' && d.ble_enabled && d.role !== 'ble_tracker').map(d => d.bridge_device_id));
  return devices.filter(d => d.asset_id === assetId || (d.role === 'ble_bridge' && parents.has(d.device_id))).map(d => {
    let skip = '';
    if (d.role === 'ble_bridge') {
      if ((d.asset_id && d.asset_id !== assetId) || devices.some(child =>
        child.bridge_device_id === d.device_id && child.ble_enabled && child.asset_id !== assetId))
        skip = 'Shared bridge · forwarding unchanged';
    } else if (d.role === 'ble_tracker') skip = 'Tracker · no interval control';
    else if (d.transport === 'ble' && (!d.ble_enabled || !devices.some(b => b.role === 'ble_bridge' && b.device_id === d.bridge_device_id)))
      skip = 'BLE route unavailable';
    return { ...d, skip };
  });
}

const inventory = app => query(`SELECT d.device_id,d.name,d.asset_id,d.transport,d.role,d.bridge_device_id,d.ble_enabled,
    d.telemetry->>'bridge_interval_seconds' AS reported, c.sequence,c.status AS ack,c.interval_seconds AS applied
  FROM pulse.end_devices d LEFT JOIN pulse.ble_downlinks c USING (application_id,device_id)
  WHERE d.application_id=$1 ORDER BY d.device_id`, [app]);

export function intervalPayload(seconds) {
  const bytes = Buffer.from([1,1,0,0,0,0]);
  bytes.writeUInt32BE(seconds, 2);
  return bytes.toString('base64');
}

async function dispatch(context, device, seconds) {
  const { application_id } = context.params;
  const device_id = device.device_id;
  if (device.transport === 'ble') {
    const { command } = await queueBleCommand({ ...context, params: { application_id, device_id },
      body: { kind: 'interval', interval_seconds: seconds } });
    check(command.status === 'queued' || command.status === 'applied', 'BLE command was not queued');
    return { sequence: command.sequence, status: command.status };
  }
  await tts(context.session, 'POST', '/api/v3/as/applications/' + enc(application_id) + '/devices/' + enc(device_id) + '/down/push',
    { downlinks: [{ f_port: 42, frm_payload: intervalPayload(seconds), confirmed: true, priority: 'NORMAL' }] });
  return { status: 'queued' };
}

async function runSchedule(id) {
  await transaction(async () => {
    const plan = await one('SELECT * FROM pulse.asset_schedules WHERE id=$1 AND (enabled OR restoring) FOR UPDATE SKIP LOCKED', [id]);
    if (!plan) return;
    const application_id = plan.application_id;
    const phase = plan.enabled ? periodAt(plan) : 'day';
    const seconds = phase === 'day' ? plan.day_seconds : plan.night_seconds;
    const list = targets(plan.asset_id, await inventory(application_id)).filter(d => !d.skip);
    // Slow children first. Speed up the bridge first in the morning.
    list.sort((a,b) => (Number(a.role === 'ble_bridge') - Number(b.role === 'ble_bridge')) * (phase === 'night' ? 1 : -1));
    const results = Object.create(null);
    let context, failed = false;
    for (const d of list) {
      const old = plan.results[d.device_id];
      if (old?.seconds === seconds && old.status !== 'failed' && old.route === d.bridge_device_id) {
        results[d.device_id] = old;
        continue;
      }
      if (!context) {
        const session = await sessionById(plan.session_id);
        if (!session) {
          await update('asset_schedules', id, { error: 'Session ended. Sign in and save again to resume.' });
          return;
        }
        context = { session, params: { application_id } };
        await requireRights(context, application_id, ...write);
      }
      const record = { seconds, route: d.bridge_device_id, at: new Date().toISOString() };
      try {
        results[d.device_id] = { ...record, ...await dispatch(context, d, seconds) };
        await query('UPDATE pulse.end_devices SET scheduled_interval=$3 WHERE application_id=$1 AND device_id=$2',
          [application_id, d.device_id, seconds]);
      } catch {
        failed = true;
        results[d.device_id] = { ...record, status: 'failed' };
      }
    }
    const error = failed ? 'Some requests failed. Pulse will retry.' : null;
    if (plan.restoring || plan.phase !== phase || plan.error !== error || !isDeepStrictEqual({ ...results }, plan.results))
      await update('asset_schedules', id, { phase, results: JSON.stringify(results), restoring: failed && !plan.enabled, error });
  });
}

export async function runOperations() {
  for (const { id } of await query('SELECT id FROM pulse.asset_schedules WHERE enabled OR restoring')) {
    try { await runSchedule(id); }
    catch (err) {
      console.error('Asset schedule failed', id, err.message);
      await update('asset_schedules', id, { error: 'Unable to schedule. Check application rights and save again.' });
    }
  }
}

export function operationsRoutes(add) {
  const base = '/applications/{application_id}/operations';
  add('GET', base, async ctx => {
    const app = ctx.params.application_id;
    await requireRights(ctx, app, RIGHTS.devicesRead);
    const devices = await inventory(app);
    const assets = await query(`SELECT a.id,a.asset_id,a.name,s.enabled,s.day_start,s.night_start,s.day_seconds,s.night_seconds,
      s.phase,s.results,s.error,s.restoring FROM pulse.assets a LEFT JOIN pulse.asset_schedules s ON s.asset_id=a.id
      WHERE a.application_id=$1 ORDER BY a.name,a.asset_id`, [app]);
    return { local_time: cairo.format(new Date()), assets: assets.map(({ id, results, ...asset }) => ({
      ...asset, devices: targets(id, devices).map(d => {
        const job = results?.[d.device_id];
        const confirmed = job && job.status !== 'failed' && (d.transport === 'ble' ? Number(d.sequence) === job.sequence && d.ack === 'applied'
          : Number(d.reported) === job.seconds);
        return { device_id: d.device_id, name: d.name, type: d.role === 'ble_bridge' ? 'Bridge' : d.transport === 'ble' ? 'BLE' : 'LoRaWAN',
          skip: d.skip, seconds: job?.seconds, status: confirmed ? 'confirmed' : job?.status };
      }),
    })) };
  });
  add('PUT', base + '/{asset_id}', async ctx => {
    const { application_id, asset_id } = ctx.params;
    await requireRights(ctx, application_id, ...write);
    validateSchedule(ctx.body);
    const { enabled, day_start, night_start, day_seconds, night_seconds } = ctx.body;
    const asset = await one('SELECT id FROM pulse.assets WHERE application_id=$1 AND asset_id=$2', [application_id,asset_id]);
    check(asset, 'Asset not found', 'not_found');
    const settings = { enabled, day_start, night_start, day_seconds, night_seconds };
    await query(`INSERT INTO pulse.asset_schedules AS s (application_id,asset_id,session_id,enabled,day_start,night_start,day_seconds,night_seconds)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (asset_id) DO UPDATE SET
      session_id=excluded.session_id, enabled=excluded.enabled, day_start=excluded.day_start, night_start=excluded.night_start,
      day_seconds=excluded.day_seconds, night_seconds=excluded.night_seconds, error=NULL, updated_at=now(),
      restoring=(s.enabled OR s.restoring) AND NOT excluded.enabled,
      results=CASE WHEN excluded.enabled AND NOT s.enabled THEN '{}'::jsonb ELSE s.results END`,
      [application_id,asset.id,ctx.session.id,enabled,day_start,night_start,day_seconds,night_seconds]);
    await audit(ctx, 'asset_schedule_saved', 'asset', asset_id, settings, application_id);
    return settings;
  });
}
