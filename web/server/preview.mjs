import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import sharp from 'sharp';

export const APPLICATION_ID = 'preview-campus';
const ago = seconds => new Date(Date.now() - seconds * 1000);
const samples = [
  { device_id: 'preview-sensor-1', name: 'Environment sensor 1', age: 20, floor: 0, x: 320, y: 280, temperature: 23.4, humidity: 48, co2: 620 },
  { device_id: 'preview-sensor-2', name: 'Meeting room air quality', age: 35, floor: 1, x: 430, y: 250, temperature: 28.1, humidity: 58, co2: 1420 },
  { device_id: 'preview-sensor-3', name: 'Reception sensor', age: 900, floor: 0, x: 760, y: 150, temperature: 24.8, humidity: 51, co2: 830 },
  { device_id: 'preview-sensor-4', name: 'Utility area sensor', age: 90000, floor: 1, x: 740, y: 480, temperature: 21.2, humidity: 44, co2: 540 },
  { device_id: 'preview-sensor-5', name: 'New sensor awaiting placement', age: null, floor: null },
];
const rectangle = (x, y, width, height) => JSON.stringify({ type: 'Polygon', coordinates: [[[x, y], [x + width, y], [x + width, y + height], [x, y + height], [x, y]]] });

export function previewDatabaseUrl(override, source = 'postgres://root:root@localhost:5432/ttn_lorawan') {
  const url = new URL(override || source);
  if (!override) url.pathname = '/pulse_preview';
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !/^\/pulse_preview(?:_[a-z0-9_]+)?$/.test(url.pathname)) {
    throw new Error('Preview requires its own database named pulse_preview (or pulse_preview_*).');
  }
  return url.toString();
}

