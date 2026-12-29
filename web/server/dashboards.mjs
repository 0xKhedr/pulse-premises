import { RIGHTS, requireAdmin, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { integer } from './config.mjs';
import { query } from './db.mjs';
import { check, notFound } from './errors.mjs';
import { csv } from './exports.mjs';
import { renderSimplePdf } from './pdf.mjs';

// Analytics & statistics for the Dashboards tab (and shared by the Building Assistant).
// Reads exclusively from pulse.end_devices, pulse.uplink_messages, pulse.alarms and
// premises tables. Missing data is always null (never invented as 0).

export const METRICS = {
  temperature: { keys: ['temperature', 'temp', 'temperature_c', 'temperature_1'], unit: '°C', how: 'avg', label: 'Temperature' },
  humidity: { keys: ['humidity', 'relative_humidity', 'relative_humidity_2', 'humidity_1'], unit: '%', how: 'avg', label: 'Humidity' },
  co2: { keys: ['co2', 'co2_ppm', 'eco2'], unit: 'ppm', how: 'avg', label: 'CO₂' },
  pm25: { keys: ['pm25', 'pm2_5'], unit: 'µg/m³', how: 'avg', label: 'PM2.5' },
  lux: { keys: ['lux', 'light', 'illuminance', 'luminosity'], unit: 'lux', how: 'avg', label: 'Illuminance' },
  occupancy: { keys: ['occupancy', 'people_count', 'occupants', 'motion', 'presence'], unit: 'people', how: 'sum', label: 'Occupancy' },
  power_w: { keys: ['power_w', 'power', 'active_power'], unit: 'W', how: 'sum', label: 'Power' },
  energy_kwh: { keys: ['energy_kwh', 'energy', 'kwh'], unit: 'kWh', how: 'sum', label: 'Energy' },
  water_lpm: { keys: ['water_lpm', 'water_flow'], unit: 'L/min', how: 'sum', label: 'Water flow' },
  smoke: { keys: ['smoke', 'smoke_alarm'], unit: '', how: 'max', label: 'Smoke / fire' },
  leak: { keys: ['leak', 'water_leak'], unit: '', how: 'max', label: 'Water leak' },
  gas: { keys: ['gas', 'gas_alarm'], unit: '', how: 'max', label: 'Gas' },
  door_open: { keys: ['door_open'], unit: '', how: 'max', label: 'Doors / windows' },
  hvac_on: { keys: ['hvac_on'], unit: '', how: 'max', label: 'HVAC' },
  hvac_fault: { keys: ['hvac_fault'], unit: '', how: 'max', label: 'HVAC fault' },
  light_on: { keys: ['light_on'], unit: '', how: 'max', label: 'Lighting' },
  solar_kwh: { keys: ['solar_kwh', 'renewable_kwh'], unit: 'kWh', how: 'sum', label: 'Renewable' },
};

export const RANGES = {
  '1h': [3600, 60],
  '24h': [86400, 900],
  '7d': [7 * 86400, 7200],
  '30d': [30 * 86400, 21600],
};

export const DEFAULT_SETTINGS = {
  thresholds: {
    temperature: { low: 18, warn: 26, crit: 30 },
    humidity: { low: 25, warn: 65, crit: 75 },
    co2: { warn: 1000, crit: 1500 },
    pm25: { warn: 25, crit: 50 },
    approach_fraction: 0.9,
  },
  tariff: { currency: 'EUR', tariff_type: 'flat', rate_per_kwh: null, tou: [] },
  freshness_seconds: 300,
  timezone: 'UTC',
  zone_capacities: {},
};

const ALL_METRICS = ['temperature', 'humidity', 'co2', 'pm25', 'lux', 'occupancy', 'power_w', 'water_lpm'];
const SAFETY_CATS = [
  ['smoke', 'Smoke / fire'],
  ['leak', 'Water leak'],
  ['gas', 'Gas'],
  ['door_open', 'Doors / windows'],
];

export async function loadSettings() {
  const rows = await query('SELECT setting_key, setting_value FROM pulse.dashboard_settings');
  const map = Object.fromEntries(rows.map(r => [r.setting_key, r.setting_value]));
  return {
    thresholds: { ...DEFAULT_SETTINGS.thresholds, ...(map.thresholds || {}) },
    tariff: { ...DEFAULT_SETTINGS.tariff, ...(map.tariff || {}) },
    freshness_seconds: Number(map.freshness_seconds ?? integer('DEVICE_STALE_AFTER_SECONDS', 300)),
    timezone: String(map.timezone || DEFAULT_SETTINGS.timezone),
    zone_capacities: map.zone_capacities && typeof map.zone_capacities === 'object' ? map.zone_capacities : {},
  };
}

async function saveSetting(key, value) {
  await query(
    `INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value)
     VALUES (now(), now(), $1, $2::jsonb)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()`,
    [key, JSON.stringify(value)],
  );
}

/** Extracts a numeric value for a canonical metric from a telemetry object. */
export function pickMetric(telemetry, metric) {
  if (!telemetry || typeof telemetry !== 'object') return null;
  for (const key of METRICS[metric]?.keys || []) {
    if (!(key in telemetry)) continue;
    const val = telemetry[key];
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val))) return Number(val);
  }
  return null;
}

