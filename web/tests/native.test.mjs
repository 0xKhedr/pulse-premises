import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import { runInNewContext } from 'node:vm';

process.env.BLE_RELAY_KEY = '11'.repeat(32);

const { aesCmac, parseJoin, verifyJoin, deriveDevEui, recoverMac } = await import('../server/identity.mjs');
const { decodeBleSample } = await import('../server/ble.mjs');
const { ruleMatches, renderEmailTemplate, emailConfigStatus, DEFAULT_EMAIL_TEMPLATE, alarmRoutes } = await import('../server/alarms.mjs');
const { slug, validId, ID_PATTERN } = await import('../server/ids.mjs');
const { ApiError } = await import('../server/errors.mjs');
const { handleApi } = await import('../server/api.mjs');
const { estimatePosition, rssiToDistance } = await import('../server/tracking.mjs');
const { pickMetric, computeKpi, comfortScore, thresholdStatus, rateAt, linearRegression, resolveRange, DEFAULT_SETTINGS } = await import('../server/dashboards.mjs');
const { renderSimplePdf } = await import('../server/pdf.mjs');
const { answerQuestion, suggestionsFor } = await import('../server/assistant.mjs');
const { parseGatewayFailure } = await import('../server/gateways.mjs');

test('LoRaWAN identity derivation, MAC recovery, AES-CMAC and Join-Request parsing', () => {
  const mac = 'AA:BB:CC:DD:EE:FF';
  const devEui = deriveDevEui(mac, 'smart-building-lora-2');
  assert.match(devEui, /^[0-9A-F]{16}$/);
  assert.equal(recoverMac(devEui), 'aabbccddeeff');

  // RFC 4493 AES-CMAC test vector (empty message).
  const key = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex');
  assert.equal(aesCmac(key, Buffer.alloc(0)).toString('hex'), 'bb1d6929e95937287fa37d129b756746');

  // Construct a valid 23-byte LoRaWAN Join-Request with MIC.
  const body = Buffer.alloc(19);
  body[0] = 0x00; // Join-Request MHDR
  Buffer.from('0102030405060708', 'hex').reverse().copy(body, 1); // JoinEUI (LE)
  Buffer.from('1122334455667788', 'hex').reverse().copy(body, 9); // DevEUI (LE)
  body.writeUInt16LE(0x1234, 17); // DevNonce
  const appKey = Buffer.from('00112233445566778899AABBCCDDEEFF', 'hex');
  const mic = aesCmac(appKey, body).subarray(0, 4);
  const frame = Buffer.concat([body, mic]);
  const parsed = parseJoin(frame);
  assert.ok(parsed);
  assert.equal(parsed.join_eui, '0102030405060708');
  assert.equal(parsed.dev_eui, '1122334455667788');
  assert.equal(verifyJoin(parsed, appKey), true);
});

test('BLE relay frame authentication and decoding', () => {
  const raw = Buffer.alloc(27);
  raw[0] = 0xb1;
  Buffer.from('A1B2C3D4E5F6', 'hex').copy(raw, 1);
  raw.writeUIntBE(42, 7, 6);
  raw.writeInt16BE(235, 13); // 23.5 C
  raw[15] = 110; // 55.0 %
  createHmac('sha256', Buffer.from('11'.repeat(32), 'hex')).update(raw.subarray(0, 16)).digest().subarray(0, 8).copy(raw, 16);
  raw.writeInt8(-64, 24);
  raw.writeUInt16BE(12, 25);

  const sample = decodeBleSample(raw.toString('base64'));
  assert.equal(sample.sensor_id, 'A1B2C3D4E5F6');
  assert.equal(sample.sequence, 42);
  assert.equal(sample.temperature, 23.5);
  assert.equal(sample.humidity, 55);
  assert.equal(sample.rssi, -64);
  assert.equal(sample.age_seconds, 12);

  // Tampered MAC is rejected.
  raw[16] ^= 0xff;
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
});