/** Bootstrap a separate PostgreSQL database; never seed the live TTS database. */
export async function seedPreview() {
  const target = new URL(previewDatabaseUrl(process.env.PULSE_DATABASE_URL));
  process.env.PULSE_DATABASE_URL = target.toString();
  const maintenance = new URL(target);
  maintenance.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: maintenance.toString(), connectionTimeoutMillis: 5000 });
  try {
    await admin.connect();
    const name = target.pathname.slice(1);
    if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount) {
      try { await admin.query(`CREATE DATABASE "${name}"`); } catch (error) { if (error.code !== '42P04') throw error; }
    }
  } finally { await admin.end(); }

  const { ready, transaction, one, insert, query } = await import('./db.mjs');
  await ready();
  await query('DELETE FROM pulse.user_sessions');
  await transaction(async () => {
    if (await one('SELECT 1 FROM pulse.buildings WHERE application_id=$1', [APPLICATION_ID])) return;
    const building = await insert('buildings', { application_id: APPLICATION_ID, building_id: 'main-building', name: 'Innovation Centre', footprint: rectangle(31.2327, 30.0441, 0.0014, 0.0008) });
    const picture = await insert('pictures', { data: await sharp(readFileSync(new URL('../public/static/preview-floor.svg', import.meta.url))).png().toBuffer() });
    const floors = [];
    const zones = [];
    for (let i = 0; i < 2; i++) {
      const floor = await insert('floors', { application_id: APPLICATION_ID, floor_id: i ? 'first-floor' : 'ground-floor', building_id: building.id, name: i ? 'First floor' : 'Ground floor', floor_number: String(i), picture_id: picture.id, picture_width: 1000, picture_height: 650 });
      floors.push(floor);
      zones.push(await insert('zones', { application_id: APPLICATION_ID, zone_id: i ? 'meeting-rooms' : 'workspace', floor_id: floor.id, name: i ? 'Meeting rooms' : 'Main workspace', geometry: rectangle(100, 100, 500, 400) }));
      await insert('assets', { application_id: APPLICATION_ID, asset_id: i ? 'air-handler' : 'reception-desk', floor_id: floor.id, zone_id: zones[i].id, name: i ? 'Air handling unit' : 'Reception desk' });
    }
    const profile = await insert('profiles', {
      profile_id: 'preview-environment', profile_code: 'PREVIEW_ENVIRONMENT', profile_name: 'Preview environment monitor', profile_version: 1, node_type: 'environment',
      description: 'Sample indoor environment readings', capabilities: ['temperature', 'humidity', 'co2'], configuration_schema: '{}', payload_encoder_key: 'json', payload_version: 1,
      f_port: 1, uplink_interval_seconds: 60, formatter_type: 'FORMATTER_NONE', formatter_parameter: '', icon_type: 'thermometer', status: 'active', enabled: true, is_system: true,
    });
    for (const [i, [field_key, label, unit]] of [['temperature', 'Temperature', '°C'], ['humidity', 'Humidity', '%'], ['co2', 'CO₂', 'ppm']].entries()) {
      await insert('profile_fields', { profile_id: profile.id, field_key, label, unit, data_type: 'number', scale: 1, signed: false, endianness: 'big', required: false, nullable: true, display_order: i, precision_digits: 1, visible_floor: true, visible_dashboard: true, auto_learned: false });
    }
    await insert('profile_rules', { profile_id: profile.id, rule_code: 'HIGH_CO2', field_key: 'co2', operator: '>', threshold_value: 1000, severity: 'warning', alarm_type: 'air_quality', message_template: 'CO2 above 1000 ppm', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true });
    for (const [i, sample] of samples.entries()) {
      const telemetry = sample.age == null ? {} : { temperature: sample.temperature, humidity: sample.humidity, co2: sample.co2, battery_percent: 85 - i * 12, rssi: -72 - i * 5, snr: 8.5 - i };
      await insert('end_devices', { application_id: APPLICATION_ID, device_id: sample.device_id, dev_eui: `000000000000000${i + 1}`, transport: 'lorawan', role: 'sensor', name: sample.name, placed: sample.floor != null,
        building_id: sample.floor == null ? null : building.id, floor_id: floors[sample.floor]?.id, zone_id: zones[sample.floor]?.id, x: sample.x, y: sample.y,
        profile_id: profile.id, profile_version: 1, capabilities: profile.capabilities, configuration_status: 'applied', telemetry: JSON.stringify(telemetry), alarm_active: i === 1,
        alarm_message: i === 1 ? 'CO2 above 1000 ppm' : 'OK', last_seen_at: sample.age == null ? null : ago(sample.age) });
      if (sample.age == null) continue;
      for (let step = 0; step < 96; step++) {
        const wave = Math.sin(step / 8 + i);
        await insert('uplink_messages', { application_id: APPLICATION_ID, device_id: sample.device_id, received_at: ago(step * 900 + sample.age), decoded_payload: JSON.stringify({ ...telemetry, temperature: +(sample.temperature + wave * 1.5).toFixed(1), humidity: +(sample.humidity + wave * 4).toFixed(1), co2: Math.round(sample.co2 + wave * 90) }) });
      }
    }
    await insert('alarms', { application_id: APPLICATION_ID, device_id: 'preview-sensor-2', node_type: 'environment', alarm_type: 'air_quality', alarm_message: 'CO2 above 1000 ppm', source: 'profile', severity: 'warning', profile_id: profile.id, profile_version: 1, rule_code: 'HIGH_CO2', field_key: 'co2', operator: '>', threshold_value: 1000, actual_value: '1420' });
    for (const gateway_id of ['preview-gateway-1', 'preview-gateway-2']) await insert('gateways', { gateway_id, application_id: APPLICATION_ID, building_id: building.id });
  });
  // Refresh sample ages on repeat runs without duplicating or resetting demo edits.
  for (const sample of samples) await query('UPDATE pulse.end_devices SET last_seen_at=$3 WHERE application_id=$1 AND device_id=$2', [APPLICATION_ID, sample.device_id, sample.age == null ? null : ago(sample.age)]);
}