export function hasMetricKey(telemetry, metric) {
  if (!telemetry || typeof telemetry !== 'object') return false;
  return (METRICS[metric]?.keys || []).some(key => key in telemetry);
}

export function pointState(telemetry, lastSeenAt, metric, freshnessSeconds, nowMs = Date.now()) {
  if (!telemetry || typeof telemetry !== 'object' || !hasMetricKey(telemetry, metric)) return 'not_configured';
  if (pickMetric(telemetry, metric) == null) return 'no_data';
  const ts = lastSeenAt ? new Date(lastSeenAt).getTime() : null;
  if (!ts || (nowMs - ts) / 1000 > freshnessSeconds) return 'stale';
  return 'live';
}

export function thresholdStatus(metric, value, cfg) {
  const th = cfg.thresholds?.[metric];
  if (value == null || !th || typeof th !== 'object') return null;
  const frac = cfg.thresholds?.approach_fraction ?? 0.9;
  if (th.crit != null && value >= th.crit) return 'critical';
  if (th.warn != null && value >= th.warn) return 'warning';
  if (th.low != null && value < th.low) return 'warning';
  if ((metric === 'co2' || metric === 'pm25') && th.warn != null && value >= th.warn * frac) return 'approaching';
  return 'normal';
}

export function compareValues(cur, prev, unit = '') {
  if (cur == null || prev == null) return { available: false };
  const diff = cur - prev;
  const pct = prev === 0 ? null : (diff / Math.abs(prev)) * 100;
  return {
    available: true,
    previous: Number(prev.toFixed(3)),
    diff: Number(diff.toFixed(3)),
    pct: pct == null ? null : Number(pct.toFixed(1)),
    unit,
  };
}

export function comfortScore(temp, humidity, co2, pm25) {
  if (temp == null && humidity == null && co2 == null && pm25 == null) {
    return { score: null, label: 'Unavailable' };
  }
  let score = 100;
  if (temp != null) {
    if (temp < 20) score -= (20 - temp) * 5;
    else if (temp > 26) score -= (temp - 26) * 5;
  }
  if (humidity != null) {
    if (humidity < 30) score -= (30 - humidity);
    else if (humidity > 60) score -= (humidity - 60);
  }
  if (co2 != null && co2 > 800) score -= (co2 - 800) / 50;
  if (pm25 != null && pm25 > 12) score -= (pm25 - 12);
  score = Math.round(Math.max(0, Math.min(100, score)));
  const label = score >= 80 ? 'Optimal' : score >= 60 ? 'Fair' : 'Poor';
  return {
    score,
    label,
    method: '100 - 5/°C outside 20–26°C - 1/%RH outside 30–60% - 1 per 50 ppm CO₂ > 800 - 1 per µg/m³ PM2.5 > 12',
  };
}

export function resolveRange(rangeKey = '24h', customStart = null, customEnd = null) {
  if (customStart && customEnd) {
    const start = new Date(customStart);
    const end = new Date(customEnd);
    check(!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end > start, 'Invalid custom date range');
    const span = Math.round((end.getTime() - start.getTime()) / 1000);
    check(span <= 400 * 86400, 'Date range too large (max 400 days)');
    const bucket = span <= 3 * 3600 ? 60 : span <= 2 * 86400 ? 900 : span <= 10 * 86400 ? 7200 : span <= 60 * 86400 ? 21600 : 86400;
    const prevStart = new Date(start.getTime() - span * 1000);
    return { key: 'custom', span, bucket, start, end, prevStart };
  }
  const key = rangeKey in RANGES ? rangeKey : '24h';
  const [span, bucket] = RANGES[key];
  const end = new Date();
  const start = new Date(end.getTime() - span * 1000);
  const prevStart = new Date(start.getTime() - span * 1000);
  return { key, span, bucket, start, end, prevStart };
}

/** Returns the local hour (0-23) and minute (0-59) for a timestamp in an IANA timezone. */
function localHourMin(ms, timeZone = 'UTC') {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ms));
    const h = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24;
    const m = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
    return { hour: h, minute: m };
  } catch {
    const d = new Date(ms);
    return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
  }
}