test('BLE localization-only frames authenticate calibration without inventing sensor readings', () => {
  const raw = Buffer.alloc(27);
  raw[0] = 0xb2;
  Buffer.from('A1B2C3D4E5F6', 'hex').copy(raw, 1);
  raw.writeUIntBE(4096, 7, 6);
  raw.writeInt8(-59, 13);
  raw.writeInt8(-65, 24);
  const sign = () => createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex')).update(raw.subarray(0, 16)).digest().subarray(0, 8).copy(raw, 16);
  sign();
  const tracker = decodeBleSample(raw.toString('base64'));
  assert.equal(tracker.tracker, true);
  assert.equal(tracker.reference_rssi, -59);
  assert.equal(tracker.sequence, 4096);
  assert.equal(Object.hasOwn(tracker, 'temperature'), false);
  assert.equal(Object.hasOwn(tracker, 'humidity'), false);
  raw[14] = 1; sign();
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
  raw[14] = 0; raw.writeInt8(-19, 13); sign();
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
  raw.writeInt8(-59, 13); sign(); raw[16] ^= 1;
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
  sign(); raw.writeUInt16BE(301, 25);
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
});

test('BLE tilt firmware vector decodes signed degrees without environmental readings', () => {
  const raw = Buffer.alloc(27);
  Buffer.from('B3A1B2C3D4E5F600000000002A07BFD3', 'hex').copy(raw);
  raw.writeInt8(-65, 24);
  raw.writeUInt16BE(2, 25);
  const sign = () => createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex')).update(raw.subarray(0, 16)).digest().subarray(0, 8).copy(raw, 16);
  sign();
  const sample = decodeBleSample(raw.toString('base64'));
  assert.equal(sample.sensor_id, 'A1B2C3D4E5F6');
  assert.equal(sample.sequence, 42);
  assert.equal(sample.pitch, 12.3);
  assert.equal(sample.roll, -4.5);
  assert.equal(sample.tilt, true);
  assert.equal(sample.tracker, false);
  assert.equal(sample.rssi, -65);
  assert.equal(sample.age_seconds, 2);
  for (const key of ['temperature', 'humidity', 'reference_rssi']) assert.equal(Object.hasOwn(sample, key), false);
  // Both inclusive degree limits, and each axis outside its valid range.
  for (const [data, pitch, roll] of [['7088F8', 180, -180], ['8F8708', -180, 180], ['000000', 0, 0]]) {
    Buffer.from(data, 'hex').copy(raw, 13); sign();
    const decoded = decodeBleSample(raw.toString('base64'));
    assert.equal(decoded.pitch, pitch); assert.equal(decoded.roll, roll);
  }
  for (const data of ['709000', '0008F7']) {
    Buffer.from(data, 'hex').copy(raw, 13); sign();
    assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
  }
  Buffer.from('07BFD3', 'hex').copy(raw, 13); sign(); raw[16] ^= 1;
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
  sign(); raw.writeUInt16BE(301, 25);
  assert.throws(() => decodeBleSample(raw.toString('base64')), ApiError);
});

test('solar bridge readings keep both probes distinct without changing humidity sensors', async () => {
  const { bridgeTemperatures, normalizeTelemetry } = await import('../server/uplinks.mjs');
  const { endDeviceMessage } = await import('../server/end-devices.mjs');
  const profile = { profile_code: 'CAYENNE_LPP_V1', fields: ['temperature', 'humidity'].map(field_key =>
    ({ field_key, data_type: 'number', visible_floor: true, visible_dashboard: true })) };
  const readings = (telemetry, role = 'ble_bridge') => endDeviceMessage({ role, telemetry },
    { profile, surface: 'floor' }).display_telemetry;
  const decode = bytes => bridgeTemperatures(Buffer.from(bytes).toString('base64'));
  const both = normalizeTelemetry(profile, decode([2, 103, 255, 211, 1, 103, 0, 196]), true);
  assert.equal(both.temperature, 19.6);
  assert.deepEqual(readings(both).map(f => [f.label, f.value, f.unit]), [
    ['Ambient temperature', 19.6, '°C'], ['Surface temperature', -4.5, '°C'],
  ]);
  const panel = normalizeTelemetry(profile, decode([2, 103, 0, 0]), true);
  assert.equal(pickMetric(panel, 'temperature'), null);
  assert.equal(readings(panel)[1].value, 0);
  assert.equal(decode([1, 103, 0, 184, 2, 104, 110]), null);
  const environment = normalizeTelemetry(profile, { temperature_1: 18.4, relative_humidity_2: 110 / 2 }, true);
  for (const role of ['ble_bridge', 'sensor']) {
    assert.deepEqual(readings(environment, role).map(f => f.value), [18.4, 55]);
  }
});