/** A local, read-only TTS substitute for preview sign-in and registry data. */
export async function startPreviewStack(pulseUrl) {
  const callback = `${pulseUrl}/oauth/callback`;
  const token = randomBytes(24).toString('hex');
  const codes = new Set();
  const gateways = [1, 2].map(i => ({ ids: { gateway_id: `preview-gateway-${i}`, eui: `AABBCCDDEEFF000${i}` }, name: i === 1 ? 'Main building gateway' : 'Roof gateway', antennas: [{ location: { longitude: 31.2332 + i * 0.0002, latitude: 30.0445 } }], frequency_plan_ids: ['EU_863_870_TTN'] }));
  const application = { ids: { application_id: APPLICATION_ID }, name: 'Preview Campus', attributes: { 'pulse-latitude': '30.0445', 'pulse-longitude': '31.2334', 'pulse-zoom': '18' } };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://preview.internal');
    const json = (body, status = 200) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
    const redirect = location => { response.writeHead(302, { location, 'cache-control': 'no-store' }); response.end(); };
    try {
      if (url.pathname === '/oauth/authorize' && request.method === 'GET') {
        if (url.searchParams.get('client_id') !== 'pulse' || url.searchParams.get('redirect_uri') !== callback) return json({ message: 'Invalid preview OAuth client' }, 400);
        const code = randomBytes(16).toString('hex');
        codes.add(code);
        const target = new URL(callback);
        target.search = new URLSearchParams({ code, state: url.searchParams.get('state') || '' }).toString();
        return redirect(target.toString());
      }
      if (url.pathname === '/oauth/token' && request.method === 'POST') {
        let body = '';
        for await (const chunk of request) { body += chunk; if (body.length > 8192) return json({ message: 'Request too large' }, 413); }
        const params = new URLSearchParams(body);
        const authenticated = request.headers.authorization === `Basic ${Buffer.from('pulse:pulse-preview').toString('base64')}`;
        const grant = params.get('grant_type');
        const valid = grant === 'authorization_code' ? params.get('redirect_uri') === callback && codes.delete(params.get('code')) : grant === 'refresh_token' && params.get('refresh_token') === token;
        if (!authenticated || !valid) return json({ error: 'invalid_grant' }, 400);
        return json({ access_token: token, refresh_token: token, expires_in: 3600 });
      }
      if (url.pathname === '/oauth/logout') return redirect(pulseUrl);
      if (request.headers.authorization !== `Bearer ${token}`) return json({ code: 16, message: 'Sign in to the preview' }, 401);
      if (request.method === 'POST' && url.pathname === '/api/v3/gs/gateways/connection/stats') {
        return json({ entries: { 'preview-gateway-1': { connected_at: ago(7200), last_status_received_at: ago(15), last_uplink_received_at: ago(20), uplink_count: '425', downlink_count: '12' }, 'preview-gateway-2': { connected_at: ago(172800), disconnected_at: ago(3600), last_status_received_at: ago(3600), uplink_count: '180', downlink_count: '4' } } });
      }
      if (request.method !== 'GET') return json({ code: 7, message: 'Radio operations are unavailable in preview. Demo premises and alarm edits stay in the preview database.' }, 403);
      if (url.pathname === '/api/v3/auth_info') return json({ is_admin: true, oauth_access_token: { user_ids: { user_id: 'preview-admin' } } });
      if (url.pathname === '/api/v3/applications') return json({ applications: [application] });
      if (url.pathname === '/api/v3/gateways') return json({ gateways });
      const gateway = gateways.find(item => url.pathname === `/api/v3/gateways/${item.ids.gateway_id}`);
      if (gateway) return json(gateway);
      if (url.pathname === `/api/v3/applications/${APPLICATION_ID}`) return json(application);
      const base = `/api/v3/applications/${APPLICATION_ID}/devices`;
      const devices = samples.map(sample => ({ ids: { device_id: sample.device_id, application_ids: application.ids }, name: sample.name, last_seen_at: sample.age == null ? undefined : ago(sample.age) }));
      if (url.pathname === base) return json({ end_devices: devices });
      const device = devices.find(item => url.pathname === `${base}/${item.ids.device_id}`);
      if (device) return json(device);
      if (url.pathname.endsWith('/down')) return json({ downlinks: [] });
      return json({ code: 5, message: 'This resource is not part of the preview' }, 404);
    } catch (error) { if (!response.headersSent) json({ message: error.message }, 500); else response.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, url: `http://localhost:${server.address().port}` };
}