function parseHHMM(text) {
  const [h, m] = String(text || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/** Electricity rate per kWh at a given timestamp, supporting flat and time-of-use tariffs. */
export function rateAt(ms, cfg) {
  const tr = cfg.tariff || {};
  if (tr.tariff_type === 'time_of_use' && Array.isArray(tr.tou) && tr.tou.length) {
    const { hour, minute } = localHourMin(ms, cfg.timezone);
    const mins = hour * 60 + minute;
    for (const w of tr.tou) {
      const from = parseHHMM(w.from);
      const to = parseHHMM(w.to);
      const hit = from <= to ? mins >= from && mins < to : mins >= from || mins < to;
      if (hit && Number.isFinite(Number(w.rate))) return Number(w.rate);
    }
  }
  return tr.rate_per_kwh != null && Number.isFinite(Number(tr.rate_per_kwh)) ? Number(tr.rate_per_kwh) : null;
}

/** Loads scoped devices for an application (optionally filtered by building_id, floor_id, zone_id). */
export async function scopedDevices(applicationId, filters = {}) {
  const conditions = ['d.application_id=$1'];
  const args = [applicationId];
  if (filters.building_id) {
    args.push(filters.building_id);
    conditions.push(`b.building_id=$${args.length}`);
  }
  if (filters.floor_id) {
    args.push(filters.floor_id);
    conditions.push(`f.floor_id=$${args.length}`);
  }
  if (filters.zone_id) {
    args.push(filters.zone_id);
    conditions.push(`z.zone_id=$${args.length}`);
  }
  return query(
    `SELECT d.device_id, d.name, d.telemetry, d.last_seen_at, d.placed, d.role,
            b.building_id, b.name AS building_name,
            f.floor_id, f.name AS floor_name,
            z.zone_id, z.name AS zone_name
     FROM pulse.end_devices d
     LEFT JOIN pulse.buildings b ON b.id=d.building_id
     LEFT JOIN pulse.floors f ON f.id=d.floor_id
     LEFT JOIN pulse.zones z ON z.id=d.zone_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY d.device_id`,
    args,
  );
}

export function computeKpi(devices, metric, cfg, nowMs = Date.now()) {
  const vals = [];
  const staleVals = [];
  const states = [];
  for (const d of devices) {
    const st = pointState(d.telemetry, d.last_seen_at, metric, cfg.freshness_seconds, nowMs);
    states.push(st);
    const v = pickMetric(d.telemetry, metric);
    if (st === 'live' && v != null) vals.push(v);
    else if (st === 'stale' && v != null) staleVals.push(v);
  }
  const { unit, how } = METRICS[metric];
  const combine = list => {
    const raw = how === 'sum' ? list.reduce((a, b) => a + b, 0) : how === 'max' ? Math.max(...list) : list.reduce((a, b) => a + b, 0) / list.length;
    return Number(raw.toFixed(2));
  };
  if (vals.length) {
    const value = combine(vals);
    return { value, unit, state: 'live', n: vals.length, status: thresholdStatus(metric, value, cfg) };
  }
  if (staleVals.length) {
    return { value: combine(staleVals), unit, state: 'stale', n: staleVals.length, status: null };
  }
  if (states.includes('no_data')) return { value: null, unit, state: 'no_data', n: 0, status: null };
  return { value: null, unit, state: 'not_configured', n: 0, status: null };
}

function withSeriesFallback(kpi, curSeries) {
  if (kpi.value != null || !curSeries?.length) return kpi;
  const latest = curSeries[curSeries.length - 1][1];
  return { ...kpi, value: latest, state: 'stale', status: null };
}

/** Fetches bucketed historical series from pulse.uplink_messages for the given devices and metrics. */
export async function bucketSeries(applicationId, deviceIds, start, end, bucketSeconds, metricNames) {
  if (!deviceIds.length) return { byMetric: Object.fromEntries(metricNames.map(m => [m, []])), raw: [] };
  const rows = await query(
    `SELECT device_id, received_at, decoded_payload
     FROM pulse.uplink_messages
     WHERE application_id=$1 AND device_id = ANY($2::varchar[]) AND received_at >= $3 AND received_at < $4
     ORDER BY received_at ASC`,
    [applicationId, deviceIds, start, end],
  );
  const buckets = new Map();
  for (const row of rows) {
    const tsSec = Math.floor(new Date(row.received_at).getTime() / 1000);
    const b = Math.floor(tsSec / bucketSeconds) * bucketSeconds;
    if (!buckets.has(b)) buckets.set(b, new Map());
    const perDev = buckets.get(b);
    if (!perDev.has(row.device_id)) perDev.set(row.device_id, {});
    const devEntry = perDev.get(row.device_id);
    for (const m of metricNames) {
      const v = pickMetric(row.decoded_payload, m);
      if (v == null) continue;
      (devEntry[m] ||= []).push(v);
    }
  }
  const sortedBuckets = [...buckets.keys()].sort((a, b) => a - b);
  const byMetric = Object.fromEntries(metricNames.map(m => [m, []]));
  for (const b of sortedBuckets) {
    const perDev = buckets.get(b);
    for (const m of metricNames) {
      const how = METRICS[m].how;
      const devVals = [];
      for (const devEntry of perDev.values()) {
        const arr = devEntry[m];
        if (!arr?.length) continue;
        devVals.push(arr.reduce((x, y) => x + y, 0) / arr.length);
      }
      if (!devVals.length) continue;
      const combined = how === 'sum' ? devVals.reduce((x, y) => x + y, 0) : how === 'max' ? Math.max(...devVals) : devVals.reduce((x, y) => x + y, 0) / devVals.length;
      byMetric[m].push([b, Number(combined.toFixed(2))]);
    }
  }
  return { byMetric, raw: rows };
}

function splitSeries(points, startSec) {
  const cur = [], prev = [];
  for (const pt of points) (pt[0] >= startSec ? cur : prev).push(pt);
  return [cur, prev];
}

function avgSeries(points) {
  return points.length ? points.reduce((sum, [, v]) => sum + v, 0) / points.length : null;
}

function seriesStats(points) {
  if (!points.length) return { min: null, max: null, avg: null, count: 0 };
  const vals = points.map(([, v]) => v);
  return {
    min: Number(Math.min(...vals).toFixed(2)),
    max: Number(Math.max(...vals).toFixed(2)),
    avg: Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2)),
    count: vals.length,
  };
}