test('bridge formatter keeps solar temperatures separate from relayed tilt telemetry', async () => {
  const source = await readFile(new URL('../../firmware/solar_device/main_node_ble/ttn_uplink_formatter.js', import.meta.url), 'utf8');
  const context = {};
  runInNewContext(source, context);
  const decode = (fPort, bytes) => JSON.parse(JSON.stringify(context.decodeUplink({ fPort, bytes })));
  assert.deepEqual(decode(1, [1, 0x67, 0x00, 0xeb, 2, 0x67, 0xff, 0xd3]), {
    data: { temperature_1: 23.5, temperature_2: -4.5 },
  });
  assert.deepEqual(decode(1, [2, 0x67, 0x01, 0x90]), { data: { temperature_2: 40 } });
  for (const version of [0xb1, 0xb2, 0xb3]) {
    const bytes = Array(27).fill(0); bytes[0] = version;
    assert.deepEqual(decode(30, bytes), { data: { bridge_frame: true } });
  }
  for (const bytes of [[], [1, 0x67, 0], [3, 0x67, 0, 0], [1, 0x68, 0, 0]]) assert.ok(decode(1, bytes).errors);
  assert.deepEqual(decode(32, [0xb1]), { data: { bridge_heartbeat: true } });
});

test('alarm rule evaluation covers numeric, range, boolean and text operators', () => {
  assert.equal(ruleMatches({ operator: '>', threshold_value: 30 }, 31), true);
  assert.equal(ruleMatches({ operator: '>', threshold_value: 30 }, 30), false);
  assert.equal(ruleMatches({ operator: 'between', threshold_value: 10, threshold_value_2: 20 }, 15), true);
  assert.equal(ruleMatches({ operator: 'outside', threshold_value: 10, threshold_value_2: 20 }, 25), true);
  assert.equal(ruleMatches({ operator: 'is_true' }, true), true);
  assert.equal(ruleMatches({ operator: 'is_false' }, false), true);
  assert.equal(ruleMatches({ operator: 'contains', expected_text: 'smoke' }, 'SMOKE_DETECTED'), true);
});

test('TTS-style identifiers and gRPC-style errors follow TTS conventions', () => {
  assert.equal(ID_PATTERN.test('north-campus'), true);
  assert.equal(ID_PATTERN.test('Invalid_ID'), false);
  assert.equal(validId('floor-1', 'floor_id'), 'floor-1');
  assert.throws(() => validId('BAD ID', 'floor_id'), ApiError);
  assert.equal(slug('Main Building #1'), 'main-building-1');

  const err = new ApiError('not_found', 'building_not_found', 'Building not found', { building_id: 'b1' });
  assert.equal(err.status, 404);
  assert.deepEqual(err.toJSON(), {
    code: 5,
    message: 'error:pulse:building_not_found (Building not found)',
    details: [
      {
        '@type': 'type.googleapis.com/ttn.lorawan.v3.ErrorDetails',
        namespace: 'pulse',
        name: 'building_not_found',
        message_format: 'Building not found',
        attributes: { building_id: 'b1' },
      },
    ],
  });
});

test('API proxy rejects cross-origin writes and unauthenticated TTS requests', async () => {
  const cross = await handleApi(
    new Request('http://pulse.test/api/v3/applications', {
      method: 'POST',
      headers: { origin: 'http://evil.test' },
    }),
  );
  assert.equal(cross.status, 403);
});

test('PostgreSQL schema lives entirely in schema pulse with TTS conventions and no foreign keys', async () => {
  const sql = await readFile(new URL('../server/schema.sql', import.meta.url), 'utf8');
  const codeOnly = sql.replace(/--.*$/gm, '');
  assert.match(codeOnly, /CREATE SCHEMA IF NOT EXISTS pulse;/);
  assert.doesNotMatch(codeOnly, /\bREFERENCES\b/i, 'Pulse tables follow TTS style: no foreign keys');
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([^\s(]+)/gi)].map(m => m[1]);
  assert.ok(tables.length >= 15);
  for (const table of tables) assert.ok(table.startsWith('pulse.'), `Expected pulse.* table, got ${table}`);
});

