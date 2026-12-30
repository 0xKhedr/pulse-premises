import { requireRights, RIGHTS, sessionById } from './auth.mjs';
import { audit } from './audit.mjs';
import { queueBleCommand } from './ble-control.mjs';
import { one, query, transaction, update } from './db.mjs';
import { check } from './errors.mjs';
import { tts, enc } from './tts.mjs';
import { isDeepStrictEqual } from 'node:util';

const cairo = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const cairoHMS = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const write = [RIGHTS.devicesRead, RIGHTS.devicesWrite, 'RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE'];

// The BLE bridge wakes 15 minutes early to cover worst-case ESP32 RTC drift
// across a 12-hour night so it is already scanning when BLE children wake up.
export const BRIDGE_LEAD_SECONDS = 900;
export const BRIDGE_WAIT_GRACE_SECONDS = 300;
const MAX_BLE_SECONDS = 0xffffff;
const MAX_U32_SECONDS = 0xffffffff;

function parseClockSeconds(hms) {
  const [h, m, s = 0] = hms.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export function periodAt({ day_start, night_start }, date = new Date()) {
  const time = cairo.format(date);
  return (day_start < night_start ? time >= day_start && time < night_start : time >= day_start || time < night_start)
    ? 'day' : 'night';
}

/** Exact seconds from `date` until the next Cairo `day_start` (DST-aware). */
export function secondsUntilDay({ day_start }, date = new Date()) {
  const nowSec = parseClockSeconds(cairoHMS.format(date));
  const targetSec = parseClockSeconds(day_start);
  let delta = (targetSec - nowSec + 86400) % 86400 || 86400;
  const candidate = new Date(date.getTime() + delta * 1000);
  const candSec = parseClockSeconds(cairoHMS.format(candidate));
  let err = candSec - targetSec;
  if (err > 43200) err -= 86400;
  if (err < -43200) err += 86400;
  delta -= err;
  return Math.max(1, Math.round(delta));
}

export function targetDaySeconds(plan, deviceId) {
  const override = plan?.device_intervals?.[deviceId];
  return Number.isInteger(override) && override >= 1 ? override : plan.day_seconds;
}

export function validateSchedule(body) {
  const time = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const valid = n => Number.isInteger(n) && n >= 1 && n <= MAX_U32_SECONDS;
  const nightMode = body.night_mode ?? 'sleep';
  check(typeof body.enabled === 'boolean', 'Choose whether to enable this schedule');
  check(time(body.day_start) && time(body.night_start) && body.day_start !== body.night_start, 'Choose different start times');
  check(nightMode === 'sleep' || nightMode === 'interval', 'Night mode must be sleep or interval');
  check(valid(body.day_seconds), 'Daytime interval must be a positive whole number of seconds');
  if (nightMode === 'interval' || body.night_seconds !== undefined) {
    check(valid(body.night_seconds), 'Nighttime interval must be a positive whole number of seconds');
  }
  if (body.device_intervals !== undefined) {
    check(body.device_intervals && typeof body.device_intervals === 'object' && !Array.isArray(body.device_intervals), 'device_intervals must be an object');
    for (const [deviceId, value] of Object.entries(body.device_intervals)) {
      check(typeof deviceId === 'string' && deviceId.length > 0 && deviceId.length <= 64, 'Invalid device identifier in device_intervals');
      if (value != null) check(valid(value), `Interval for ${deviceId} must be a positive whole number of seconds`);
    }
  }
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

const inventory = app => query(`SELECT d.device_id,d.name,d.asset_id,d.transport,d.role,d.bridge_device_id,d.ble_enabled,d.sleeping_until,
    d.telemetry->>'bridge_interval_seconds' AS reported,
    d.telemetry->>'bridge_sleep_seconds' AS reported_sleep,
    d.telemetry->>'bridge_sleep_until' AS reported_sleep_until,
    c.kind AS ack_kind, c.sequence, c.status AS ack, c.interval_seconds AS applied
  FROM pulse.end_devices d LEFT JOIN pulse.ble_downlinks c USING (application_id,device_id)
  WHERE d.application_id=$1 ORDER BY d.device_id`, [app]);

export function intervalPayload(seconds) {
  const bytes = Buffer.from([1, 1, 0, 0, 0, 0]);
  bytes.writeUInt32BE(seconds, 2);
  return bytes.toString('base64');
}

export function sleepPayload(seconds) {
  const bytes = Buffer.from([1, 2, 0, 0, 0, 0]);
  bytes.writeUInt32BE(seconds, 2);
  return bytes.toString('base64');
}

async function dispatch(context, device, seconds, kind = 'interval') {
  const { application_id } = context.params;
  const device_id = device.device_id;
  if (device.transport === 'ble') {
    const clamped = Math.min(seconds, MAX_BLE_SECONDS);
    const { command } = await queueBleCommand({
      ...context,
      params: { application_id, device_id },
      body: { kind, interval_seconds: clamped },
    });
    check(command.status === 'queued' || command.status === 'applied', 'BLE command was not queued');
    return { sequence: command.sequence, status: command.status, seconds: clamped };
  }
  const frm_payload = kind === 'sleep' ? sleepPayload(seconds) : intervalPayload(seconds);
  await tts(context.session, 'POST', '/api/v3/as/applications/' + enc(application_id) + '/devices/' + enc(device_id) + '/down/push',
    { downlinks: [{ f_port: 42, frm_payload, confirmed: true, priority: 'NORMAL' }] });
  return { status: 'queued', seconds };
}

async function runSchedule(id) {
  await transaction(async () => {
    const plan = await one('SELECT * FROM pulse.asset_schedules WHERE id=$1 AND (enabled OR restoring) FOR UPDATE SKIP LOCKED', [id]);
    if (!plan) return;
    const application_id = plan.application_id;
    const now = new Date();
    const nowIso = now.toISOString();
    const phase = plan.enabled ? periodAt(plan, now) : 'day';
    const nightMode = plan.night_mode || 'sleep';
    const list = targets(plan.asset_id, await inventory(application_id)).filter(d => !d.skip);
    // Slow/sleep children first. Speed up the bridge first in the morning.
    list.sort((a, b) => (Number(a.role === 'ble_bridge') - Number(b.role === 'ble_bridge')) * (phase === 'night' ? 1 : -1));

    const results = Object.create(null);
    let context = null;
    let failed = false;
    let scheduleSleepUntil = null;

    async function ensureContext() {
      if (context) return true;
      const session = await sessionById(plan.session_id);
      if (!session) {
        await update('asset_schedules', id, { error: 'Session ended. Sign in and save again to resume.' });
        return false;
      }
      context = { session, params: { application_id } };
      await requireRights(context, application_id, ...write);
      return true;
    }

    if (phase === 'night' && nightMode === 'sleep') {
      const remaining = secondsUntilDay(plan, now);
      const wakeAt = new Date(now.getTime() + remaining * 1000);
      const nightKey = wakeAt.toISOString().slice(0, 16);
      scheduleSleepUntil = wakeAt;

      for (const d of list) {
        const old = plan.results?.[d.device_id];
        const daySeconds = targetDaySeconds(plan, d.device_id);
        const isBridge = d.role === 'ble_bridge';

        if (old?.mode === 'sleep' && old.night_key === nightKey && old.status !== 'failed' && old.route === d.bridge_device_id) {
          results[d.device_id] = old;
          continue;
        }

        if (isBridge) {
          // Wait until every eligible BLE child routed via this bridge has ACKed sleep (or grace expired).
          const children = list.filter(c => c.transport === 'ble' && c.bridge_device_id === d.device_id);
          const allChildrenReady = children.every(c => {
            const cr = results[c.device_id];
            if (!cr || cr.mode !== 'sleep' || cr.night_key !== nightKey || cr.status === 'failed') return false;
            const acked = c.ack_kind === 'sleep' && Number(c.sequence) === cr.sequence && c.ack === 'applied';
            const graceElapsed = cr.at && (now.getTime() - new Date(cr.at).getTime()) >= BRIDGE_WAIT_GRACE_SECONDS * 1000;
            return acked || graceElapsed;
          });
          if (!allChildrenReady) {
            results[d.device_id] = {
              mode: 'waiting_children',
              night_key: nightKey,
              day_seconds: daySeconds,
              route: d.bridge_device_id,
              status: 'waiting_children',
              at: old?.mode === 'waiting_children' && old.night_key === nightKey ? old.at : nowIso,
            };
            continue;
          }
          const bridgeSleep = remaining - BRIDGE_LEAD_SECONDS;
          if (bridgeSleep < 60) {
            results[d.device_id] = {
              mode: 'awake_early',
              night_key: nightKey,
              day_seconds: daySeconds,
              route: d.bridge_device_id,
              status: 'awake_early',
              at: nowIso,
            };
            continue;
          }
          if (!await ensureContext()) return;
          const bridgeWakeAt = new Date(now.getTime() + bridgeSleep * 1000);
          const record = {
            mode: 'sleep',
            seconds: bridgeSleep,
            day_seconds: daySeconds,
            night_key: nightKey,
            sleep_until: bridgeWakeAt.toISOString(),
            route: d.bridge_device_id,
            at: nowIso,
          };
          try {
            results[d.device_id] = { ...record, ...await dispatch(context, d, bridgeSleep, 'sleep') };
            await query('UPDATE pulse.end_devices SET sleeping_until=$3 WHERE application_id=$1 AND device_id=$2',
              [application_id, d.device_id, bridgeWakeAt]);
          } catch {
            failed = true;
            results[d.device_id] = { ...record, status: 'failed' };
          }
          continue;
        }

        if (remaining < 60) {
          results[d.device_id] = {
            mode: 'awake_early',
            night_key: nightKey,
            day_seconds: daySeconds,
            route: d.bridge_device_id,
            status: 'awake_early',
            at: nowIso,
          };
          continue;
        }
        if (!await ensureContext()) return;
        const record = {
          mode: 'sleep',
          seconds: remaining,
          day_seconds: daySeconds,
          night_key: nightKey,
          sleep_until: wakeAt.toISOString(),
          route: d.bridge_device_id,
          at: nowIso,
        };
        try {
          results[d.device_id] = { ...record, ...await dispatch(context, d, remaining, 'sleep') };
          await query('UPDATE pulse.end_devices SET sleeping_until=$3 WHERE application_id=$1 AND device_id=$2',
            [application_id, d.device_id, wakeAt]);
        } catch {
          failed = true;
          results[d.device_id] = { ...record, status: 'failed' };
        }
      }
    } else {
      for (const d of list) {
        const seconds = phase === 'day' ? targetDaySeconds(plan, d.device_id) : plan.night_seconds;
        const old = plan.results?.[d.device_id];
        if (old?.mode !== 'sleep' && old?.mode !== 'waiting_children' && old?.mode !== 'awake_early'
            && old?.seconds === seconds && old.status !== 'failed' && old.route === d.bridge_device_id) {
          results[d.device_id] = old;
          continue;
        }
        // Devices waking from one-shot overnight sleep automatically resume their saved daytime interval.
        if (phase === 'day' && plan.enabled && old?.mode === 'sleep' && old.status !== 'failed'
            && old.day_seconds === seconds && old.route === d.bridge_device_id) {
          results[d.device_id] = { mode: 'interval', seconds, day_seconds: seconds, route: d.bridge_device_id, status: 'resumed', at: nowIso };
          await query('UPDATE pulse.end_devices SET scheduled_interval=$3, sleeping_until=NULL WHERE application_id=$1 AND device_id=$2',
            [application_id, d.device_id, seconds]);
          continue;
        }
        if (!await ensureContext()) return;
        const record = { mode: 'interval', seconds, day_seconds: targetDaySeconds(plan, d.device_id), route: d.bridge_device_id, at: nowIso };
        try {
          results[d.device_id] = { ...record, ...await dispatch(context, d, seconds, 'interval') };
          await query('UPDATE pulse.end_devices SET scheduled_interval=$3, sleeping_until=NULL WHERE application_id=$1 AND device_id=$2',
            [application_id, d.device_id, seconds]);
        } catch {
          failed = true;
          results[d.device_id] = { ...record, status: 'failed' };
        }
      }
    }

    const error = failed ? 'Some requests failed. Pulse will retry.' : null;
    const prevSleepIso = plan.sleep_until ? new Date(plan.sleep_until).toISOString() : null;
    const nextSleepIso = scheduleSleepUntil ? scheduleSleepUntil.toISOString() : null;
    if (plan.restoring || plan.phase !== phase || plan.error !== error || prevSleepIso !== nextSleepIso
        || !isDeepStrictEqual({ ...results }, plan.results)) {
      await update('asset_schedules', id, {
        phase,
        sleep_until: scheduleSleepUntil,
        results: JSON.stringify(results),
        restoring: failed && !plan.enabled,
        error,
      });
    }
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
      COALESCE(s.night_mode,'sleep') AS night_mode, COALESCE(s.device_intervals,'{}'::jsonb) AS device_intervals,
      s.sleep_until,s.phase,s.results,s.error,s.restoring
      FROM pulse.assets a LEFT JOIN pulse.asset_schedules s ON s.asset_id=a.id
      WHERE a.application_id=$1 ORDER BY a.name,a.asset_id`, [app]);
    return {
      local_time: cairo.format(new Date()),
      assets: assets.map(({ id, results, device_intervals, ...asset }) => ({
        ...asset,
        device_intervals: device_intervals || {},
        devices: targets(id, devices).map(d => {
          const job = results?.[d.device_id];
          const isSleep = job?.mode === 'sleep';
          const confirmed = job && job.status !== 'failed' && (
            isSleep
              ? (d.transport === 'ble'
                  ? d.ack_kind === 'sleep' && Number(d.sequence) === job.sequence && d.ack === 'applied'
                  : Number(d.reported_sleep) === job.seconds)
              : (d.transport === 'ble'
                  ? d.ack_kind === 'interval' && Number(d.sequence) === job.sequence && d.ack === 'applied'
                  : Number(d.reported) === job.seconds)
          );
          return {
            device_id: d.device_id,
            name: d.name,
            type: d.role === 'ble_bridge' ? 'Bridge' : d.transport === 'ble' ? 'BLE' : 'LoRaWAN',
            skip: d.skip,
            day_seconds: device_intervals?.[d.device_id] ?? null,
            mode: job?.mode,
            seconds: job?.seconds,
            sleep_until: job?.sleep_until || d.sleeping_until || null,
            status: confirmed ? 'confirmed' : job?.status,
          };
        }),
      })),
    };
  });
  add('PUT', base + '/{asset_id}', async ctx => {
    const { application_id, asset_id } = ctx.params;
    await requireRights(ctx, application_id, ...write);
    validateSchedule(ctx.body);
    const { enabled, day_start, night_start, day_seconds } = ctx.body;
    const night_mode = ctx.body.night_mode ?? 'sleep';
    const night_seconds = ctx.body.night_seconds ?? 3600;
    const device_intervals = {};
    if (ctx.body.device_intervals) {
      for (const [k, v] of Object.entries(ctx.body.device_intervals)) {
        if (v != null) device_intervals[k] = v;
      }
    }
    const asset = await one('SELECT id FROM pulse.assets WHERE application_id=$1 AND asset_id=$2', [application_id, asset_id]);
    check(asset, 'Asset not found', 'not_found');
    const settings = { enabled, day_start, night_start, day_seconds, night_seconds, night_mode, device_intervals };
    await query(`INSERT INTO pulse.asset_schedules AS s
      (application_id,asset_id,session_id,enabled,day_start,night_start,day_seconds,night_seconds,night_mode,device_intervals)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT (asset_id) DO UPDATE SET
      session_id=excluded.session_id, enabled=excluded.enabled, day_start=excluded.day_start, night_start=excluded.night_start,
      day_seconds=excluded.day_seconds, night_seconds=excluded.night_seconds, night_mode=excluded.night_mode,
      device_intervals=excluded.device_intervals, error=NULL, updated_at=now(),
      restoring=(s.enabled OR s.restoring) AND NOT excluded.enabled,
      results=CASE WHEN excluded.enabled AND NOT s.enabled THEN '{}'::jsonb ELSE s.results END`,
      [application_id, asset.id, ctx.session.id, enabled, day_start, night_start, day_seconds, night_seconds, night_mode, JSON.stringify(device_intervals)]);
    await audit(ctx, 'asset_schedule_saved', 'asset', asset_id, settings, application_id);
    return settings;
  });
}