/** Estimates energy (kWh), renewable kWh, and cost (flat or TOU) from energy_kwh / solar_kwh / power_w. */
export function computeEnergy(rawRows, startMs, endMs, cfg) {
  const perDevice = new Map();
  const byDay = new Map();
  const grouped = new Map();
  let totalCost = 0;
  let hasCost = false;
  let renewableTotal = 0;
  let hasRenewable = false;

  for (const row of rawRows) {
    const t = new Date(row.received_at).getTime();
    if (t < startMs || t >= endMs) continue;
    if (!grouped.has(row.device_id)) grouped.set(row.device_id, []);
    grouped.get(row.device_id).push({ t, payload: row.decoded_payload });
  }
  for (const [deviceId, list] of grouped.entries()) {
    const meters = list.map(item => ({ t: item.t, v: pickMetric(item.payload, 'energy_kwh') })).filter(item => item.v != null);
    let total = 0;
    const addSlice = (t, kwh) => {
      total += kwh;
      const day = new Date(t).toISOString().slice(0, 10);
      byDay.set(day, (byDay.get(day) || 0) + kwh);
      const rate = rateAt(t, cfg);
      if (rate != null) {
        totalCost += kwh * rate;
        hasCost = true;
      }
    };
    if (meters.length >= 2) {
      for (let i = 1; i < meters.length; i++) {
        const delta = meters[i].v - meters[i - 1].v;
        if (delta > 0 && delta < 10000) addSlice(meters[i].t, delta);
      }
    } else {
      const powers = list.map(item => ({ t: item.t, v: pickMetric(item.payload, 'power_w') })).filter(item => item.v != null);
      for (let i = 1; i < powers.length; i++) {
        const dtHours = Math.min(2, (powers[i].t - powers[i - 1].t) / 3600000);
        if (dtHours > 0) addSlice(powers[i].t, (((powers[i].v + powers[i - 1].v) / 2) * dtHours) / 1000);
      }
    }
    if (total > 0) perDevice.set(deviceId, Number(total.toFixed(3)));

    const solar = list.map(item => ({ t: item.t, v: pickMetric(item.payload, 'solar_kwh') })).filter(item => item.v != null);
    if (solar.length >= 2) {
      hasRenewable = true;
      for (let i = 1; i < solar.length; i++) {
        const delta = solar[i].v - solar[i - 1].v;
        if (delta > 0 && delta < 10000) renewableTotal += delta;
      }
    }
  }
  const totalKwh = perDevice.size ? Number([...perDevice.values()].reduce((a, b) => a + b, 0).toFixed(2)) : null;
  const cost = totalKwh != null && hasCost ? Number(totalCost.toFixed(2)) : null;
  const daily = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, kwh]) => [day, Number(kwh.toFixed(2))]);
  const renewable_kwh = hasRenewable ? Number(renewableTotal.toFixed(2)) : null;
  return { total_kwh: totalKwh, cost, daily, per_device: Object.fromEntries(perDevice), renewable_kwh };
}

function buildSafetyCards(devices, cfg, nowMs) {
  const cards = SAFETY_CATS.map(([key, label]) => {
    const k = computeKpi(devices, key, cfg, nowMs);
    const state = ['not_configured', 'no_data', 'stale'].includes(k.state) ? k.state : k.value ? (key === 'door_open' ? 'warning' : 'critical') : 'normal';
    return { key, label, state, source: k.state };
  });
  const online = devices.filter(d => d.last_seen_at && (nowMs - new Date(d.last_seen_at).getTime()) / 1000 <= cfg.freshness_seconds).length;
  const offline = devices.length - online;
  cards.push({ key: 'devices', label: 'Devices offline / stale', state: offline ? 'warning' : 'normal', value: offline, total: devices.length });
  return { cards, online, offline };
}