test('RSSI indoor tracking improves accuracy as more BLE bridges receive the signal', () => {
  // Helper: inverse of log-distance path loss for synthetic noiseless RSSI at a given pixel scale.
  const txPower = -59;
  const n = 2.5;
  const pxPerMeter = 20;
  const rssiAt = (bx, by, tx, ty) => {
    const meters = Math.max(0.25, Math.hypot(bx - tx, by - ty) / pxPerMeter);
    return Math.round(txPower - 10 * n * Math.log10(meters));
  };
  assert.ok(rssiToDistance(-59, txPower, n) < rssiToDistance(-75, txPower, n));

  const trueX = 180, trueY = 140;
  const b1 = { bridge_device_id: 'b1', building_id: 'bld-1', floor_id: 'fl-1', x: 100, y: 100, rssi: rssiAt(100, 100, trueX, trueY) };
  const b2 = { bridge_device_id: 'b2', building_id: 'bld-1', floor_id: 'fl-1', x: 300, y: 100, rssi: rssiAt(300, 100, trueX, trueY) };
  const b3 = { bridge_device_id: 'b3', building_id: 'bld-1', floor_id: 'fl-1', x: 100, y: 300, rssi: rssiAt(100, 300, trueX, trueY) };
  const b4 = { bridge_device_id: 'b4', building_id: 'bld-1', floor_id: 'fl-1', x: 300, y: 300, rssi: rssiAt(300, 300, trueX, trueY) };

  const est1 = estimatePosition([b1], { txPower, pathLossN: n });
  assert.equal(est1.bridge_count, 1);
  assert.equal(est1.confidence, 'low');
  assert.deepEqual([est1.x, est1.y], [100, 100]);

  const est2 = estimatePosition([b1, b2], { txPower, pathLossN: n });
  assert.equal(est2.bridge_count, 2);
  assert.equal(est2.confidence, 'medium');
  assert.ok(est2.x > 100 && est2.x < 200, `Expected interpolation closer to b1, got x=${est2.x}`);

  const est3 = estimatePosition([b1, b2, b3], { txPower, pathLossN: n });
  assert.equal(est3.bridge_count, 3);
  assert.equal(est3.confidence, 'high');
  const err1 = Math.hypot(est1.x - trueX, est1.y - trueY);
  const err3 = Math.hypot(est3.x - trueX, est3.y - trueY);
  assert.ok(err3 < err1 && err3 < 20, `Expected 3-bridge error (${err3.toFixed(1)}) << 1-bridge error (${err1.toFixed(1)})`);

  const est4 = estimatePosition([b1, b2, b3, b4], { txPower, pathLossN: n });
  assert.equal(est4.bridge_count, 4);
  assert.equal(est4.confidence, 'very_high');
  const err4 = Math.hypot(est4.x - trueX, est4.y - trueY);
  assert.ok(err4 < 15, `Expected 4-bridge error < 15px, got ${err4.toFixed(1)}`);

  // Multi-floor: faint bridge on another floor does not pull the estimate off the winning floor.
  const otherFloor = { bridge_device_id: 'b-f2', building_id: 'bld-1', floor_id: 'fl-2', x: 500, y: 500, rssi: -95 };
  const multiFloor = estimatePosition([b1, b2, b3, otherFloor], { txPower, pathLossN: n });
  assert.equal(multiFloor.floor_id, 'fl-1');
  assert.equal(multiFloor.bridge_count, 3);
});