/** Computes linear regression + Pearson r for [occupancy, power_kw] pairs. */
export function linearRegression(points) {
  if (points.length < 6) return null;
  const n = points.length;
  const mx = points.reduce((s, [x]) => s + x, 0) / n;
  const my = points.reduce((s, [, y]) => s + y, 0) / n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of points) {
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
    sxy += (x - mx) * (y - my);
  }
  if (sxx <= 0 || syy <= 0) return null;
  const slope = sxy / sxx;
  const r = sxy / Math.sqrt(sxx * syy);
  return { slope: Number(slope.toFixed(4)), intercept: Number((my - slope * mx).toFixed(4)), r: Number(r.toFixed(3)), show: Math.abs(r) >= 0.3 };
}

/** Builds the dashboard payload for one section: overview, energy, environment, occupancy, or safety. */
export async function buildDashboard(applicationId, section, filters = {}) {
  const cfg = await loadSettings();
  const range = resolveRange(filters.range, filters.start, filters.end);
  const devices = await scopedDevices(applicationId, filters);
  const deviceIds = devices.map(d => d.device_id);
  const byId = new Map(devices.map(d => [d.device_id, d]));
  const nowMs = Date.now();
  const startSec = Math.floor(range.start.getTime() / 1000);

  const placeLabel = d => d?.zone_name || d?.floor_name || d?.building_name || d?.name || d?.device_id || 'Unassigned';

  const latestTs = devices.map(d => (d.last_seen_at ? new Date(d.last_seen_at).getTime() : 0)).filter(Boolean);
  const meta = {
    generated_at: new Date(nowMs).toISOString(),
    range: range.key,
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    device_count: devices.length,
    last_update: latestTs.length ? new Date(Math.max(...latestTs)).toISOString() : null,
    freshness_seconds: cfg.freshness_seconds,
    timezone: cfg.timezone,
    bucket_seconds: range.bucket,
  };

  const recentAlarms = deviceIds.length
    ? await query(
        `SELECT id, created_at, device_id, severity, alarm_type, alarm_message, acknowledged_at, resolved_at
         FROM pulse.alarms
         WHERE application_id=$1 AND device_id = ANY($2::varchar[])
         ORDER BY created_at DESC LIMIT 20`,
        [applicationId, deviceIds],
      )
    : [];

  if (section === 'overview') {
    const { byMetric, raw } = await bucketSeries(applicationId, deviceIds, range.prevStart, range.end, range.bucket, ALL_METRICS);
    const kpis = {};
    for (const m of ALL_METRICS) {
      const [cur, prev] = splitSeries(byMetric[m], startSec);
      const k = withSeriesFallback(computeKpi(devices, m, cfg, nowMs), cur);
      kpis[m] = { ...k, comparison: compareValues(avgSeries(cur), avgSeries(prev), METRICS[m].unit) };
    }
    const es = computeEnergy(raw, range.start.getTime(), range.end.getTime(), cfg);
    const ep = computeEnergy(raw, range.prevStart.getTime(), range.start.getTime(), cfg);
    const { cards, online } = buildSafetyCards(devices, cfg, nowMs);
    const worst = cards.some(c => c.state === 'critical') ? 'critical' : cards.some(c => c.state === 'warning') ? 'warning' : cards.some(c => c.state === 'normal') ? 'normal' : 'unavailable';
    const trends = Object.fromEntries(['temperature', 'humidity', 'co2', 'pm25', 'occupancy', 'power_w'].map(m => [m, splitSeries(byMetric[m], startSec)[0]]));
    const byZone = new Map();
    for (const [did, val] of Object.entries(es.per_device)) {
      const lbl = placeLabel(byId.get(did));
      byZone.set(lbl, (byZone.get(lbl) || 0) + val);
    }
    const by_zone_kwh = [...byZone.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, kwh]) => [name, Number(kwh.toFixed(2))]);
    const systems = [
      { name: 'Sensors online', state: devices.length && online === devices.length ? 'normal' : online ? 'warning' : 'no_data', note: `${online}/${devices.length} reporting` },
      { name: 'Fire / smoke', state: cards.find(c => c.key === 'smoke')?.state || 'not_configured' },
      { name: 'Water system', state: cards.find(c => c.key === 'leak')?.state || 'not_configured' },
      { name: 'Security (doors)', state: cards.find(c => c.key === 'door_open')?.state || 'not_configured' },
    ];
    return {
      meta,
      kpis,
      safety: { state: worst, cards },
      energy: { total_kwh: es.total_kwh, cost: es.cost, currency: cfg.tariff.currency, comparison: compareValues(es.total_kwh, ep.total_kwh, 'kWh'), daily: es.daily },
      trends,
      by_zone_kwh,
      systems,
      alarms: recentAlarms.slice(0, 8),
      thresholds: cfg.thresholds,
    };
  }

  if (section === 'energy') {
    const { byMetric, raw } = await bucketSeries(applicationId, deviceIds, range.prevStart, range.end, range.bucket, ['power_w', 'energy_kwh', 'solar_kwh']);
    const [cur, prev] = splitSeries(byMetric.power_w, startSec);
    const es = computeEnergy(raw, range.start.getTime(), range.end.getTime(), cfg);
    const ep = computeEnergy(raw, range.prevStart.getTime(), range.start.getTime(), cfg);
    const peak = cur.length ? Math.max(...cur.map(([, v]) => v)) : null;
    const prevPeak = prev.length ? Math.max(...prev.map(([, v]) => v)) : null;
    const byZone = new Map();
    for (const [did, val] of Object.entries(es.per_device)) {
      const lbl = placeLabel(byId.get(did));
      byZone.set(lbl, (byZone.get(lbl) || 0) + val);
    }
    const ranked = [...byZone.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, kwh]) => [name, Number(kwh.toFixed(2))]);
    let abnormal = [];
    if (cur.length >= 12) {
      const vals = cur.map(([, v]) => v);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length);
      if (sd > 0) abnormal = cur.filter(([, v]) => v > mean + 2 * sd);
    }
    const renewable = es.renewable_kwh == null
      ? { value: null, unit: '%', state: 'not_configured', unavailable_reason: 'No renewable meter configured' }
      : !es.total_kwh
        ? { value: null, unit: '%', state: 'no_data', generated_kwh: es.renewable_kwh, unavailable_reason: 'No consumption data' }
        : { value: Number(((Math.min(es.renewable_kwh, es.total_kwh) / es.total_kwh) * 100).toFixed(1)), unit: '%', state: 'live', generated_kwh: es.renewable_kwh };
    const tariffConfigured = cfg.tariff.tariff_type === 'time_of_use' ? (cfg.tariff.tou?.length ?? 0) > 0 : cfg.tariff.rate_per_kwh != null;
    return {
      meta,
      kpis: {
        energy_kwh: { value: es.total_kwh, unit: 'kWh', state: es.total_kwh == null ? 'no_data' : 'live', comparison: compareValues(es.total_kwh, ep.total_kwh, 'kWh') },
        cost: { value: es.cost, currency: cfg.tariff.currency, comparison: compareValues(es.cost, ep.cost, cfg.tariff.currency), unavailable_reason: es.cost != null ? null : !tariffConfigured ? 'No electricity tariff configured (Settings)' : 'No energy data' },
        peak_power: { value: peak, unit: 'W', comparison: compareValues(peak, prevPeak, 'W') },
        current_power: withSeriesFallback(computeKpi(devices, 'power_w', cfg, nowMs), cur),
        renewable,
      },
      power_series: cur,
      previous_power_series: prev,
      power_stats: seriesStats(cur),
      daily_kwh: es.daily,
      previous_daily_kwh: ep.daily,
      by_zone: ranked,
      abnormal,
      tariff: cfg.tariff,
    };
  }

  if (section === 'environment') {
    const names = ['temperature', 'humidity', 'co2', 'pm25', 'lux'];
    const { byMetric } = await bucketSeries(applicationId, deviceIds, range.prevStart, range.end, range.bucket, names);
    const kpis = {};
    const series = {};
    const stats = {};
    for (const m of names) {
      const [cur, prev] = splitSeries(byMetric[m], startSec);
      const k = withSeriesFallback(computeKpi(devices, m, cfg, nowMs), cur);
      kpis[m] = { ...k, comparison: compareValues(avgSeries(cur), avgSeries(prev), METRICS[m].unit) };
      series[m] = cur;
      stats[m] = seriesStats(cur);
    }
    const comfort = comfortScore(kpis.temperature.value, kpis.humidity.value, kpis.co2.value, kpis.pm25.value);
    const co2Warn = cfg.thresholds?.co2?.warn;
    const minutes_co2_above_warning = series.co2.length && co2Warn != null
      ? Math.round((series.co2.filter(([, v]) => v >= co2Warn).length * range.bucket) / 60)
      : null;
    const zones = devices.map(d => {
      const t = pickMetric(d.telemetry, 'temperature');
      const h = pickMetric(d.telemetry, 'humidity');
      const c = pickMetric(d.telemetry, 'co2');
      const p = pickMetric(d.telemetry, 'pm25');
      return { device_id: d.device_id, place: placeLabel(d), temperature: t, humidity: h, co2: c, pm25: p, status: thresholdStatus('co2', c, cfg) || thresholdStatus('temperature', t, cfg) || 'normal' };
    });
    return { meta, kpis, comfort, series, stats, zones, minutes_co2_above_warning, thresholds: cfg.thresholds };
  }

  if (section === 'occupancy') {
    const { byMetric } = await bucketSeries(applicationId, deviceIds, range.prevStart, range.end, range.bucket, ['occupancy', 'power_w']);
    const [cur, prev] = splitSeries(byMetric.occupancy, startSec);
    const [curPower] = splitSeries(byMetric.power_w, startSec);
    const current = withSeriesFallback(computeKpi(devices, 'occupancy', cfg, nowMs), cur);
    const stats = seriesStats(cur);

    // 24-hour hourly profile & peak 2-hour window
    const byHour = Array.from({ length: 24 }, () => []);
    for (const [tsSec, val] of cur) {
      const { hour } = localHourMin(tsSec * 1000, cfg.timezone);
      byHour[hour].push(val);
    }
    const hourly_profile = byHour.map((vals, hour) => [hour, vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1)) : 0]);
    const activeHours = byHour.filter(v => v.length > 0).length;
    let peak_hours = null;
    if (activeHours >= 6) {
      let bestH = 0, bestSum = -1;
      for (let h = 0; h < 24; h++) {
        const s = hourly_profile[h][1] + hourly_profile[(h + 1) % 24][1];
        if (s > bestSum) { bestSum = s; bestH = h; }
      }
      peak_hours = `${String(bestH).padStart(2, '0')}:00 – ${String((bestH + 2) % 24).padStart(2, '0')}:00`;
    }

    // Occupancy vs Power (kW) scatter + linear regression
    const powerMap = new Map(curPower);
    const scatterPoints = cur
      .filter(([t]) => powerMap.has(t))
      .map(([t, occ]) => [occ, Number((powerMap.get(t) / 1000).toFixed(3))]);
    const regression = linearRegression(scatterPoints);

    // Per-zone occupancy & utilization using configured zone capacities
    const caps = cfg.zone_capacities || {};
    let capSum = 0, occSum = 0;
    const byZone = devices.map(d => {
      const occ = pickMetric(d.telemetry, 'occupancy');
      const state = pointState(d.telemetry, d.last_seen_at, 'occupancy', cfg.freshness_seconds, nowMs);
      const capKey = d.zone_id ? `${applicationId}:${d.zone_id}` : null;
      const capacity = capKey && caps[capKey] != null ? Number(caps[capKey]) : null;
      const utilization = occ != null && capacity ? Number(((occ / capacity) * 100).toFixed(1)) : null;
      if (occ != null && capacity) { capSum += capacity; occSum += occ; }
      return { device_id: d.device_id, zone_id: d.zone_id, place: placeLabel(d), occupancy: occ, capacity, utilization, state };
    });

    return {
      meta,
      kpis: {
        current: { ...current, comparison: compareValues(avgSeries(cur), avgSeries(prev), 'people') },
        peak: { value: stats.max, unit: 'people' },
        average: { value: stats.avg, unit: 'people' },
        utilization: { value: capSum ? Number(((occSum / capSum) * 100).toFixed(1)) : null, unit: '%', state: capSum ? 'live' : 'not_configured', unavailable_reason: capSum ? null : 'Set zone capacities below' },
        peak_hours: { value: peak_hours, state: peak_hours ? 'live' : 'no_data' },
      },
      series: cur,
      stats,
      hourly_profile,
      scatter: { points: scatterPoints, regression },
      by_zone: byZone,
    };
  }

  if (section === 'safety') {
    const { cards, online, offline } = buildSafetyCards(devices, cfg, nowMs);
    const openAlarms = recentAlarms.filter(a => !a.resolved_at);
    return { meta, cards, online, offline, open_alarms: openAlarms, recent_alarms: recentAlarms };
  }

  throw notFound('dashboard section');
}

function buildReportPdf(applicationId, section, data) {
  const title = `Smart Building Report - ${section.charAt(0).toUpperCase() + section.slice(1)}`;
  const lines = [
    { kind: 'h1', text: title },
    { kind: 'text', text: `Site: ${applicationId}   |   Period: ${data.meta.range} (${data.meta.start.slice(0, 16)} to ${data.meta.end.slice(0, 16)} UTC)` },
    { kind: 'text', text: `Generated: ${data.meta.generated_at.slice(0, 19).replace('T', ' ')} UTC   |   Devices in scope: ${data.meta.device_count}` },
    { kind: 'rule' },
  ];

  if (data.kpis && Object.keys(data.kpis).length) {
    lines.push({ kind: 'h2', text: 'Key Performance Indicators' });
    lines.push({ kind: 'row', bold: true, cols: ['Metric', 'Current Value', 'State', 'Comparison / Note'] });
    for (const [key, k] of Object.entries(data.kpis)) {
      const val = k.value == null ? '-' : `${k.value} ${k.unit || k.currency || ''}`.trim();
      const note = k.comparison?.available ? `${k.comparison.pct != null ? `${k.comparison.pct}%` : k.comparison.diff} vs prev` : (k.unavailable_reason || k.status || '');
      lines.push({ kind: 'row', cols: [key.replaceAll('_', ' '), val, k.state || '-', String(note)] });
    }
    lines.push({ kind: 'rule' });
  }

  if (data.comfort?.score != null) {
    lines.push({ kind: 'h2', text: `Indoor Comfort Score: ${data.comfort.score}/100 (${data.comfort.label})` });
    if (data.minutes_co2_above_warning != null) {
      lines.push({ kind: 'text', text: `Minutes CO2 above warning threshold: ${data.minutes_co2_above_warning} min` });
    }
  }

  const zones = data.by_zone_kwh || data.by_zone;
  if (Array.isArray(zones) && zones.length) {
    lines.push({ kind: 'h2', text: 'Zone / Device Breakdown' });
    if (Array.isArray(zones[0])) {
      lines.push({ kind: 'row', bold: true, cols: ['Location', 'Energy (kWh)', '', ''] });
      for (const [name, kwh] of zones) lines.push({ kind: 'row', cols: [name, `${kwh} kWh`, '', ''] });
    } else {
      lines.push({ kind: 'row', bold: true, cols: ['Location', 'Occupancy', 'Capacity', 'Utilization'] });
      for (const z of zones.slice(0, 20)) {
        lines.push({ kind: 'row', cols: [z.place, z.occupancy ?? '-', z.capacity ?? '-', z.utilization != null ? `${z.utilization}%` : '-'] });
      }
    }
    lines.push({ kind: 'rule' });
  }

  const alarms = data.recent_alarms || data.alarms || [];
  if (alarms.length) {
    lines.push({ kind: 'h2', text: `Recent Alerts (${alarms.length})` });
    lines.push({ kind: 'row', bold: true, cols: ['Time', 'Device', 'Severity', 'Message'] });
    for (const a of alarms.slice(0, 15)) {
      lines.push({ kind: 'row', cols: [String(a.created_at || '').slice(0, 16).replace('T', ' '), a.device_id, a.severity || 'info', a.alarm_message || ''] });
    }
  }

  return renderSimplePdf(lines);
}