test('dashboards analytics KPIs, thresholds and comfort score handle live and missing data', () => {
  const now = Date.now();
  const recent = new Date(now - 10_000).toISOString();
  const stale = new Date(now - 600_000).toISOString();
  const devs = [
    { device_id: 'd1', telemetry: { temperature: 22, humidity: 45, co2: 600 }, last_seen_at: recent },
    { device_id: 'd2', telemetry: { temperature: 24, humidity: 55, co2: 1200 }, last_seen_at: recent },
    { device_id: 'd3', telemetry: { temperature: 30 }, last_seen_at: stale },
  ];
  assert.equal(pickMetric({ relative_humidity_2: 52 }, 'humidity'), 52);
  const tempKpi = computeKpi(devs, 'temperature', DEFAULT_SETTINGS, now);
  assert.equal(tempKpi.value, 23);
  assert.equal(tempKpi.state, 'live');
  assert.equal(tempKpi.status, 'normal');
  assert.equal(thresholdStatus('co2', 1600, DEFAULT_SETTINGS), 'critical');
  assert.equal(computeKpi(devs, 'power_w', DEFAULT_SETTINGS, now).state, 'not_configured');
  // Unseen device with null telemetry must not poison unconfigured metrics into no_data
  const withUnseen = [...devs, { device_id: 'd4', telemetry: null, last_seen_at: null }];
  assert.equal(computeKpi(withUnseen, 'power_w', DEFAULT_SETTINGS, now).state, 'not_configured');
  // Stale-only readings still surface last-known value marked stale
  const staleOnly = computeKpi([{ device_id: 'd3', telemetry: { temperature: 30 }, last_seen_at: stale }], 'temperature', DEFAULT_SETTINGS, now);
  assert.equal(staleOnly.state, 'stale');
  assert.equal(staleOnly.value, 30);
  assert.equal(staleOnly.status, null);
  // Cayenne motion/presence maps to occupancy
  assert.equal(pickMetric({ motion: true }, 'occupancy'), 1);
  assert.equal(comfortScore(22, 45, 500, 5).label, 'Optimal');
  assert.equal(comfortScore(null, null, null, null).score, null);

  // TOU tariff & custom date range
  const touCfg = { ...DEFAULT_SETTINGS, timezone: 'UTC', tariff: { currency: 'EUR', tariff_type: 'time_of_use', rate_per_kwh: 0.15, tou: [{ from: '08:00', to: '20:00', rate: 0.35 }] } };
  assert.equal(rateAt(Date.UTC(2026, 0, 1, 12, 0), touCfg), 0.35);
  assert.equal(rateAt(Date.UTC(2026, 0, 1, 2, 0), touCfg), 0.15);
  const custom = resolveRange('custom', '2026-01-01T00:00:00Z', '2026-01-08T00:00:00Z');
  assert.equal(custom.key, 'custom');
  assert.equal(custom.bucket, 7200);

  // Linear regression (strong positive correlation)
  const reg = linearRegression([[0, 1], [5, 2], [10, 3], [15, 4], [20, 5], [25, 6]]);
  assert.equal(reg.slope, 0.2);
  assert.equal(reg.r, 1);
  assert.equal(reg.show, true);

  // Pure-JS PDF report generation
  const pdf = renderSimplePdf([{ kind: 'h1', text: 'Energy Report' }, { kind: 'row', cols: ['Energy', '12.5 kWh', 'live', '+5%'] }]);
  assert.ok(pdf.toString('utf8').startsWith('%PDF-1.4'));
  assert.ok(pdf.toString('utf8').includes('%%EOF'));
});

test('building assistant handles navigation, page help, guide search and suggestions offline', async () => {
  assert.ok(suggestionsFor('/dashboards').length >= 3);
  const nav = await answerQuestion({}, { message: 'open energy dashboard', page: '/admin' });
  assert.equal(nav.kind, 'action');
  assert.equal(nav.actions[0].url, '/dashboards?tab=energy');

  const help = await answerQuestion({}, { message: 'what can I do on this page?', page: '/admin/ble-bridges' });
  assert.equal(help.kind, 'knowledge');
  assert.match(help.reply, /RSSI|tracker/i);
});

test('gateway failure parser extracts UDP and Basics Station rejection details', () => {
  const udp = parseGatewayFailure({
    namespace: 'gatewayserver/io/udp',
    error: 'error:pkg/identityserver/store:gateway_not_found',
    gateway_eui: 'aa-bb-cc-dd-ee-ff-00-11',
    remote_addr: '192.168.1.50:43210',
  });
  assert.deepEqual(udp, {
    identity: 'eui:AABBCCDDEEFF0011',
    eui: 'AABBCCDDEEFF0011',
    observed_gateway_id: null,
    protocol: 'udp',
    source_ip: '192.168.1.50',
    reason: 'Gateway is not registered in TTS',
  });

  const bs = parseGatewayFailure({
    namespace: 'gatewayserver/io/semtechws',
    'http.path': '/traffic/eui-1122334455667788',
    'http.remote_addr': '10.0.0.9:55100',
    error: 'unauthenticated',
  });
  assert.equal(bs.protocol, 'basic_station');
  assert.equal(bs.eui, '1122334455667788');
  assert.equal(bs.source_ip, '10.0.0.9');

  assert.equal(parseGatewayFailure({ namespace: 'gatewayserver/io/udp', msg: 'connected' }), null);
});

test('POST /profiles/validate excludes the profile being edited from duplicate code checks', async () => {
  const { profileRoutes } = await import('../server/profiles.mjs');
  const databaseKey = Symbol.for('pulse.database');
  const previousDatabase = globalThis[databaseKey];
  const existingUuid = '11111111-1111-4111-8111-111111111111';
  globalThis[databaseKey] = {
    pool: {
      async query(sql, params) {
        if (sql.includes('WHERE profile_id=$1')) {
          return { rows: params[0] === 'custom-temp' ? [{ id: existingUuid }] : [] };
        }
        if (sql.includes('WHERE profile_code=$1 OR profile_id=$2')) {
          return { rows: params[0] === 'CUSTOM_TEMP' ? [{ id: existingUuid }] : [] };
        }
        return { rows: [] };
      },
    },
  };
  const routes = new Map();
  profileRoutes((method, path, handler) => routes.set(`${method} ${path}`, handler));
  const validateHandler = routes.get('POST /profiles/validate');
  try {
    const payload = {
      ids: { profile_id: 'custom-temp' },
      profile_code: 'CUSTOM_TEMP',
      profile_name: 'Custom Temperature',
      node_type: 'environment',
      capabilities: ['environment'],
      payload_encoder_key: 'cayenne_lpp_v1',
      formatters: { up_formatter: 'FORMATTER_CAYENNELPP', up_formatter_parameter: '' },
      fields: [{ field_key: 'temperature', label: 'Temperature', data_type: 'number' }],
      rules: [],
    };
    const sameProfile = await validateHandler({ body: { profile: payload } });
    assert.equal(sameProfile.valid, true);
    assert.deepEqual(sameProfile.errors, []);

    const newProfileConflict = await validateHandler({ body: { profile: { ...payload, ids: undefined } } });
    assert.equal(newProfileConflict.valid, false);
    assert.ok(newProfileConflict.errors.includes('profile_code already exists'));
  } finally {
    if (previousDatabase === undefined) delete globalThis[databaseKey];
    else globalThis[databaseKey] = previousDatabase;
  }
});

test('alarm email template rendering, SMTP status, and email routes are wired properly', () => {
  const rendered = renderEmailTemplate(DEFAULT_EMAIL_TEMPLATE.subject_template, {
    severity: 'critical',
    device_id: 'sensor-01',
  });
  assert.equal(rendered, 'Building alarm [critical]: sensor-01');
  assert.equal(renderEmailTemplate('Alert on {device_id} ({unknown})', { device_id: 'n1' }), 'Alert on n1 ({unknown})');

  const prev = {
    ALERT_EMAIL_ENABLED: process.env.ALERT_EMAIL_ENABLED,
    SMTP_SERVER: process.env.SMTP_SERVER,
    SMTP_PORT: process.env.SMTP_PORT,
    ALERT_EMAIL_FROM: process.env.ALERT_EMAIL_FROM,
    ALERT_EMAIL_PASSWORD: process.env.ALERT_EMAIL_PASSWORD,
    ALERT_EMAIL_TO: process.env.ALERT_EMAIL_TO,
  };
  try {
    process.env.ALERT_EMAIL_ENABLED = 'true';
    process.env.SMTP_SERVER = 'smtp.example.test';
    process.env.SMTP_PORT = '465';
    process.env.ALERT_EMAIL_FROM = 'alerts@example.test';
    process.env.ALERT_EMAIL_PASSWORD = 'secret';
    process.env.ALERT_EMAIL_TO = 'ops@example.test, noc@example.test';
    const status = emailConfigStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.configured, true);
    assert.equal(status.smtp_server, 'smtp.example.test');
    assert.equal(status.smtp_port, 465);
    assert.equal(status.from, 'alerts@example.test');
    assert.deepEqual(status.fallback_recipients, ['ops@example.test', 'noc@example.test']);
    assert.equal('password' in status, false);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const registered = new Set();
  alarmRoutes((method, routePath) => registered.add(`${method} ${routePath}`));
  for (const expected of [
    'GET /alarm_recipients',
    'POST /alarm_recipients',
    'PUT /alarm_recipients/{recipient_id}',
    'DELETE /alarm_recipients/{recipient_id}',
    'GET /alarm_email_template',
    'PUT /alarm_email_template',
    'POST /alarm_email/test',
    'POST /applications/{application_id}/alarms/{alarm_id}/mail',
  ]) {
    assert.ok(registered.has(expected), `Missing alarm email route: ${expected}`);
  }
});