const SECTIONS = new Set(['overview', 'energy', 'environment', 'occupancy', 'safety']);

export function dashboardRoutes(add) {
  add('GET', '/applications/{application_id}/dashboards/{section}', async context => {
    const { application_id: appId, section } = context.params;
    await requireRights(context, appId, RIGHTS.devicesRead);
    check(SECTIONS.has(section), 'Unknown dashboard section');
    const filters = {
      range: context.query.get('range') || '24h',
      start: context.query.get('start') || null,
      end: context.query.get('end') || null,
      building_id: context.query.get('building_id') || null,
      floor_id: context.query.get('floor_id') || null,
      zone_id: context.query.get('zone_id') || null,
    };
    const data = await buildDashboard(appId, section, filters);
    const fmt = context.query.get('format');
    if (fmt === 'csv') {
      const rows = section === 'safety'
        ? (data.cards || []).map(card => ({
            metric: card.key,
            label: card.label,
            state: card.state,
            value: card.value ?? '',
            total: card.total ?? '',
          }))
        : Object.entries(data.kpis || {}).map(([metric, k]) => ({
            metric,
            value: k.value ?? '',
            unit: k.unit ?? k.currency ?? '',
            state: k.state ?? '',
            status: k.status ?? '',
          }));
      return csv(rows, `${appId}-${section}-report.csv`);
    }
    if (fmt === 'pdf') {
      const pdf = buildReportPdf(appId, section, data);
      const day = new Date().toISOString().slice(0, 10);
      return new Response(pdf, {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="smart_building_${section}_report_${day}.pdf"`,
          'cache-control': 'no-store',
        },
      });
    }
    return data;
  });

  add('GET', '/dashboard_settings', async () => ({ settings: await loadSettings() }));

  add('PUT', '/dashboard_settings', async context => {
    requireAdmin(context);
    const incoming = context.body.settings || context.body || {};
    check(incoming && typeof incoming === 'object', 'settings object is required');
    const allowed = ['thresholds', 'tariff', 'freshness_seconds', 'timezone', 'zone_capacities'];
    for (const key of allowed) {
      if (!(key in incoming)) continue;
      if (key === 'freshness_seconds') {
        const n = Number(incoming[key]);
        check(Number.isFinite(n) && n >= 10 && n <= 86400, 'freshness_seconds must be between 10 and 86400');
        await saveSetting(key, Math.round(n));
      } else {
        await saveSetting(key, incoming[key]);
      }
    }
    await audit(context, 'update_dashboard_settings', 'dashboard_settings', Object.keys(incoming).join(','));
    return { settings: await loadSettings() };
  });
}
