import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import nextEnv from '@next/env';
import { closeDatabase, insert, one, query, ready, transaction } from './db.mjs';
import { renderFloorPlanPng } from './mock-floorplans.mjs';
import { validateProfile } from './profiles.mjs';
import { estimatePosition, pointInPolygon } from './tracking.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Rich, deterministic mock data seeder & cleaner for Pulse Premises (+ TTS IS).
//
// Isolation guarantee:
//   - All mock sites use application_id prefixed with "mock-".
//   - All mock gateways use gateway_id prefixed with "mock-gw-".
//   - All mock profiles use profile_id prefixed with "mock-" (is_system = false).
//   - All mock gateway candidates use identity "eui:AA55FF..." or "id:mock-cand-...".
//   - All mock audit events carry application_id LIKE 'mock-%' or actor='mock-seeder'.
//   - Dashboard settings changes are snapshotted under key "__mock_seed_backup__"
//     and cleanly restored on clear.
//   - Real sites, devices, gateways, sessions, profiles, and settings are NEVER modified.
// ─────────────────────────────────────────────────────────────────────────────

export const MOCK_APP_IDS = ['mock-hq-campus', 'mock-logistics-hub', 'mock-retail-plaza'];
const SETTINGS_BACKUP_KEY = '__mock_seed_backup__';
const MOCK_ACTOR = 'mock-seeder';
const JOIN_EUI = '0000000000000000';

/** Deterministic PRNG (Mulberry32) so seeded telemetry curves are realistic & reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ago = seconds => new Date(Date.now() - seconds * 1000);
const rect = (x, y, w, h) => ({
  type: 'Polygon',
  coordinates: [[[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]]],
});
const poly = pts => ({ type: 'Polygon', coordinates: [[...pts, pts[0]]] });

/** Checks if The Things Stack Identity Server tables exist in public schema. */
async function hasTtsTables() {
  const row = await one("SELECT to_regclass('public.applications') AS apps, to_regclass('public.end_devices') AS devs, to_regclass('public.gateways') AS gws");
  return Boolean(row?.apps && row?.devs && row?.gws);
}

/**
 * Multi-resolution sample offsets (seconds before `now`, oldest -> newest) spanning 60 days:
 *   - 60d..14d: every 6h  (184 pts) -> covers 30d + previous 30d comparison
 *   - 14d..2d:  every 2h  (144 pts) -> covers 7d  + previous 7d  comparison
 *   - 48h..2h:  every 15m (184 pts) -> covers 24h + previous 24h comparison + hourly profile
 *   - 2h..0:    every 5m  (24 pts)  -> covers 1h  + previous 1h  comparison
 */
function buildTimelineOffsets(stopAgeSeconds = 30) {
  const offsets = [];
  const DAY = 86400;
  for (let s = 60 * DAY; s > 14 * DAY; s -= 6 * 3600) offsets.push(s);
  for (let s = 14 * DAY; s > 2 * DAY; s -= 2 * 3600) offsets.push(s);
  for (let s = 2 * DAY; s > 2 * 3600; s -= 900) offsets.push(s);
  for (let s = 2 * 3600; s >= stopAgeSeconds; s -= 300) offsets.push(s);
  return offsets.filter(s => s >= stopAgeSeconds);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Sensor Profiles (7 custom mock profiles covering all statuses & operators)
// ─────────────────────────────────────────────────────────────────────────────

const MOCK_PROFILES = [
  {
    profile_code: 'MOCK_IAQ_PRO_V2',
    profile_name: 'Mock IAQ & Comfort Pro',
    profile_version: 2,
    node_type: 'environment',
    description: 'Multi-parameter indoor air quality sensor measuring temperature, humidity, CO₂, PM2.5, illuminance, and barometric pressure.',
    capabilities: ['environment', 'air_quality'],
    configuration_schema: { protocol: 'custom_binary', sampling_mode: 'adaptive', co2_abc: true },
    payload_encoder_key: 'mock_iaq_pro',
    payload_version: 2,
    f_port: 2,
    uplink_interval_seconds: 300,
    formatters: {
      up_formatter: 'FORMATTER_JAVASCRIPT',
      up_formatter_parameter: `function decodeUplink(input) {
  var b = input.bytes;
  if (!b || b.length < 12) return { errors: ["short payload"] };
  return {
    data: {
      temperature: ((b[0] << 8) | b[1]) / 100 - 40,
      humidity: ((b[2] << 8) | b[3]) / 100,
      co2: (b[4] << 8) | b[5],
      pm25: ((b[6] << 8) | b[7]) / 10,
      lux: (b[8] << 8) | b[9],
      pressure: 900 + b[10],
      battery: b[11]
    }
  };
}`,
    },
    icon_type: 'thermometer',
    icon_color: '#0f62fe',
    status: 'active',
    enabled: true,
    fields: [
      { field_key: 'temperature', label: 'Temperature', unit: '°C', data_type: 'number', precision_digits: 1, min_value: -40, max_value: 85, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'humidity', label: 'Humidity', unit: '%', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'co2', label: 'CO₂', unit: 'ppm', data_type: 'integer', precision_digits: 0, min_value: 300, max_value: 5000, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'pm25', label: 'PM2.5', unit: 'µg/m³', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 500, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'lux', label: 'Illuminance', unit: 'lux', data_type: 'integer', precision_digits: 0, min_value: 0, max_value: 65000, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'pressure', label: 'Barometric Pressure', unit: 'hPa', data_type: 'number', precision_digits: 1, min_value: 850, max_value: 1100, required: false, nullable: true, visible_floor: false, visible_dashboard: false },
      { field_key: 'battery', label: 'Battery', unit: '%', data_type: 'number', precision_digits: 0, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'voc_index', label: 'VOC Index', unit: 'idx', data_type: 'integer', precision_digits: 0, min_value: 1, max_value: 500, required: false, nullable: true, visible_floor: false, visible_dashboard: true, auto_learned: true },
    ],
    rules: [
      { rule_code: 'IAQ_HIGH_TEMP', field_key: 'temperature', operator: '>', threshold_value: 27, severity: 'warning', alarm_type: 'environment', message_template: 'Temperature {value} °C exceeds {threshold} °C', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_CRIT_TEMP', field_key: 'temperature', operator: '>', threshold_value: 31, severity: 'critical', alarm_type: 'environment', message_template: 'Critical overheating: {value} °C exceeds {threshold} °C', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_LOW_TEMP', field_key: 'temperature', operator: '<', threshold_value: 17, severity: 'warning', alarm_type: 'environment', message_template: 'Low room temperature: {value} °C below {threshold} °C', debounce_seconds: 120, cooldown_seconds: 600, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_HIGH_CO2', field_key: 'co2', operator: '>', threshold_value: 1000, severity: 'warning', alarm_type: 'air_quality', message_template: 'CO₂ elevated: {value} ppm exceeds {threshold} ppm', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_CRIT_CO2', field_key: 'co2', operator: '>', threshold_value: 1500, severity: 'critical', alarm_type: 'air_quality', message_template: 'Critical CO₂ concentration: {value} ppm exceeds {threshold} ppm', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_HIGH_PM25', field_key: 'pm25', operator: '>', threshold_value: 35, severity: 'warning', alarm_type: 'air_quality', message_template: 'Particulate matter PM2.5 at {value} µg/m³ exceeds {threshold} µg/m³', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'IAQ_HUMIDITY_BAND', field_key: 'humidity', operator: 'outside', threshold_value: 25, threshold_value_2: 68, severity: 'warning', alarm_type: 'environment', message_template: 'Humidity {value}% outside {threshold}%–{threshold2}% comfort range', debounce_seconds: 120, cooldown_seconds: 600, auto_resolve: true, enabled: true },
    ],
  },
  {
    profile_code: 'MOCK_ENERGY_3PH_V1',
    profile_name: 'Mock 3-Phase Energy & Solar Meter',
    profile_version: 1,
    node_type: 'energy',
    description: 'Three-phase power analyzer and bi-directional solar/grid kWh meter with HVAC load telemetry.',
    capabilities: ['energy', 'solar'],
    configuration_schema: { protocol: 'modbus_lora_bridge', ct_ratio: 200 },
    payload_encoder_key: 'mock_energy_3ph',
    payload_version: 1,
    f_port: 3,
    uplink_interval_seconds: 300,
    formatters: {
      up_formatter: 'FORMATTER_JAVASCRIPT',
      up_formatter_parameter: `function decodeUplink(input) {
  var b = input.bytes;
  if (!b || b.length < 10) return { errors: ["invalid energy frame"] };
  return {
    data: {
      power_w: (b[0] << 8) | b[1],
      energy_kwh: (((b[2] << 16) | (b[3] << 8) | b[4]) / 10),
      voltage: 200 + b[5] / 2,
      current: ((b[6] << 8) | b[7]) / 10,
      power_factor: b[8] / 100,
      hvac_on: (b[9] & 1) === 1
    }
  };
}`,
    },
    icon_type: 'energy',
    icon_color: '#f59e0b',
    status: 'active',
    enabled: true,
    fields: [
      { field_key: 'power_w', label: 'Active Power', unit: 'W', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 250000, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'energy_kwh', label: 'Cumulative Energy', unit: 'kWh', data_type: 'number', precision_digits: 2, min_value: 0, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'solar_kwh', label: 'Solar Generation', unit: 'kWh', data_type: 'number', precision_digits: 2, min_value: 0, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'voltage', label: 'Line Voltage', unit: 'V', data_type: 'number', precision_digits: 1, min_value: 150, max_value: 300, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'current', label: 'Phase Current', unit: 'A', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 800, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'power_factor', label: 'Power Factor', unit: null, data_type: 'number', precision_digits: 2, min_value: 0, max_value: 1, required: false, nullable: true, visible_floor: false, visible_dashboard: false },
      { field_key: 'hvac_on', label: 'HVAC Active', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: false, visible_dashboard: true },
    ],
    rules: [
      { rule_code: 'ENERGY_HIGH_POWER', field_key: 'power_w', operator: '>', threshold_value: 18000, severity: 'warning', alarm_type: 'energy', message_template: 'High power demand: {value} W exceeds {threshold} W', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'ENERGY_CRIT_OVERLOAD', field_key: 'power_w', operator: '>', threshold_value: 25000, severity: 'critical', alarm_type: 'energy', message_template: 'Critical circuit overload: {value} W exceeds {threshold} W', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'ENERGY_VOLTAGE_OOB', field_key: 'voltage', operator: 'outside', threshold_value: 215, threshold_value_2: 248, severity: 'critical', alarm_type: 'energy', message_template: 'Line voltage {value} V outside {threshold}–{threshold2} V tolerance', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
    ],
  },
  {
    profile_code: 'MOCK_OCCUPANCY_V1',
    profile_name: 'Mock People Counter & Lighting',
    profile_version: 1,
    node_type: 'occupancy',
    description: 'Overhead thermal/ToF people counter combined with ambient lux and lighting circuit status.',
    capabilities: ['occupancy', 'environment'],
    configuration_schema: { protocol: 'cayenne_lpp', counting_mode: 'bidirectional' },
    payload_encoder_key: 'cayenne_lpp_occ',
    payload_version: 1,
    f_port: 1,
    uplink_interval_seconds: 300,
    formatters: { up_formatter: 'FORMATTER_CAYENNELPP', up_formatter_parameter: '' },
    icon_type: 'occupancy',
    icon_color: '#8b5cf6',
    status: 'active',
    enabled: true,
    fields: [
      { field_key: 'occupancy', label: 'Occupants', unit: 'people', data_type: 'integer', precision_digits: 0, min_value: 0, max_value: 500, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'motion', label: 'Motion', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'lux', label: 'Illuminance', unit: 'lux', data_type: 'integer', precision_digits: 0, min_value: 0, max_value: 65000, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'light_on', label: 'Lighting On', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'temperature', label: 'Ambient Temp', unit: '°C', data_type: 'number', precision_digits: 1, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'battery', label: 'Battery', unit: '%', data_type: 'number', precision_digits: 0, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
    ],
    rules: [
      { rule_code: 'OCC_HIGH_DENSITY', field_key: 'occupancy', operator: '>=', threshold_value: 45, severity: 'warning', alarm_type: 'occupancy', message_template: 'Zone crowding: {value} people (limit {threshold})', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'OCC_AFTER_HOURS', field_key: 'motion', operator: 'is_true', severity: 'info', alarm_type: 'occupancy', message_template: 'Motion detected in monitored zone', debounce_seconds: 0, cooldown_seconds: 600, auto_resolve: true, enabled: false },
    ],
  },
  {
    profile_code: 'MOCK_SAFETY_GUARD_V1',
    profile_name: 'Mock Building Safety & Water Guard',
    profile_version: 1,
    node_type: 'safety',
    description: 'Life-safety and facility protection node for smoke, water leak, gas detection, door contacts, HVAC faults, and water flow.',
    capabilities: ['safety', 'water'],
    configuration_schema: { protocol: 'safety_tlv', tamper_check: true },
    payload_encoder_key: 'mock_safety_guard',
    payload_version: 1,
    f_port: 4,
    uplink_interval_seconds: 300,
    formatters: {
      up_formatter: 'FORMATTER_JAVASCRIPT',
      up_formatter_parameter: `function decodeUplink(input) {
  var b = input.bytes;
  if (!b || b.length < 4) return { errors: ["short safety frame"] };
  var flags = b[0];
  return {
    data: {
      smoke: (flags & 0x01) !== 0,
      leak: (flags & 0x02) !== 0,
      gas: (flags & 0x04) !== 0,
      door_open: (flags & 0x08) !== 0,
      hvac_fault: (flags & 0x10) !== 0,
      water_lpm: ((b[1] << 8) | b[2]) / 10,
      battery: b[3]
    }
  };
}`,
    },
    icon_type: 'shield',
    icon_color: '#da1e28',
    status: 'active',
    enabled: true,
    fields: [
      { field_key: 'smoke', label: 'Smoke / Fire', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'leak', label: 'Water Leak', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'gas', label: 'Gas Alarm', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'door_open', label: 'Door Open', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'hvac_fault', label: 'HVAC Fault', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'water_lpm', label: 'Water Flow', unit: 'L/min', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 500, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'battery', label: 'Battery', unit: '%', data_type: 'number', precision_digits: 0, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
    ],
    rules: [
      { rule_code: 'SAFETY_SMOKE', field_key: 'smoke', operator: '==', expected_boolean: true, severity: 'critical', alarm_type: 'safety', message_template: 'Smoke or fire detected!', debounce_seconds: 0, cooldown_seconds: 60, auto_resolve: false, enabled: true },
      { rule_code: 'SAFETY_WATER_LEAK', field_key: 'leak', operator: '==', expected_boolean: true, severity: 'critical', alarm_type: 'safety', message_template: 'Water leak detected in monitored area', debounce_seconds: 0, cooldown_seconds: 120, auto_resolve: true, enabled: true },
      { rule_code: 'SAFETY_GAS_ALARM', field_key: 'gas', operator: '==', expected_boolean: true, severity: 'critical', alarm_type: 'safety', message_template: 'Hazardous gas concentration detected', debounce_seconds: 0, cooldown_seconds: 60, auto_resolve: false, enabled: true },
      { rule_code: 'SAFETY_DOOR_OPEN', field_key: 'door_open', operator: 'is_true', severity: 'warning', alarm_type: 'safety', message_template: 'Secured door or bay left open', debounce_seconds: 120, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'SAFETY_HVAC_FAULT', field_key: 'hvac_fault', operator: 'is_true', severity: 'critical', alarm_type: 'safety', message_template: 'HVAC equipment fault reported', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'SAFETY_HIGH_WATER_FLOW', field_key: 'water_lpm', operator: '>', threshold_value: 42, severity: 'warning', alarm_type: 'water', message_template: 'Unusual water flow: {value} L/min exceeds {threshold} L/min', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
    ],
  },
  {
    profile_code: 'MOCK_COLD_CHAIN_V1',
    profile_name: 'Mock Cold-Chain Probe',
    profile_version: 1,
    node_type: 'environment',
    description: 'Industrial cold-storage probe for freezers and chillers with door contact and compressor state string.',
    capabilities: ['environment', 'safety'],
    configuration_schema: { protocol: 'cold_probe_v1', probe_type: 'pt100' },
    payload_encoder_key: 'mock_cold_chain',
    payload_version: 1,
    f_port: 5,
    uplink_interval_seconds: 300,
    formatters: {
      up_formatter: 'FORMATTER_JAVASCRIPT',
      up_formatter_parameter: `function decodeUplink(input) {
  var b = input.bytes;
  if (!b || b.length < 5) return { errors: ["short cold-chain frame"] };
  var raw = (b[0] << 8) | b[1];
  if (raw & 0x8000) raw -= 65536;
  var states = ["cooling", "idle", "defrost", "fault"];
  return {
    data: {
      temperature: raw / 10,
      humidity: b[2],
      door_open: (b[3] & 1) !== 0,
      compressor_state: states[b[3] >> 1] || "idle",
      battery: b[4]
    }
  };
}`,
    },
    icon_type: 'thermometer',
    icon_color: '#06b6d4',
    status: 'active',
    enabled: true,
    fields: [
      { field_key: 'temperature', label: 'Chamber Temp', unit: '°C', data_type: 'number', precision_digits: 1, min_value: -50, max_value: 40, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'humidity', label: 'Humidity', unit: '%', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'door_open', label: 'Door Contact', unit: null, data_type: 'boolean', required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'compressor_state', label: 'Compressor Mode', unit: null, data_type: 'string', required: false, nullable: true, visible_floor: false, visible_dashboard: true },
      { field_key: 'battery', label: 'Battery', unit: '%', data_type: 'number', precision_digits: 0, min_value: 0, max_value: 100, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
    ],
    rules: [
      { rule_code: 'COLD_TEMP_BREACH', field_key: 'temperature', operator: '>', threshold_value: -14, severity: 'critical', alarm_type: 'environment', message_template: 'Cold-chain breach: chamber at {value} °C exceeds {threshold} °C', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'COLD_DOOR_OPEN', field_key: 'door_open', operator: '==', expected_boolean: true, severity: 'warning', alarm_type: 'safety', message_template: 'Cold-room door left open', debounce_seconds: 60, cooldown_seconds: 300, auto_resolve: true, enabled: true },
      { rule_code: 'COLD_DEFROST_INFO', field_key: 'compressor_state', operator: 'contains', expected_text: 'defrost', severity: 'info', alarm_type: 'environment', message_template: 'Defrost cycle active ({value})', debounce_seconds: 0, cooldown_seconds: 1800, auto_resolve: true, enabled: true },
    ],
  },
  {
    profile_code: 'MOCK_WATER_METER_V1',
    profile_name: 'Mock Ultrasonic Water Meter (Draft)',
    profile_version: 1,
    node_type: 'water',
    description: 'Draft profile for clamp-on ultrasonic flow meters awaiting field calibration.',
    capabilities: ['water'],
    configuration_schema: { protocol: 'ultrasonic_v1', pipe_mm: 50 },
    payload_encoder_key: 'mock_water_ultra',
    payload_version: 1,
    f_port: 6,
    uplink_interval_seconds: 600,
    formatters: {
      up_formatter: 'FORMATTER_JAVASCRIPT',
      up_formatter_parameter: `function decodeUplink(input) {
  var b = input.bytes;
  if (!b || b.length < 4) return { errors: ["short frame"] };
  return { data: { water_lpm: ((b[0] << 8) | b[1]) / 10, total_m3: ((b[2] << 8) | b[3]) / 10 } };
}`,
    },
    icon_type: 'water',
    icon_color: '#0284c7',
    status: 'draft',
    enabled: true,
    fields: [
      { field_key: 'water_lpm', label: 'Flow Rate', unit: 'L/min', data_type: 'number', precision_digits: 1, min_value: 0, max_value: 1000, required: true, nullable: false, visible_floor: true, visible_dashboard: true },
      { field_key: 'total_m3', label: 'Total Volume', unit: 'm³', data_type: 'number', precision_digits: 2, min_value: 0, required: false, nullable: true, visible_floor: false, visible_dashboard: true },
    ],
    rules: [
      { rule_code: 'WATER_BURST_FLOW', field_key: 'water_lpm', operator: '>', threshold_value: 80, severity: 'critical', alarm_type: 'water', message_template: 'Possible pipe burst: {value} L/min exceeds {threshold} L/min', debounce_seconds: 0, cooldown_seconds: 300, auto_resolve: true, enabled: true },
    ],
  },
  {
    profile_code: 'MOCK_LEGACY_ENV_V1',
    profile_name: 'Mock Legacy DHT Sensor (Deprecated)',
    profile_version: 1,
    node_type: 'environment',
    description: 'Superseded by Mock IAQ & Comfort Pro; retained disabled for archival reference.',
    capabilities: ['environment'],
    configuration_schema: { protocol: 'legacy_v1' },
    payload_encoder_key: 'mock_legacy_env',
    payload_version: 1,
    f_port: 1,
    uplink_interval_seconds: 900,
    formatters: { up_formatter: 'FORMATTER_NONE', up_formatter_parameter: '' },
    icon_type: 'thermometer',
    icon_color: '#64748b',
    status: 'deprecated',
    enabled: false,
    fields: [
      { field_key: 'temperature', label: 'Temperature', unit: '°C', data_type: 'number', precision_digits: 1, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
      { field_key: 'humidity', label: 'Humidity', unit: '%', data_type: 'number', precision_digits: 1, required: false, nullable: true, visible_floor: true, visible_dashboard: true },
    ],
    rules: [],
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// 2. Sites, Buildings, Floors (with bespoke PNG floorplans), Zones & Assets
// ─────────────────────────────────────────────────────────────────────────────

const SITES = [
  {
    application_id: 'mock-hq-campus',
    name: 'Helios Innovation Campus',
    description: 'Corporate R&D campus with offices, prototyping labs, data center, and solar microgrid (mock data).',
    lat: 48.1372,
    lon: 11.5755,
    zoom: 17,
    buildings: [
      {
        building_id: 'mock-bldg-alpha',
        name: 'Alpha R&D Center',
        footprint: poly([[11.5736, 48.1379], [11.5752, 48.1379], [11.5752, 48.1371], [11.5736, 48.1371]]),
        floors: [
          {
            floor_id: 'mock-alpha-f0',
            name: 'Ground Floor — Lobby & Offices',
            floor_number: '0',
            plan: {
              title: 'Alpha R&D Center · Ground Floor (L0)',
              subtitle: 'Helios Innovation Campus · 1200 × 800 px',
              corridors: [{ x: 460, y: 80, w: 80, h: 640 }],
              rooms: [
                { x: 80, y: 80, w: 380, h: 310, label: 'Main Lobby & Reception', sub: 'Access & Visitor Flow', fill: '#f8fafc', door: { x1: 460, y1: 210, x2: 460, y2: 270 } },
                { x: 80, y: 390, w: 380, h: 330, label: 'Staff Café & Breakroom', sub: 'Lounge & Pantry', fill: '#fffbeb', door: { x1: 460, y1: 510, x2: 460, y2: 570 } },
                { x: 540, y: 80, w: 580, h: 420, label: 'Open Workspace', sub: 'Engineering Desks (Cap. 60)', fill: '#ffffff', door: { x1: 540, y1: 220, x2: 540, y2: 280 } },
                { x: 540, y: 500, w: 580, h: 220, label: 'Mechanical Room A', sub: 'AHU-1 · Chiller · Water Booster', fill: '#fef2f2', door: { x1: 540, y1: 580, x2: 540, y2: 640 } },
              ],
              fixtures: [
                { kind: 'desk-grid', x: 590, y: 165, rows: 3, cols: 4, dw: 90, dh: 46, gapX: 32, gapY: 36 },
                { kind: 'table', x: 160, y: 190, w: 180, h: 70, rx: 14 },
                { kind: 'equipment', x: 600, y: 575, w: 130, h: 90 },
                { kind: 'equipment', x: 780, y: 575, w: 130, h: 90 },
                { kind: 'equipment', x: 960, y: 575, w: 110, h: 90 },
                { kind: 'stairs', x: 472, y: 95, w: 56, h: 90 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-lobby', name: 'Main Lobby & Reception', geometry: rect(80, 80, 380, 310), capacity: 35 },
              { zone_id: 'mock-z-cafe', name: 'Staff Café & Breakroom', geometry: rect(80, 390, 380, 330), capacity: 30 },
              { zone_id: 'mock-z-open-office', name: 'Open Workspace', geometry: rect(540, 80, 580, 420), capacity: 60 },
              { zone_id: 'mock-z-mech-a', name: 'Mechanical Room A', geometry: rect(540, 500, 580, 220) },
            ],
            assets: [
              { asset_id: 'mock-asset-ahu-1', name: 'Main Air Handling Unit 1', zone_id: 'mock-z-mech-a' },
              { asset_id: 'mock-asset-chiller-a', name: 'Primary Chiller Plant', zone_id: 'mock-z-mech-a' },
              { asset_id: 'mock-asset-water-main', name: 'Domestic Water Booster', zone_id: 'mock-z-mech-a' },
              { asset_id: 'mock-asset-elevator-core', name: 'Central Elevator Core', zone_id: null },
            ],
          },
          {
            floor_id: 'mock-alpha-f1',
            name: 'First Floor — Labs & Meeting Suites',
            floor_number: '1',
            plan: {
              title: 'Alpha R&D Center · First Floor (L1)',
              subtitle: 'BLE Multi-Bridge Localization Zone · 1200 × 800 px',
              corridors: [{ x: 80, y: 375, w: 1040, h: 65 }],
              rooms: [
                { x: 80, y: 80, w: 560, h: 295, label: 'Hardware Prototyping Lab', sub: 'RF Bench & Fume Extraction', fill: '#f0f9ff', door: { x1: 310, y1: 375, x2: 370, y2: 375 } },
                { x: 640, y: 80, w: 480, h: 295, label: 'Conference Suite East', sub: 'Boardroom & AV (Cap. 20)', fill: '#ffffff', door: { x1: 820, y1: 375, x2: 880, y2: 375 } },
                { x: 80, y: 440, w: 560, h: 280, label: 'Conference Suite West', sub: 'Training & Workshop (Cap. 28)', fill: '#ffffff', door: { x1: 310, y1: 440, x2: 370, y2: 440 } },
                { x: 640, y: 440, w: 480, h: 280, label: 'Focus Pods & Library', sub: 'Quiet Work Zone (Cap. 16)', fill: '#f8fafc', door: { x1: 820, y1: 440, x2: 880, y2: 440 } },
              ],
              fixtures: [
                { kind: 'desk-grid', x: 130, y: 165, rows: 2, cols: 3, dw: 120, dh: 54, gapX: 35, gapY: 40 },
                { kind: 'table', x: 740, y: 180, w: 280, h: 110, rx: 24 },
                { kind: 'table', x: 180, y: 530, w: 340, h: 110, rx: 24 },
                { kind: 'desk-grid', x: 700, y: 535, rows: 2, cols: 3, dw: 95, dh: 50, gapX: 28, gapY: 32 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-clean-lab', name: 'Hardware Prototyping Lab', geometry: rect(80, 80, 560, 295), capacity: 18 },
              { zone_id: 'mock-z-conf-east', name: 'Conference Suite East', geometry: rect(640, 80, 480, 295), capacity: 20 },
              { zone_id: 'mock-z-conf-west', name: 'Conference Suite West', geometry: rect(80, 440, 560, 280), capacity: 28 },
              { zone_id: 'mock-z-quiet-pod', name: 'Focus Pods & Library', geometry: rect(640, 440, 480, 280), capacity: 16 },
            ],
            assets: [
              { asset_id: 'mock-asset-fume-hood', name: 'Lab Fume Extraction Unit', zone_id: 'mock-z-clean-lab' },
              { asset_id: 'mock-asset-corridor-lights', name: 'Floor 1 Corridor Lighting Bus', zone_id: null },
            ],
          },
          {
            floor_id: 'mock-alpha-f2',
            name: 'Second Floor — Executive & Roof Deck',
            floor_number: '2',
            plan: {
              title: 'Alpha R&D Center · Second Floor (L2)',
              subtitle: 'Executive Wing & Rooftop Equipment',
              rooms: [
                { x: 80, y: 80, w: 520, h: 640, label: 'Executive Boardroom & Lounge', sub: 'Presentation Suite (Cap. 24)', fill: '#ffffff' },
                { x: 600, y: 80, w: 520, h: 640, label: 'Rooftop HVAC & Solar Deck', sub: 'PV Arrays & Condenser Units', fill: '#ecfdf5' },
              ],
              fixtures: [
                { kind: 'table', x: 190, y: 260, w: 280, h: 140, rx: 30 },
                { kind: 'equipment', x: 690, y: 200, w: 150, h: 120 },
                { kind: 'equipment', x: 890, y: 200, w: 150, h: 120 },
                { kind: 'equipment', x: 690, y: 420, w: 350, h: 140 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-exec', name: 'Executive Boardroom & Lounge', geometry: rect(80, 80, 520, 640), capacity: 24 },
              { zone_id: 'mock-z-terrace', name: 'Rooftop HVAC & Solar Deck', geometry: rect(600, 80, 520, 640) },
            ],
            assets: [],
          },
        ],
      },
      {
        building_id: 'mock-bldg-beta',
        name: 'Beta Operations & Data Center',
        footprint: poly([[11.5758, 48.1379], [11.5772, 48.1379], [11.5772, 48.1371], [11.5758, 48.1371]]),
        floors: [
          {
            floor_id: 'mock-beta-f0',
            name: 'Ground Floor — SOC & Service Bay',
            floor_number: '0',
            plan: {
              title: 'Beta Operations Hub · Ground Floor (L0)',
              subtitle: '24/7 Operations & Logistics Entry',
              rooms: [
                { x: 80, y: 80, w: 620, h: 640, label: 'Security Operations Center', sub: '24/7 Monitoring Floor (Cap. 16)', fill: '#ffffff' },
                { x: 700, y: 80, w: 420, h: 640, label: 'Service & Receiving Bay', sub: 'Roll-up Dock Door & Staging', fill: '#f8fafc' },
              ],
              fixtures: [
                { kind: 'desk-grid', x: 140, y: 220, rows: 3, cols: 3, dw: 140, dh: 54, gapX: 32, gapY: 46 },
                { kind: 'equipment', x: 790, y: 260, w: 220, h: 180 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-soc', name: 'Security Operations Center', geometry: rect(80, 80, 620, 640), capacity: 16 },
              { zone_id: 'mock-z-loading', name: 'Service & Receiving Bay', geometry: rect(700, 80, 420, 640) },
            ],
            assets: [],
          },
          {
            floor_id: 'mock-beta-f1',
            name: 'First Floor — Server Halls & UPS',
            floor_number: '1',
            plan: {
              title: 'Beta Operations Hub · Data Center (L1)',
              subtitle: 'Hot/Cold Aisle Containment & Power',
              rooms: [
                { x: 80, y: 80, w: 360, h: 640, label: 'Server Hall A — Hot Aisle', sub: 'High-Density Compute Racks', fill: '#fff1f2' },
                { x: 440, y: 80, w: 360, h: 640, label: 'Server Hall B — Cold Aisle', sub: 'CRAC Supply Containment', fill: '#f0f9ff' },
                { x: 800, y: 80, w: 320, h: 640, label: 'UPS & Switchgear Room', sub: '400kVA Redundant Feed', fill: '#fefce8' },
              ],
              fixtures: [
                { kind: 'rack', x: 140, y: 180, w: 80, h: 420 },
                { kind: 'rack', x: 280, y: 180, w: 80, h: 420 },
                { kind: 'rack', x: 500, y: 180, w: 80, h: 420 },
                { kind: 'rack', x: 640, y: 180, w: 80, h: 420 },
                { kind: 'equipment', x: 860, y: 220, w: 200, h: 140 },
                { kind: 'equipment', x: 860, y: 420, w: 200, h: 140 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-dc-hot', name: 'Server Hall A — Hot Aisle', geometry: rect(80, 80, 360, 640) },
              { zone_id: 'mock-z-dc-cold', name: 'Server Hall B — Cold Aisle', geometry: rect(440, 80, 360, 640) },
              { zone_id: 'mock-z-ups', name: 'UPS & Switchgear Room', geometry: rect(800, 80, 320, 640) },
            ],
            assets: [
              { asset_id: 'mock-asset-rack-row-1', name: 'Server Rack Row A', zone_id: 'mock-z-dc-hot' },
              { asset_id: 'mock-asset-rack-row-2', name: 'Server Rack Row B', zone_id: 'mock-z-dc-cold' },
              { asset_id: 'mock-asset-ups-bank', name: 'UPS Battery Bank 400kVA', zone_id: 'mock-z-ups' },
            ],
          },
        ],
      },
      {
        building_id: 'mock-bldg-gamma',
        name: 'Gamma Solar Pavilion',
        footprint: poly([[11.5744, 48.1367], [11.5764, 48.1367], [11.5764, 48.1361], [11.5744, 48.1361]]),
        floors: [
          {
            floor_id: 'mock-gamma-f0',
            name: 'Ground Floor — Solar Atrium & Microgrid',
            floor_number: '0',
            plan: {
              title: 'Gamma Solar Pavilion · Atrium & Microgrid (L0)',
              subtitle: 'Renewable Generation & Exhibition',
              rooms: [
                { x: 80, y: 80, w: 660, h: 640, label: 'Solar Atrium', sub: 'Daylit Visitor Pavilion (Cap. 50)', fill: '#ffffff' },
                { x: 740, y: 80, w: 380, h: 640, label: 'Inverter & Battery Vault', sub: '150kW PV Inverters & BESS', fill: '#ecfdf5' },
              ],
              fixtures: [
                { kind: 'table', x: 240, y: 280, w: 320, h: 160, rx: 40 },
                { kind: 'equipment', x: 810, y: 200, w: 240, h: 160 },
                { kind: 'equipment', x: 810, y: 420, w: 240, h: 160 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-atrium', name: 'Solar Atrium', geometry: rect(80, 80, 660, 640), capacity: 50 },
              { zone_id: 'mock-z-inverter', name: 'Inverter & Battery Vault', geometry: rect(740, 80, 380, 640) },
            ],
            assets: [
              { asset_id: 'mock-asset-solar-inv', name: 'Solar Inverter Array 150kW', zone_id: 'mock-z-inverter' },
            ],
          },
        ],
      },
    ],
    // Site-level outdoor zones (floor_id = NULL) and site-level assets
    siteZones: [
      { zone_id: 'mock-z-courtyard', name: 'Central Courtyard', geometry: poly([[11.5752, 48.1376], [11.5758, 48.1376], [11.5758, 48.1368], [11.5752, 48.1368]]) },
      { zone_id: 'mock-z-ev-parking', name: 'EV Charging & South Lot', geometry: poly([[11.5736, 48.1367], [11.5743, 48.1367], [11.5743, 48.1360], [11.5736, 48.1360]]) },
    ],
    siteAssets: [
      { asset_id: 'mock-asset-ev-bank', name: 'Outdoor EV Supercharger Bank', zone_id: 'mock-z-ev-parking' },
      { asset_id: 'mock-asset-weather-mast', name: 'Campus Weather Station Mast', zone_id: null },
    ],
  },
  {
    application_id: 'mock-logistics-hub',
    name: 'Nordic Cold-Chain Hub',
    description: 'Temperature-controlled warehousing, ammonia refrigeration plant, and freight dispatch docks (mock data).',
    lat: 53.5365,
    lon: 9.9920,
    zoom: 17,
    buildings: [
      {
        building_id: 'mock-bldg-cold',
        name: 'Cold Storage Facility',
        footprint: poly([[9.9902, 53.5372], [9.9920, 53.5372], [9.9920, 53.5362], [9.9902, 53.5362]]),
        floors: [
          {
            floor_id: 'mock-cold-f0',
            name: 'Ground Level — Freezer & Chiller Bays',
            floor_number: '0',
            plan: {
              title: 'Cold Storage Facility · Ground Level (L0)',
              subtitle: 'Deep Freeze -20°C & Chilled +4°C Chambers',
              rooms: [
                { x: 80, y: 80, w: 460, h: 640, label: 'Deep Freeze Vault (-20°C)', sub: 'Frozen Goods Pallet Racking', fill: '#e0f2fe' },
                { x: 540, y: 80, w: 380, h: 640, label: 'Chilled Goods Bay (+4°C)', sub: 'Perishable Dairy & Pharma', fill: '#f0f9ff' },
                { x: 920, y: 80, w: 200, h: 640, label: 'Thermal Airlock', sub: 'Vestibule & Strip Curtains', fill: '#f8fafc' },
              ],
              fixtures: [
                { kind: 'rack', x: 140, y: 180, w: 90, h: 440 },
                { kind: 'rack', x: 350, y: 180, w: 90, h: 440 },
                { kind: 'rack', x: 610, y: 180, w: 90, h: 440 },
                { kind: 'rack', x: 770, y: 180, w: 90, h: 440 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-freezer-1', name: 'Deep Freeze Vault (-20°C)', geometry: rect(80, 80, 460, 640) },
              { zone_id: 'mock-z-chiller-2', name: 'Chilled Goods Bay (+4°C)', geometry: rect(540, 80, 380, 640) },
              { zone_id: 'mock-z-airlock', name: 'Thermal Airlock Vestibule', geometry: rect(920, 80, 200, 640) },
            ],
            assets: [
              { asset_id: 'mock-asset-freezer-evap', name: 'Freezer Evaporator Bank', zone_id: 'mock-z-freezer-1' },
            ],
          },
          {
            floor_id: 'mock-cold-f1',
            name: 'Mezzanine — Refrigeration Plant',
            floor_number: '1',
            plan: {
              title: 'Cold Storage Facility · Refrigeration Mezzanine (L1)',
              subtitle: 'Ammonia Compressors & Condensers',
              rooms: [
                { x: 80, y: 80, w: 540, h: 640, label: 'Ammonia Compressor Deck', sub: 'Skids 1–3 · Gas Detection', fill: '#fefce8' },
                { x: 620, y: 80, w: 500, h: 640, label: 'Condenser Gallery', sub: 'Heat Rejection & Glycol Loop', fill: '#f8fafc' },
              ],
              fixtures: [
                { kind: 'equipment', x: 160, y: 200, w: 160, h: 140 },
                { kind: 'equipment', x: 370, y: 200, w: 160, h: 140 },
                { kind: 'equipment', x: 160, y: 420, w: 370, h: 140 },
                { kind: 'equipment', x: 710, y: 240, w: 320, h: 280 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-compressor', name: 'Ammonia Compressor Deck', geometry: rect(80, 80, 540, 640) },
              { zone_id: 'mock-z-condenser', name: 'Condenser Gallery', geometry: rect(620, 80, 500, 640) },
            ],
            assets: [
              { asset_id: 'mock-asset-comp-1', name: 'Compressor Skid #1', zone_id: 'mock-z-compressor' },
            ],
          },
        ],
      },
      {
        building_id: 'mock-bldg-dispatch',
        name: 'Dispatch & Fleet Terminal',
        footprint: poly([[9.9924, 53.5372], [9.9938, 53.5372], [9.9938, 53.5362], [9.9924, 53.5362]]),
        floors: [
          {
            floor_id: 'mock-dispatch-f0',
            name: 'Ground Floor — Loading Docks & Staging',
            floor_number: '0',
            plan: {
              title: 'Dispatch Terminal · Loading & Staging Hall (L0)',
              subtitle: 'Docks 1–8 · Automated Door Telemetry',
              rooms: [
                { x: 80, y: 80, w: 520, h: 280, label: 'North Loading Docks (1–4)', sub: 'Refrigerated Trailers', fill: '#ffffff' },
                { x: 600, y: 80, w: 520, h: 280, label: 'South Loading Docks (5–8)', sub: 'Express Freight', fill: '#ffffff' },
                { x: 80, y: 360, w: 1040, h: 360, label: 'Pallet Staging & Cross-Dock Area', sub: 'Active Forklift Zone (Cap. 25)', fill: '#f8fafc' },
              ],
              fixtures: [
                { kind: 'equipment', x: 140, y: 170, w: 90, h: 120 },
                { kind: 'equipment', x: 290, y: 170, w: 90, h: 120 },
                { kind: 'equipment', x: 440, y: 170, w: 90, h: 120 },
                { kind: 'equipment', x: 670, y: 170, w: 90, h: 120 },
                { kind: 'equipment', x: 820, y: 170, w: 90, h: 120 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-dock-north', name: 'North Loading Docks (1–4)', geometry: rect(80, 80, 520, 280) },
              { zone_id: 'mock-z-dock-south', name: 'South Loading Docks (5–8)', geometry: rect(600, 80, 520, 280) },
              { zone_id: 'mock-z-staging', name: 'Pallet Staging Area', geometry: rect(80, 360, 1040, 360), capacity: 25 },
            ],
            assets: [
              { asset_id: 'mock-asset-dock-door-3', name: 'Dock Door #3 Hydraulic Leveler', zone_id: 'mock-z-dock-north' },
            ],
          },
        ],
      },
    ],
    siteZones: [
      { zone_id: 'mock-z-truck-yard', name: 'HGV Marshalling Yard', geometry: poly([[9.9902, 53.5360], [9.9938, 53.5360], [9.9938, 53.5354], [9.9902, 53.5354]]) },
    ],
    siteAssets: [
      { asset_id: 'mock-asset-gen-tank', name: 'Backup Diesel Generator & Tank', zone_id: 'mock-z-truck-yard' },
    ],
  },
  {
    application_id: 'mock-retail-plaza',
    name: 'Meridian Smart Retail Plaza',
    description: 'Commercial shopping galleria with footfall analytics, comfort monitoring, rooftop solar, and sub-metering (mock data).',
    lat: 47.3745,
    lon: 8.5390,
    zoom: 17,
    buildings: [
      {
        building_id: 'mock-bldg-plaza',
        name: 'Meridian Galleria',
        footprint: poly([[8.5378, 47.3751], [8.5402, 47.3751], [8.5402, 47.3739], [8.5378, 47.3739]]),
        floors: [
          {
            floor_id: 'mock-plaza-f0',
            name: 'Ground Concourse — Retail & Substation',
            floor_number: '0',
            plan: {
              title: 'Meridian Galleria · Ground Concourse (L0)',
              subtitle: 'Main Retail Promenade & Utilities',
              rooms: [
                { x: 80, y: 80, w: 620, h: 420, label: 'Main Concourse', sub: 'Central Footfall Spine (Cap. 120)', fill: '#ffffff' },
                { x: 700, y: 80, w: 420, h: 420, label: 'North Flagship Store', sub: 'Anchor Tenant (Cap. 80)', fill: '#f8fafc' },
                { x: 80, y: 500, w: 1040, h: 220, label: 'Substation & Water Meter Room', sub: '800A Switchboard & Main Supply', fill: '#fefce8' },
              ],
              fixtures: [
                { kind: 'table', x: 240, y: 210, w: 280, h: 120, rx: 30 },
                { kind: 'equipment', x: 180, y: 575, w: 220, h: 90 },
                { kind: 'equipment', x: 500, y: 575, w: 220, h: 90 },
                { kind: 'equipment', x: 820, y: 575, w: 200, h: 90 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-concourse', name: 'Main Concourse', geometry: rect(80, 80, 620, 420), capacity: 120 },
              { zone_id: 'mock-z-anchor-north', name: 'North Flagship Store', geometry: rect(700, 80, 420, 420), capacity: 80 },
              { zone_id: 'mock-z-utility-b0', name: 'Substation & Water Meter Room', geometry: rect(80, 500, 1040, 220) },
            ],
            assets: [
              { asset_id: 'mock-asset-switchboard', name: 'Main 800A Switchboard', zone_id: 'mock-z-utility-b0' },
            ],
          },
          {
            floor_id: 'mock-plaza-f1',
            name: 'Upper Level — Food Court & Roof Plant',
            floor_number: '1',
            plan: {
              title: 'Meridian Galleria · Upper Level (L1)',
              subtitle: 'Dining, Events & Rooftop Solar',
              rooms: [
                { x: 80, y: 80, w: 540, h: 640, label: 'Skyline Food Court', sub: 'Dining Atrium (Cap. 95)', fill: '#fffbeb' },
                { x: 620, y: 80, w: 280, h: 640, label: 'Lounge & Event Hall', sub: 'Multi-purpose Space (Cap. 60)', fill: '#ffffff' },
                { x: 900, y: 80, w: 220, h: 640, label: 'Roof Plant & Solar', sub: 'PV Array & ERV', fill: '#ecfdf5' },
              ],
              fixtures: [
                { kind: 'desk-grid', x: 140, y: 190, rows: 4, cols: 3, dw: 110, dh: 65, gapX: 38, gapY: 42 },
                { kind: 'equipment', x: 940, y: 210, w: 140, h: 160 },
                { kind: 'equipment', x: 940, y: 420, w: 140, h: 160 },
              ],
            },
            zones: [
              { zone_id: 'mock-z-foodcourt', name: 'Skyline Food Court', geometry: rect(80, 80, 540, 640), capacity: 95 },
              { zone_id: 'mock-z-cinema', name: 'Lounge & Event Hall', geometry: rect(620, 80, 280, 640), capacity: 60 },
              { zone_id: 'mock-z-plant-f1', name: 'Roof Plant & Solar Room', geometry: rect(900, 80, 220, 640) },
            ],
            assets: [
              { asset_id: 'mock-asset-fc-hvac', name: 'Food Court ERV System', zone_id: 'mock-z-plant-f1' },
              { asset_id: 'mock-asset-pv-array', name: 'Galleria Roof PV Array', zone_id: 'mock-z-plant-f1' },
            ],
          },
        ],
      },
    ],
    siteZones: [],
    siteAssets: [],
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// 3. Gateways (6 placed across sites/floors + 1 unplaced spare)
// ─────────────────────────────────────────────────────────────────────────────

const MOCK_GATEWAYS = [
  { gateway_id: 'mock-gw-hq-roof', eui: 'AA55CC0000000101', name: 'Helios Alpha Rooftop Gateway', app: 'mock-hq-campus', floor_id: null, lat: 48.1376, lon: 11.5744, alt: 545, outdoor: true },
  { gateway_id: 'mock-gw-hq-alpha-f1', eui: 'AA55CC0000000102', name: 'Alpha Lab Indoor Gateway', app: 'mock-hq-campus', floor_id: 'mock-alpha-f1', x: 610, y: 405, lat: 48.1375, lon: 11.5746, alt: 525, outdoor: false },
  { gateway_id: 'mock-gw-hq-beta-dc', eui: 'AA55CC0000000103', name: 'Beta Data Center Gateway', app: 'mock-hq-campus', floor_id: 'mock-beta-f1', x: 620, y: 390, lat: 48.1375, lon: 11.5765, alt: 525, outdoor: false },
  { gateway_id: 'mock-gw-logistics-1', eui: 'AA55CC0000000201', name: 'Nordic Cold-Chain Primary GW', app: 'mock-logistics-hub', floor_id: null, lat: 53.5368, lon: 9.9912, alt: 28, outdoor: true },
  { gateway_id: 'mock-gw-logistics-dock', eui: 'AA55CC0000000202', name: 'Dispatch Hall Indoor GW', app: 'mock-logistics-hub', floor_id: 'mock-dispatch-f0', x: 600, y: 390, lat: 53.5367, lon: 9.9930, alt: 16, outdoor: false },
  { gateway_id: 'mock-gw-retail-roof', eui: 'AA55CC0000000301', name: 'Meridian Galleria Rooftop GW', app: 'mock-retail-plaza', floor_id: null, lat: 47.3746, lon: 8.5390, alt: 432, outdoor: true },
  // Unplaced spare gateway (in TTS public.gateways only, not in pulse.gateways)
  { gateway_id: 'mock-gw-unplaced-spare', eui: 'AA55CC0000000999', name: 'Spare Lab Kerlink Gateway', app: null, floor_id: null, lat: 48.1369, lon: 11.5750, alt: 520, outdoor: false },
];

// ─────────────────────────────────────────────────────────────────────────────
// 4. End Devices (LoRaWAN sensors, BLE bridges, BLE sensors, BLE trackers, CAM)
// ─────────────────────────────────────────────────────────────────────────────

function makeDevices() {
  let euiSeq = 1;
  const nextEui = () => `A5A500000000${String(euiSeq++).padStart(4, '0').toUpperCase()}`;
  let bleSeq = 1;
  const nextBle = () => `EE00AA00${String(bleSeq++).padStart(4, '0').toUpperCase()}`;

  return [
    // ==================== SITE 1: mock-hq-campus ====================
    // Alpha Ground Floor (L0)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-lobby', name: 'Lobby IAQ Monitor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-lobby', x: 250, y: 245, age: 35, gw: 'mock-gw-hq-roof',
      kind: 'iaq', base: { temp: 22.4, hum: 46, co2: 610, pm25: 9.2, lux: 380, pressure: 1014.2, battery: 88, rssi: -74, snr: 9.2 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-lobby', name: 'Lobby Entrance Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-lobby', x: 380, y: 295, age: 42, gw: 'mock-gw-hq-roof',
      kind: 'occupancy', base: { occ: 14, peakOcc: 26, lux: 410, temp: 22.1, battery: 92, rssi: -71, snr: 10.1 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-office', name: 'Open Workspace Air Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-open-office', x: 760, y: 260, age: 25, gw: 'mock-gw-hq-roof',
      kind: 'iaq', base: { temp: 23.6, hum: 48, co2: 780, pm25: 11.4, lux: 520, pressure: 1014.1, battery: 79, rssi: -68, snr: 10.8 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-office', name: 'Open Workspace People Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-open-office', x: 950, y: 280, age: 30, gw: 'mock-gw-hq-roof',
      kind: 'occupancy', base: { occ: 38, peakOcc: 54, lux: 540, temp: 23.8, battery: 84, rssi: -70, snr: 9.8 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-cafe', name: 'Staff Café Climate Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'humidity', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-cafe', x: 240, y: 560, age: 55, gw: 'mock-gw-hq-roof',
      kind: 'iaq', base: { temp: 24.2, hum: 55, co2: 860, pm25: 14.8, lux: 340, pressure: 1014.3, battery: 67, rssi: -81, snr: 7.4 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-cafe', name: 'Staff Café Occupancy Node', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-cafe', x: 350, y: 610, age: 65, gw: 'mock-gw-hq-roof',
      kind: 'occupancy', base: { occ: 12, peakOcc: 24, lux: 320, temp: 24.0, battery: 76, rssi: -82, snr: 6.9 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-safety-mech', name: 'Mechanical Room Leak & Flow', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'water', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-mech-a', asset_id: 'mock-asset-water-main', x: 1010, y: 620, age: 20, gw: 'mock-gw-hq-roof',
      kind: 'safety', base: { smoke: false, leak: true, gas: false, door_open: false, hvac_fault: false, water_lpm: 28.4, battery: 91, rssi: -88, snr: 5.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-energy-ahu', name: 'AHU-1 & Chiller Power Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-mech-a', asset_id: 'mock-asset-chiller-a', x: 840, y: 620, age: 28, gw: 'mock-gw-hq-roof',
      kind: 'energy', base: { basePower: 4800, peakPower: 14200, voltage: 232.4, startKwh: 42180, hvac: true, spikes: true, powerSource: 'mains', rssi: -85, snr: 6.2 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-cam-water', name: 'Water Main ESP32-CAM Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'meter', profile: 'ESPCAM_METER_V1',
      floor_id: 'mock-alpha-f0', zone_id: 'mock-z-mech-a', asset_id: 'mock-asset-ahu-1', x: 660, y: 620, age: 50, gw: 'mock-gw-hq-roof',
      kind: 'espcam', base: { startReading: 14820.5, powerSource: 'usb', rssi: -84, snr: 6.8 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-elev-sensor', name: 'Elevator Core Vibration & Temp', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-alpha-f0', zone_id: null, asset_id: 'mock-asset-elevator-core', x: 500, y: 140, age: 900, gw: 'mock-gw-hq-roof',
      // Stale (15 min old)
      kind: 'iaq', base: { temp: 25.1, hum: 42, co2: 520, pm25: 8, lux: 120, pressure: 1014.0, battery: 54, rssi: -96, snr: 3.1 },
    },

    // Alpha First Floor (L1) — Labs, Conference Suites, 4 BLE Bridges + Trackers
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-lab', name: 'Prototyping Lab IAQ Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-clean-lab', asset_id: 'mock-asset-fume-hood', x: 340, y: 220, age: 40, gw: 'mock-gw-hq-alpha-f1',
      kind: 'iaq', base: { temp: 24.8, hum: 44, co2: 740, pm25: 41.2, lux: 680, pressure: 1013.8, battery: 82, rssi: -61, snr: 11.4 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-confeast', name: 'Conference East Air Quality', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-east', x: 880, y: 235, age: 18, gw: 'mock-gw-hq-alpha-f1',
      // High CO2 triggering critical alarm!
      kind: 'iaq', base: { temp: 26.8, hum: 58, co2: 1640, pm25: 14.5, lux: 460, pressure: 1013.9, battery: 74, rssi: -63, snr: 11.0 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-confeast', name: 'Conference East Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-east', x: 760, y: 280, age: 22, gw: 'mock-gw-hq-alpha-f1',
      kind: 'occupancy', base: { occ: 17, peakOcc: 20, lux: 450, temp: 26.5, battery: 88, rssi: -64, snr: 10.6 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-confwest', name: 'Conference West Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-west', x: 350, y: 585, age: 48, gw: 'mock-gw-hq-alpha-f1',
      kind: 'occupancy', base: { occ: 11, peakOcc: 24, lux: 420, temp: 23.1, battery: 90, rssi: -66, snr: 10.2 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-safety-lab', name: 'Prototyping Lab Gas & Smoke', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'shield', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-clean-lab', x: 480, y: 170, age: 35, gw: 'mock-gw-hq-alpha-f1',
      kind: 'safety', base: { smoke: false, leak: false, gas: false, door_open: false, hvac_fault: false, water_lpm: 3.2, battery: 95, rssi: -62, snr: 11.2 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-light-corridor', name: 'L1 Corridor Light Controller', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'light', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-alpha-f1', zone_id: null, asset_id: 'mock-asset-corridor-lights', x: 560, y: 407, age: 45, gw: 'mock-gw-hq-alpha-f1',
      kind: 'occupancy', base: { occ: 4, peakOcc: 12, lux: 310, temp: 22.8, battery: 100, powerSource: 'mains', rssi: -58, snr: 12.0 },
    },
    // 4 BLE Bridges on Alpha Floor 1 (placed at 4 corners for high-accuracy multilateration)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-bridge-nw', name: 'BLE Bridge L1 North-West', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-clean-lab', x: 140, y: 140, age: 20, gw: 'mock-gw-hq-alpha-f1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -60, snr: 11.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-bridge-ne', name: 'BLE Bridge L1 North-East', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-east', x: 1060, y: 140, age: 25, gw: 'mock-gw-hq-alpha-f1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -62, snr: 11.1 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-bridge-sw', name: 'BLE Bridge L1 South-West', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-west', x: 140, y: 660, age: 30, gw: 'mock-gw-hq-alpha-f1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -64, snr: 10.4 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-bridge-se', name: 'BLE Bridge L1 South-East', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-quiet-pod', x: 1060, y: 660, age: 18, gw: 'mock-gw-hq-alpha-f1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -63, snr: 10.9 },
    },

    // Alpha Second Floor (L2)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-exec', name: 'Executive Boardroom Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f2', zone_id: 'mock-z-exec', x: 330, y: 330, age: 40, gw: 'mock-gw-hq-roof',
      kind: 'iaq', base: { temp: 22.0, hum: 45, co2: 580, pm25: 7.1, lux: 480, pressure: 1013.5, battery: 91, rssi: -65, snr: 10.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-solar-roof', name: 'Alpha Roof PV & HVAC Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'solar', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-alpha-f2', zone_id: 'mock-z-terrace', x: 860, y: 490, age: 35, gw: 'mock-gw-hq-roof',
      kind: 'solar', base: { basePower: 2200, peakPower: 6400, voltage: 233.1, startKwh: 18400, startSolar: 12950, solarPeakKw: 18, powerSource: 'mains', rssi: -55, snr: 12.2 },
    },

    // Beta Ground Floor (L0) & First Floor (L1 Data Center)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-iaq-soc', name: 'SOC Environmental Monitor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-beta-f0', zone_id: 'mock-z-soc', x: 380, y: 380, age: 30, gw: 'mock-gw-hq-beta-dc',
      kind: 'iaq', base: { temp: 21.8, hum: 44, co2: 640, pm25: 8.5, lux: 350, pressure: 1014.1, battery: 85, rssi: -67, snr: 10.0 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-door-service', name: 'Service Bay Roll-up Door', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'door', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-beta-f0', zone_id: 'mock-z-loading', x: 910, y: 360, age: 50, gw: 'mock-gw-hq-beta-dc',
      kind: 'safety', base: { smoke: false, leak: false, gas: false, door_open: false, hvac_fault: false, water_lpm: 0, battery: 78, rssi: -79, snr: 8.1 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-dc-hot', name: 'Server Hall A Hot Aisle Temp', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-beta-f1', zone_id: 'mock-z-dc-hot', asset_id: 'mock-asset-rack-row-1', x: 250, y: 390, age: 15, gw: 'mock-gw-hq-beta-dc',
      // Overheating server rack -> critical temperature alarm!
      kind: 'iaq', base: { temp: 32.4, hum: 34, co2: 490, pm25: 5.2, lux: 260, pressure: 1014.0, battery: 94, rssi: -59, snr: 11.8 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-dc-cold', name: 'Server Hall B Cold Aisle', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-beta-f1', zone_id: 'mock-z-dc-cold', asset_id: 'mock-asset-rack-row-2', x: 610, y: 390, age: 25, gw: 'mock-gw-hq-beta-dc',
      kind: 'iaq', base: { temp: 19.2, hum: 42, co2: 460, pm25: 4.1, lux: 260, pressure: 1014.0, battery: 96, rssi: -57, snr: 12.1 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-energy-ups', name: 'UPS 400kVA Main Feeder', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-beta-f1', zone_id: 'mock-z-ups', asset_id: 'mock-asset-ups-bank', x: 960, y: 310, age: 22, gw: 'mock-gw-hq-beta-dc',
      // High power draw -> warning alarm!
      kind: 'energy', base: { basePower: 16200, peakPower: 20400, voltage: 230.6, startKwh: 198420, hvac: true, spikes: true, powerSource: 'mains', rssi: -64, snr: 10.7 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-bridge-dc', name: 'BLE Bridge Beta Data Center', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-beta-f1', zone_id: 'mock-z-dc-cold', x: 520, y: 240, age: 28, gw: 'mock-gw-hq-beta-dc',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -61, snr: 11.0 },
    },

    // Gamma Solar Pavilion (L0)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-solar-inv', name: 'Gamma 150kW Solar Inverter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'solar', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-gamma-f0', zone_id: 'mock-z-inverter', asset_id: 'mock-asset-solar-inv', x: 930, y: 280, age: 30, gw: 'mock-gw-hq-roof',
      kind: 'solar', base: { basePower: 1400, peakPower: 3800, voltage: 234.0, startKwh: 12100, startSolar: 64200, solarPeakKw: 52, powerSource: 'mains', rssi: -75, snr: 8.9 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-occ-atrium', name: 'Solar Atrium Footfall Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-gamma-f0', zone_id: 'mock-z-atrium', x: 400, y: 360, age: 40, gw: 'mock-gw-hq-roof',
      kind: 'occupancy', base: { occ: 18, peakOcc: 34, lux: 820, temp: 23.0, battery: 81, rssi: -77, snr: 8.4 },
    },

    // Site-map Outdoor LoRaWAN Devices (floor_id = null, lon/lat in TTS end_device_locations)
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-ev-meter', name: 'EV Supercharger Bank Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: null, zone_id: 'mock-z-ev-parking', asset_id: 'mock-asset-ev-bank', lon: 11.57395, lat: 48.13635, age: 45, gw: 'mock-gw-hq-roof',
      kind: 'energy', base: { basePower: 2500, peakPower: 15800, voltage: 231.5, startKwh: 54200, hvac: false, spikes: false, powerSource: 'mains', rssi: -92, snr: 4.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-weather-mast', name: 'Campus Weather Mast Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'sensor', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: null, zone_id: null, asset_id: 'mock-asset-weather-mast', lon: 11.5755, lat: 48.1372, age: 60, gw: 'mock-gw-hq-roof',
      // Poor signal quality -> system signal alarm!
      kind: 'iaq', base: { temp: 14.2, hum: 64, co2: 420, pm25: 12.1, lux: 18400, pressure: 1013.4, battery: 72, rssi: -124, snr: -11.5 },
    },

    // Offline, Stale, Formatter-Error, Never-Connected, and Unplaced LoRaWAN Devices on HQ
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-offline-pod', name: 'Focus Pod Sensor (Offline)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-quiet-pod', x: 860, y: 580, age: 216000, gw: 'mock-gw-hq-alpha-f1',
      // 2.5 days offline -> SYSTEM_OFFLINE alarm!
      kind: 'iaq', base: { temp: 22.9, hum: 47, co2: 650, pm25: 9.0, lux: 320, pressure: 1013.9, battery: 12, rssi: -95, snr: 2.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-fmt-pending', name: 'Beta Mezzanine Meter (Config Err)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-beta-f0', zone_id: 'mock-z-soc', x: 220, y: 540, age: 1800, gw: 'mock-gw-hq-beta-dc',
      configStatus: 'formatter_pending', configError: 'TTS Application Server returned HTTP 503 while syncing payload formatter',
      kind: 'energy', base: { basePower: 1800, peakPower: 3200, voltage: 230.0, startKwh: 8900, hvac: false, powerSource: 'mains', rssi: -83, snr: 6.0 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-never-joined', name: 'Atrium Spare CO₂ Node', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-gamma-f0', zone_id: 'mock-z-atrium', x: 260, y: 510, age: null, gw: null,
      kind: 'none', base: {},
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-unplaced-1', name: 'New Roof Sensor (Unplaced)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      placed: false, age: 95, gw: 'mock-gw-hq-roof',
      kind: 'iaq', base: { temp: 21.5, hum: 50, co2: 510, pm25: 7.0, lux: 280, pressure: 1014.0, battery: 100, rssi: -78, snr: 8.5 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-hq-unplaced-2', name: 'Spare Door Contact (Awaiting Install)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'door', profile: 'MOCK_SAFETY_GUARD_V1',
      placed: false, age: null, gw: null,
      kind: 'none', base: {},
    },

    // BLE Environmental & Tilt Sensors on HQ (relayed by Alpha L1 bridges)
    {
      app: 'mock-hq-campus', device_id: 'mock-ble-lab-bench', name: 'BLE RF Bench Temp/Hum',
      transport: 'ble', role: 'sensor', map_icon: 'thermometer', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-nw', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 1420, ble_rssi: -58, ble_sample_age: 6,
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-clean-lab', x: 235, y: 245, age: 30,
      kind: 'ble_env', base: { temp: 23.7, hum: 43.5, battery: 86 },
      downlink: { kind: 'interval', interval_seconds: 120, status: 'applied', appliedAgo: 3600 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-ble-conf-table', name: 'BLE Conference Table Pod',
      transport: 'ble', role: 'sensor', map_icon: 'humidity', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-ne', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 985, ble_rssi: -62, ble_sample_age: 11,
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-east', x: 960, y: 260, age: 40,
      kind: 'ble_env', base: { temp: 25.1, hum: 53.0, battery: 72 },
      downlink: { kind: 'message', message: 'Meeting 15:00 - Eco Mode', status: 'queued' },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-ble-lab-tilt', name: 'BLE Seismic / Rack Tilt Sensor',
      transport: 'ble', role: 'sensor', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-sw', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 614, ble_rssi: -71, ble_sample_age: 9,
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-conf-west', x: 230, y: 550, age: 55,
      // Low battery (14%) -> system battery alarm!
      kind: 'ble_tilt', base: { pitch: 1.4, roll: -0.8, battery: 14 },
      downlink: { kind: 'interval', interval_seconds: 600, status: 'queue_failed', error: 'TTS refused the command. Check the bridge permissions and registration, then retry.' },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-ble-pod-paused', name: 'BLE Focus Pod Sensor (Paused)',
      transport: 'ble', role: 'sensor', map_icon: 'thermometer', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-se', ble_sensor_id: nextBle(), ble_enabled: false, ble_sequence: 302, ble_rssi: -68, ble_sample_age: 24,
      floor_id: 'mock-alpha-f1', zone_id: 'mock-z-quiet-pod', x: 940, y: 540, age: 2700,
      kind: 'ble_env', base: { temp: 22.2, hum: 46.5, battery: 64 },
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-ble-unplaced-1', name: 'BLE Newly Discovered Sensor',
      transport: 'ble', role: 'sensor', map_icon: 'thermometer', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-nw', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 12, ble_rssi: -65, ble_sample_age: 8,
      placed: false, age: 45,
      kind: 'ble_env', base: { temp: 23.0, hum: 48.0, battery: 98 },
    },

    // 4 BLE Indoor Trackers on HQ (covering 4, 3, 2, and 1 bridge sightings!)
    {
      app: 'mock-hq-campus', device_id: 'mock-trk-oscilloscope', name: 'Mobile Oscilloscope Cart',
      transport: 'ble', role: 'ble_tracker', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-nw', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 2048, ble_rssi: -57, ble_sample_age: 4,
      age: 18, kind: 'ble_tracker', base: { reference_rssi: -59, battery: 82 },
      sightings: [
        { bridge: 'mock-hq-bridge-nw', rssi: -57, age: 4 },
        { bridge: 'mock-hq-bridge-sw', rssi: -71, age: 6 },
        { bridge: 'mock-hq-bridge-ne', rssi: -76, age: 8 },
        { bridge: 'mock-hq-bridge-se', rssi: -83, age: 10 },
      ],
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-trk-thermal-cam', name: 'Thermal Camera Kit #1',
      transport: 'ble', role: 'ble_tracker', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-ne', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 1180, ble_rssi: -60, ble_sample_age: 5,
      age: 26, kind: 'ble_tracker', base: { reference_rssi: -59, battery: 75 },
      sightings: [
        { bridge: 'mock-hq-bridge-ne', rssi: -60, age: 5 },
        { bridge: 'mock-hq-bridge-se', rssi: -72, age: 7 },
        { bridge: 'mock-hq-bridge-nw', rssi: -78, age: 9 },
      ],
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-trk-calib-rig', name: 'Calibration Rig #2',
      transport: 'ble', role: 'ble_tracker', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-sw', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 740, ble_rssi: -64, ble_sample_age: 10,
      age: 38, kind: 'ble_tracker', base: { reference_rssi: -59, battery: 63 },
      sightings: [
        { bridge: 'mock-hq-bridge-sw', rssi: -64, age: 10 },
        { bridge: 'mock-hq-bridge-se', rssi: -70, age: 12 },
      ],
    },
    {
      app: 'mock-hq-campus', device_id: 'mock-trk-crash-cart', name: 'Server Crash Cart',
      transport: 'ble', role: 'ble_tracker', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-hq-bridge-dc', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 412, ble_rssi: -61, ble_sample_age: 7,
      age: 32, kind: 'ble_tracker', base: { reference_rssi: -59, battery: 91 },
      sightings: [
        { bridge: 'mock-hq-bridge-dc', rssi: -61, age: 7 },
      ],
    },

    // ==================== SITE 2: mock-logistics-hub ====================
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-freezer-a', name: 'Deep Freeze Vault Probe A', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_COLD_CHAIN_V1',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-freezer-1', asset_id: 'mock-asset-freezer-evap', x: 260, y: 290, age: 25, gw: 'mock-gw-logistics-1',
      // Warming up to -11.2°C -> CRITICAL cold-chain breach!
      kind: 'cold', base: { temp: -11.2, hum: 42, door_open: false, compressor_state: 'cooling', battery: 88, rssi: -78, snr: 8.4 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-freezer-b', name: 'Deep Freeze Vault Probe B', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_COLD_CHAIN_V1',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-freezer-1', x: 310, y: 540, age: 35, gw: 'mock-gw-logistics-1',
      kind: 'cold', base: { temp: -19.4, hum: 39, door_open: false, compressor_state: 'cooling', battery: 91, rssi: -80, snr: 7.9 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-chiller-1', name: 'Chilled Goods Bay Probe', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_COLD_CHAIN_V1',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-chiller-2', x: 720, y: 380, age: 28, gw: 'mock-gw-logistics-1',
      // Has per-device alarm override raising threshold from -14°C to +6°C!
      kind: 'cold', base: { temp: 3.8, hum: 61, door_open: false, compressor_state: 'cooling', battery: 84, rssi: -74, snr: 9.1 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-airlock-env', name: 'Thermal Airlock Humidity', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'humidity', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-airlock', x: 1020, y: 400, age: 40, gw: 'mock-gw-logistics-1',
      // High humidity 74% -> acknowledged warning alarm
      kind: 'iaq', base: { temp: 11.4, hum: 74.2, co2: 520, pm25: 13.0, lux: 290, pressure: 1011.2, battery: 69, rssi: -72, snr: 9.4 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-gas-comp', name: 'Ammonia Leak Detector', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'shield', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-cold-f1', zone_id: 'mock-z-compressor', asset_id: 'mock-asset-comp-1', x: 320, y: 340, age: 22, gw: 'mock-gw-logistics-1',
      kind: 'safety', base: { smoke: false, leak: false, gas: false, door_open: false, hvac_fault: false, water_lpm: 18.6, battery: 93, rssi: -68, snr: 10.2 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-energy-comp', name: 'Refrigeration Plant Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-cold-f1', zone_id: 'mock-z-condenser', x: 870, y: 380, age: 30, gw: 'mock-gw-logistics-1',
      kind: 'energy', base: { basePower: 11500, peakPower: 17200, voltage: 231.2, startKwh: 312500, hvac: true, spikes: true, powerSource: 'mains', rssi: -66, snr: 10.6 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-dock-3', name: 'Dock Door #3 Contact Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'door', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-dispatch-f0', zone_id: 'mock-z-dock-north', asset_id: 'mock-asset-dock-door-3', x: 340, y: 215, age: 16, gw: 'mock-gw-logistics-dock',
      // Door open -> active warning!
      kind: 'safety', base: { smoke: false, leak: false, gas: false, door_open: true, hvac_fault: false, water_lpm: 0, battery: 79, rssi: -60, snr: 11.4 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-occ-staging', name: 'Staging Hall Activity Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-dispatch-f0', zone_id: 'mock-z-staging', x: 560, y: 540, age: 35, gw: 'mock-gw-logistics-dock',
      kind: 'occupancy', base: { occ: 14, peakOcc: 22, lux: 380, temp: 15.8, battery: 86, rssi: -58, snr: 11.8 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-yard-gen', name: 'Generator Yard Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: null, zone_id: 'mock-z-truck-yard', asset_id: 'mock-asset-gen-tank', lon: 9.9920, lat: 53.5357, age: 1500, gw: 'mock-gw-logistics-1',
      // Stale (25 min old)
      kind: 'energy', base: { basePower: 420, peakPower: 950, voltage: 230.4, startKwh: 6420, hvac: false, powerSource: 'mains', rssi: -89, snr: 5.1 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-offline-dock', name: 'South Dock Temp (Offline)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_COLD_CHAIN_V1',
      floor_id: 'mock-dispatch-f0', zone_id: 'mock-z-dock-south', x: 860, y: 220, age: 172800, gw: 'mock-gw-logistics-dock',
      kind: 'cold', base: { temp: 12.1, hum: 58, door_open: false, compressor_state: 'idle', battery: 8, rssi: -94, snr: 2.0 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-bridge-1', name: 'Cold Storage BLE Bridge West', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-freezer-1', x: 200, y: 180, age: 25, gw: 'mock-gw-logistics-1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -73, snr: 9.0 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-bridge-2', name: 'Cold Storage BLE Bridge East', dev_eui: nextEui(),
      transport: 'lorawan', role: 'ble_bridge', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-chiller-2', x: 840, y: 600, age: 22, gw: 'mock-gw-logistics-1',
      kind: 'bridge', base: { powerSource: 'usb', rssi: -71, snr: 9.3 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-ble-puck', name: 'BLE Pharma Cold Puck #4',
      transport: 'ble', role: 'sensor', map_icon: 'thermometer', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-log-bridge-2', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 812, ble_rssi: -63, ble_sample_age: 7,
      floor_id: 'mock-cold-f0', zone_id: 'mock-z-chiller-2', x: 690, y: 520, age: 35,
      kind: 'ble_env', base: { temp: 3.4, hum: 58.0, battery: 90 },
      downlink: { kind: 'interval', interval_seconds: 180, status: 'applied', appliedAgo: 7200 },
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-trk-pallet', name: 'BLE Cold Pallet Tracker #19',
      transport: 'ble', role: 'ble_tracker', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      bridge_device_id: 'mock-log-bridge-1', ble_sensor_id: nextBle(), ble_enabled: true, ble_sequence: 509, ble_rssi: -62, ble_sample_age: 5,
      age: 24, kind: 'ble_tracker', base: { reference_rssi: -59, battery: 81 },
      sightings: [
        { bridge: 'mock-log-bridge-1', rssi: -62, age: 5 },
        { bridge: 'mock-log-bridge-2', rssi: -74, age: 8 },
      ],
    },
    {
      app: 'mock-logistics-hub', device_id: 'mock-log-unplaced', name: 'Spare Cold-Chain Probe (Unplaced)', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_COLD_CHAIN_V1',
      placed: false, age: 120, gw: 'mock-gw-logistics-1',
      kind: 'cold', base: { temp: 18.2, hum: 50, door_open: false, compressor_state: 'idle', battery: 100, rssi: -76, snr: 8.8 },
    },

    // ==================== SITE 3: mock-retail-plaza ====================
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-iaq-concourse', name: 'Concourse IAQ Monitor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-plaza-f0', zone_id: 'mock-z-concourse', x: 390, y: 270, age: 25, gw: 'mock-gw-retail-roof',
      kind: 'iaq', base: { temp: 22.8, hum: 47, co2: 720, pm25: 10.4, lux: 620, pressure: 1015.2, battery: 90, rssi: -68, snr: 10.4 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-occ-concourse', name: 'Concourse Footfall Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-plaza-f0', zone_id: 'mock-z-concourse', x: 250, y: 360, age: 30, gw: 'mock-gw-retail-roof',
      kind: 'occupancy', base: { occ: 68, peakOcc: 108, lux: 640, temp: 22.9, battery: 87, rssi: -69, snr: 10.1 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-occ-anchor', name: 'Flagship Store Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-plaza-f0', zone_id: 'mock-z-anchor-north', x: 900, y: 290, age: 35, gw: 'mock-gw-retail-roof',
      kind: 'occupancy', base: { occ: 42, peakOcc: 72, lux: 710, temp: 22.4, battery: 82, rssi: -71, snr: 9.7 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-energy-main', name: 'Main 800A Switchboard Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'energy', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-plaza-f0', zone_id: 'mock-z-utility-b0', asset_id: 'mock-asset-switchboard', x: 290, y: 620, age: 20, gw: 'mock-gw-retail-roof',
      kind: 'energy', base: { basePower: 8400, peakPower: 22800, voltage: 232.1, startKwh: 265400, hvac: true, spikes: true, powerSource: 'mains', rssi: -76, snr: 8.6 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-safety-util', name: 'Substation Safety & Water', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'shield', profile: 'MOCK_SAFETY_GUARD_V1',
      floor_id: 'mock-plaza-f0', zone_id: 'mock-z-utility-b0', x: 610, y: 620, age: 28, gw: 'mock-gw-retail-roof',
      // All safety sensors clear -> clean green Safety tab for contrast!
      kind: 'safety', base: { smoke: false, leak: false, gas: false, door_open: false, hvac_fault: false, water_lpm: 22.5, battery: 94, rssi: -75, snr: 8.8 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-iaq-food', name: 'Food Court Air Quality', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'thermometer', profile: 'MOCK_IAQ_PRO_V2',
      floor_id: 'mock-plaza-f1', zone_id: 'mock-z-foodcourt', x: 350, y: 380, age: 22, gw: 'mock-gw-retail-roof',
      // Elevated CO2 -> warning alarm!
      kind: 'iaq', base: { temp: 25.4, hum: 54, co2: 1180, pm25: 19.2, lux: 580, pressure: 1015.0, battery: 77, rssi: -64, snr: 10.9 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-occ-food', name: 'Food Court Occupancy Counter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-plaza-f1', zone_id: 'mock-z-foodcourt', x: 460, y: 510, age: 26, gw: 'mock-gw-retail-roof',
      kind: 'occupancy', base: { occ: 64, peakOcc: 88, lux: 560, temp: 25.2, battery: 85, rssi: -65, snr: 10.6 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-occ-lounge', name: 'Event Hall Occupancy', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'occupancy', profile: 'MOCK_OCCUPANCY_V1',
      floor_id: 'mock-plaza-f1', zone_id: 'mock-z-cinema', x: 760, y: 380, age: 1200, gw: 'mock-gw-retail-roof',
      // Stale (20 min old)
      kind: 'occupancy', base: { occ: 18, peakOcc: 48, lux: 300, temp: 22.6, battery: 68, rssi: -70, snr: 9.5 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-solar-pv', name: 'Galleria Roof PV Meter', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'solar', profile: 'MOCK_ENERGY_3PH_V1',
      floor_id: 'mock-plaza-f1', zone_id: 'mock-z-plant-f1', asset_id: 'mock-asset-pv-array', x: 1010, y: 290, age: 18, gw: 'mock-gw-retail-roof',
      kind: 'solar', base: { basePower: 1900, peakPower: 5200, voltage: 233.4, startKwh: 29800, startSolar: 81400, solarPeakKw: 68, powerSource: 'mains', rssi: -54, snr: 12.4 },
    },
    {
      app: 'mock-retail-plaza', device_id: 'mock-ret-unplaced', name: 'New Retail Kiosk Sensor', dev_eui: nextEui(),
      transport: 'lorawan', role: 'sensor', map_icon: 'sensor', profile: 'CAYENNE_LPP_V1',
      placed: false, age: null, gw: null,
      kind: 'none', base: {},
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Realistic Time-Series Telemetry Generator
// ─────────────────────────────────────────────────────────────────────────────

function diurnalFactor(date) {
  const h = date.getUTCHours() + date.getUTCMinutes() / 60;
  const day = date.getUTCDay();
  const weekend = day === 0 || day === 6 ? 0.35 : 1.0;
  // Bell curve peaking around 13:30 UTC (business/retail hours)
  const work = Math.max(0.08, Math.exp(-Math.pow((h - 13.5) / 4.6, 2)));
  return { work: work * weekend, solar: Math.max(0, Math.sin(((h - 6) / 13) * Math.PI)), h, weekend };
}

function radioMeta(base, rand, gw) {
  const rssi = Math.round((base.rssi ?? -75) + (rand() - 0.5) * 6);
  const snr = Number(((base.snr ?? 8.5) + (rand() - 0.5) * 1.8).toFixed(1));
  const signal_status = rssi <= -120 || snr <= -10 ? 'poor' : rssi <= -110 || snr <= -5 ? 'weak' : 'good';
  const power = base.powerSource;
  const battery = base.battery;
  const battery_status = power
    ? 'usb_powered'
    : battery == null
      ? 'not_reported'
      : battery <= 10
        ? 'critical'
        : battery <= 20
          ? 'low'
          : 'ok';
  return {
    ...(power ? { power_source: power } : {}),
    ...(battery != null ? { battery_percent: battery, battery } : {}),
    battery_status,
    ...(gw ? { gateway_id: gw, received_by_gateways: 1, rssi, snr, signal_status, spreading_factor: 7, bandwidth: 125000, frequency: 868100000 } : {}),
  };
}

function generateSeriesForDevice(dev, profile, offsets, rand) {
  if (dev.kind === 'none' || dev.age == null) return { latest: {}, history: [] };
  const history = [];
  let cumKwh = dev.base.startKwh ?? 10000;
  let cumSolar = dev.base.startSolar ?? 5000;
  let camVal = dev.base.startReading ?? 14820.5;
  let prevMs = null;

  for (let i = 0; i < offsets.length; i++) {
    const isLatest = i === offsets.length - 1;
    const at = ago(offsets[i]);
    const ms = at.getTime();
    const dtHours = prevMs ? Math.max(0.05, (ms - prevMs) / 3600000) : 0.25;
    prevMs = ms;
    const { work, solar } = diurnalFactor(at);
    const noise = () => (rand() - 0.5) * 2;
    const radio = radioMeta(dev.base, rand, dev.gw);
    const baseCommon = {
      profile_code: profile.profile_code,
      profile_version: profile.profile_version,
      payload_version: profile.payload_version,
      node_type: profile.node_type,
      ...radio,
    };

    let sample;
    if (dev.kind === 'iaq') {
      const temp = isLatest ? dev.base.temp : Number((dev.base.temp - 1.2 + work * 2.1 + noise() * 0.6).toFixed(1));
      const humidity = isLatest ? dev.base.hum : Number(Math.max(18, Math.min(92, dev.base.hum + noise() * 3.5 - work * 2)).toFixed(1));
      const co2 = isLatest ? dev.base.co2 : Math.round(Math.max(400, 430 + (dev.base.co2 - 430) * (0.25 + work * 0.95) + noise() * 45));
      const pm25 = isLatest ? dev.base.pm25 : Number(Math.max(2, dev.base.pm25 * (0.6 + work * 0.5) + noise() * 2.2).toFixed(1));
      const lux = isLatest ? dev.base.lux : Math.round(Math.max(5, dev.base.lux * (0.12 + Math.max(work, solar) * 0.95) + noise() * 25));
      const pressure = Number(((dev.base.pressure ?? 1014) + Math.sin(i / 18) * 3.5).toFixed(1));
      const voc_index = Math.round(Math.max(40, 85 + work * 75 + noise() * 15));
      sample = { ...baseCommon, temperature: temp, humidity, co2, pm25, lux, pressure, voc_index };
    } else if (dev.kind === 'energy' || dev.kind === 'solar') {
      // Inject occasional realistic abnormal spike (> mean + 2 sigma) so Energy dashboard highlights them
      const spike = dev.base.spikes && !isLatest && i % 43 === 17 ? 1.55 : 1.0;
      const power_w = isLatest
        ? Math.round(dev.base.basePower + (dev.base.peakPower - dev.base.basePower) * 0.78)
        : Math.round((dev.base.basePower + (dev.base.peakPower - dev.base.basePower) * work) * spike + noise() * 260);
      const clampedW = Math.max(200, power_w);
      cumKwh += (clampedW / 1000) * dtHours;
      const voltage = Number(((dev.base.voltage ?? 231) + noise() * 2.4).toFixed(1));
      const current = Number((clampedW / (voltage * 1.732 * 0.95)).toFixed(1));
      const power_factor = Number((0.93 + noise() * 0.03).toFixed(2));
      const extraSolar = dev.kind === 'solar'
        ? (() => {
            const genKw = (dev.base.solarPeakKw ?? 25) * solar * (0.85 + rand() * 0.25);
            cumSolar += genKw * dtHours;
            return { solar_kwh: Number(cumSolar.toFixed(2)) };
          })()
        : {};
      sample = {
        ...baseCommon,
        power_w: clampedW,
        energy_kwh: Number(cumKwh.toFixed(2)),
        ...extraSolar,
        voltage,
        current,
        power_factor,
        hvac_on: dev.base.hvac ? work > 0.2 : false,
      };
    } else if (dev.kind === 'occupancy') {
      const occupancy = isLatest
        ? dev.base.occ
        : Math.max(0, Math.round((dev.base.peakOcc ?? 30) * work + noise() * 3));
      const lux = Math.round(Math.max(10, (dev.base.lux ?? 400) * (occupancy > 0 ? 0.65 + work * 0.4 : 0.08) + noise() * 18));
      const temp = Number(((dev.base.temp ?? 22.5) + work * 1.2 + noise() * 0.4).toFixed(1));
      sample = {
        ...baseCommon,
        occupancy,
        motion: occupancy > 0,
        lux,
        light_on: occupancy > 0,
        temperature: temp,
      };
    } else if (dev.kind === 'safety') {
      const water_lpm = dev.base.water_lpm
        ? Number(Math.max(0, dev.base.water_lpm * (0.35 + work * 0.85) + noise() * 2.5).toFixed(1))
        : 0;
      sample = {
        ...baseCommon,
        smoke: isLatest ? Boolean(dev.base.smoke) : false,
        leak: isLatest ? Boolean(dev.base.leak) : false,
        gas: isLatest ? Boolean(dev.base.gas) : false,
        door_open: isLatest ? Boolean(dev.base.door_open) : rand() < 0.04,
        hvac_fault: isLatest ? Boolean(dev.base.hvac_fault) : false,
        water_lpm,
      };
    } else if (dev.kind === 'cold') {
      const temp = isLatest
        ? dev.base.temp
        : Number((dev.base.temp - (dev.base.temp > -14 && dev.base.temp < 0 ? 7.5 : 0) + noise() * 0.7).toFixed(1));
      const humidity = Number(Math.max(25, Math.min(85, dev.base.hum + noise() * 3)).toFixed(1));
      const defrost = !isLatest && i % 48 === 0;
      sample = {
        ...baseCommon,
        temperature: temp,
        humidity,
        door_open: isLatest ? Boolean(dev.base.door_open) : rand() < 0.03,
        compressor_state: defrost ? 'defrost' : dev.base.compressor_state,
      };
    } else if (dev.kind === 'espcam') {
      camVal += (0.4 + work * 1.8) * dtHours;
      const reading = Number(camVal.toFixed(1));
      sample = {
        ...baseCommon,
        cam_reading: reading,
        cam_reading_text: String(reading),
        cam_reading_ok: true,
        cam_reading_rows: 1,
        cam_locked: true,
        cam_segmented: true,
        cam_recognized: true,
        cam_streaming: false,
        cam_mask_preview: false,
      };
    } else if (dev.kind === 'bridge') {
      sample = { ...baseCommon, voltage: 5.02, temperature: Number((26.5 + noise() * 1.1).toFixed(1)) };
    } else if (dev.kind === 'ble_env') {
      const temp = isLatest ? dev.base.temp : Number((dev.base.temp + work * 0.9 + noise() * 0.4).toFixed(1));
      const hum = isLatest ? dev.base.hum : Number(Math.max(20, Math.min(85, dev.base.hum + noise() * 2.5)).toFixed(1));
      sample = {
        ...baseCommon,
        transport: 'ble',
        ble_sensor_id: dev.ble_sensor_id,
        bridge_device_id: dev.bridge_device_id,
        ble_rssi: dev.ble_rssi,
        sample_age_seconds: dev.ble_sample_age,
        ble_sequence: Math.max(1, dev.ble_sequence - (offsets.length - 1 - i)),
        temperature: temp,
        humidity: hum,
      };
    } else if (dev.kind === 'ble_tilt') {
      sample = {
        ...baseCommon,
        transport: 'ble',
        ble_sensor_id: dev.ble_sensor_id,
        bridge_device_id: dev.bridge_device_id,
        ble_rssi: dev.ble_rssi,
        sample_age_seconds: dev.ble_sample_age,
        ble_sequence: Math.max(1, dev.ble_sequence - (offsets.length - 1 - i)),
        pitch: Number((dev.base.pitch + noise() * 0.2).toFixed(1)),
        roll: Number((dev.base.roll + noise() * 0.2).toFixed(1)),
      };
    } else if (dev.kind === 'ble_tracker') {
      sample = {
        ...baseCommon,
        transport: 'ble',
        ble_sensor_id: dev.ble_sensor_id,
        bridge_device_id: dev.bridge_device_id,
        ble_rssi: dev.ble_rssi,
        sample_age_seconds: dev.ble_sample_age,
        ble_sequence: Math.max(1, dev.ble_sequence - (offsets.length - 1 - i)),
        reference_rssi: dev.base.reference_rssi ?? -59,
      };
    }

    history.push({ received_at: at, payload: sample });
  }

  return { latest: history.at(-1)?.payload ?? {}, history };
}

/** Fast batched multi-row insert into pulse.uplink_messages. */
async function batchInsertUplinks(rows, chunkSize = 400) {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const slice = rows.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    for (let j = 0; j < slice.length; j++) {
      const r = slice[j];
      const base = j * 5;
      values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5}::jsonb)`);
      params.push(r.received_at, r.application_id, r.device_id, r.received_at, JSON.stringify(r.payload));
    }
    await query(
      `INSERT INTO pulse.uplink_messages (created_at, application_id, device_id, received_at, decoded_payload) VALUES ${values.join(',')}`,
      params,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Clear Mock Data (100% isolated — preserves all real user & TTS data)
// ─────────────────────────────────────────────────────────────────────────────

export async function clearMockData() {
  await ready();
  const ttsAvailable = await hasTtsTables();
  const counts = {};

  await transaction(async () => {
    // 1. Pulse schema cleanup
    const del = async (label, sql, params = []) => {
      const rows = await query(`${sql} RETURNING 1`, params);
      counts[label] = rows.length;
    };

    await del('pulse.uplink_messages', "DELETE FROM pulse.uplink_messages WHERE application_id LIKE 'mock-%'");
    await del('pulse.ble_sightings', "DELETE FROM pulse.ble_sightings WHERE application_id LIKE 'mock-%'");
    await del('pulse.ble_downlinks', "DELETE FROM pulse.ble_downlinks WHERE application_id LIKE 'mock-%'");
    await del('pulse.alarm_rule_states', "DELETE FROM pulse.alarm_rule_states WHERE application_id LIKE 'mock-%'");
    await del('pulse.alarm_rule_overrides', "DELETE FROM pulse.alarm_rule_overrides WHERE application_id LIKE 'mock-%'");
    await del('pulse.alarm_recipients', "DELETE FROM pulse.alarm_recipients WHERE email LIKE '%@mock-helios.example'");
    await del('pulse.alarms', "DELETE FROM pulse.alarms WHERE application_id LIKE 'mock-%'");
    await del('pulse.end_device_configurations', "DELETE FROM pulse.end_device_configurations WHERE application_id LIKE 'mock-%'");
    await del('pulse.enrollment_candidates', "DELETE FROM pulse.enrollment_candidates WHERE application_id LIKE 'mock-%'");
    await del('pulse.end_devices', "DELETE FROM pulse.end_devices WHERE application_id LIKE 'mock-%'");
    await del('pulse.gateways', "DELETE FROM pulse.gateways WHERE application_id LIKE 'mock-%' OR gateway_id LIKE 'mock-gw-%'");
    await del('pulse.gateway_candidates', "DELETE FROM pulse.gateway_candidates WHERE identity LIKE 'eui:AA55FF%' OR identity LIKE 'id:mock-cand-%'");
    await del('pulse.assets', "DELETE FROM pulse.assets WHERE application_id LIKE 'mock-%'");
    await del('pulse.zones', "DELETE FROM pulse.zones WHERE application_id LIKE 'mock-%'");

    const mockPics = await query("SELECT picture_id FROM pulse.floors WHERE application_id LIKE 'mock-%' AND picture_id IS NOT NULL");
    const picIds = mockPics.map(r => r.picture_id);
    await del('pulse.floors', "DELETE FROM pulse.floors WHERE application_id LIKE 'mock-%'");
    if (picIds.length) {
      await del('pulse.pictures', 'DELETE FROM pulse.pictures WHERE id = ANY($1::uuid[])', [picIds]);
    } else {
      counts['pulse.pictures'] = 0;
    }
    await del('pulse.buildings', "DELETE FROM pulse.buildings WHERE application_id LIKE 'mock-%'");

    const mockProfiles = await query("SELECT id FROM pulse.profiles WHERE profile_id LIKE 'mock-%' AND NOT is_system");
    const profIds = mockProfiles.map(r => r.id);
    if (profIds.length) {
      await del('pulse.profile_fields', 'DELETE FROM pulse.profile_fields WHERE profile_id = ANY($1::uuid[])', [profIds]);
      await del('pulse.profile_rules', 'DELETE FROM pulse.profile_rules WHERE profile_id = ANY($1::uuid[])', [profIds]);
      await del('pulse.profile_versions', 'DELETE FROM pulse.profile_versions WHERE profile_id = ANY($1::uuid[])', [profIds]);
      await del('pulse.profiles', 'DELETE FROM pulse.profiles WHERE id = ANY($1::uuid[])', [profIds]);
    } else {
      counts['pulse.profiles'] = 0;
    }

    await del(
      'pulse.audit_events',
      "DELETE FROM pulse.audit_events WHERE application_id LIKE 'mock-%' OR actor=$1 OR details->>'mock'='true'",
      [MOCK_ACTOR],
    );

    // Restore dashboard_settings safely
    const backup = await one('SELECT setting_value FROM pulse.dashboard_settings WHERE setting_key=$1', [SETTINGS_BACKUP_KEY]);
    if (backup) {
      const snap = backup.setting_value || {};
      if (snap.had_tariff) {
        await query(
          "INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value) VALUES (now(), now(), 'tariff', $1::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()",
          [JSON.stringify(snap.prev_tariff)],
        );
      } else {
        await query("DELETE FROM pulse.dashboard_settings WHERE setting_key='tariff'");
      }
      const curCaps = await one("SELECT setting_value FROM pulse.dashboard_settings WHERE setting_key='zone_capacities'");
      const cleanedCaps = Object.fromEntries(
        Object.entries(curCaps?.setting_value || {}).filter(([k]) => !k.startsWith('mock-')),
      );
      if (Object.keys(cleanedCaps).length || snap.had_zone_capacities) {
        await query(
          "INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value) VALUES (now(), now(), 'zone_capacities', $1::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()",
          [JSON.stringify(cleanedCaps)],
        );
      } else {
        await query("DELETE FROM pulse.dashboard_settings WHERE setting_key='zone_capacities'");
      }
      await query('DELETE FROM pulse.dashboard_settings WHERE setting_key=$1', [SETTINGS_BACKUP_KEY]);
      counts['pulse.dashboard_settings_restored'] = 1;
    } else {
      // Even without backup, strip any mock-* zone capacities if present
      const curCaps = await one("SELECT setting_value FROM pulse.dashboard_settings WHERE setting_key='zone_capacities'");
      if (curCaps?.setting_value) {
        const cleaned = Object.fromEntries(Object.entries(curCaps.setting_value).filter(([k]) => !k.startsWith('mock-')));
        if (Object.keys(cleaned).length !== Object.keys(curCaps.setting_value).length) {
          await query("UPDATE pulse.dashboard_settings SET setting_value=$1::jsonb, updated_at=now() WHERE setting_key='zone_capacities'", [JSON.stringify(cleaned)]);
        }
      }
    }

    // 2. TTS Identity Server (public.*) cleanup when present
    if (ttsAvailable) {
      await del('public.end_device_locations', "DELETE FROM public.end_device_locations WHERE end_device_id IN (SELECT id FROM public.end_devices WHERE application_id LIKE 'mock-%')");
      await del('public.end_devices', "DELETE FROM public.end_devices WHERE application_id LIKE 'mock-%'");
      await del('public.gateway_antennas', "DELETE FROM public.gateway_antennas WHERE gateway_id IN (SELECT id FROM public.gateways WHERE gateway_id LIKE 'mock-gw-%')");
      await del(
        'public.attributes',
        `DELETE FROM public.attributes WHERE
          (entity_type='application' AND entity_id IN (SELECT id FROM public.applications WHERE application_id LIKE 'mock-%'))
          OR (entity_type='gateway' AND entity_id IN (SELECT id FROM public.gateways WHERE gateway_id LIKE 'mock-gw-%'))`,
      );
      await del(
        'public.memberships',
        `DELETE FROM public.memberships WHERE
          (entity_type='application' AND entity_id IN (SELECT id FROM public.applications WHERE application_id LIKE 'mock-%'))
          OR (entity_type='gateway' AND entity_id IN (SELECT id FROM public.gateways WHERE gateway_id LIKE 'mock-gw-%'))`,
      );
      await del('public.gateways', "DELETE FROM public.gateways WHERE gateway_id LIKE 'mock-gw-%'");
      await del('public.applications', "DELETE FROM public.applications WHERE application_id LIKE 'mock-%'");
    }
  });

  return counts;
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Seed Rich Mock Data
// ─────────────────────────────────────────────────────────────────────────────

export async function seedMockData() {
  await ready();
  const ttsAvailable = await hasTtsTables();

  // Idempotent: clear any previous mock data first so re-running never duplicates.
  await clearMockData();

  // Pre-render all bespoke architectural floorplan PNGs before opening DB transaction.
  const floorPlanImages = new Map();
  for (const site of SITES) {
    for (const bldg of site.buildings) {
      for (const fl of bldg.floors) {
        floorPlanImages.set(fl.floor_id, await renderFloorPlanPng(fl.plan));
      }
    }
  }

  const rand = mulberry32(20261222);
  const summary = {
    sites: 0,
    buildings: 0,
    floors: 0,
    zones: 0,
    assets: 0,
    profiles: 0,
    gateways: 0,
    gateway_candidates: 0,
    end_devices: 0,
    ble_sightings: 0,
    ble_downlinks: 0,
    enrollment_candidates: 0,
    alarms: 0,
    alarm_rule_overrides: 0,
    alarm_recipients: 0,
    uplink_messages: 0,
    audit_events: 0,
    tts_synced: ttsAvailable,
  };

  await transaction(async () => {
    // ── A. TTS accounts (for application/gateway contacts & memberships) ──
    let userAccounts = [];
    let primaryAccountId = null;
    let serverHost = 'localhost';
    if (ttsAvailable) {
      userAccounts = await query(
        `SELECT a.id, a.uid, COALESCE(u.admin, false) AS is_admin
         FROM public.accounts a
         LEFT JOIN public.users u ON u.id = a.account_id
         WHERE a.account_type = 'user' AND a.deleted_at IS NULL
         ORDER BY u.admin DESC NULLS LAST, a.created_at ASC`,
      );
      primaryAccountId = userAccounts[0]?.id ?? null;
      const sampleApp = await one('SELECT network_server_address FROM public.applications WHERE deleted_at IS NULL LIMIT 1');
      if (sampleApp?.network_server_address) serverHost = sampleApp.network_server_address;
    }

    // ── B. Sensor Profiles (load system profiles + insert 7 custom mock profiles) ──
    const profilesByCode = new Map();
    const sysRows = await query('SELECT * FROM pulse.profiles');
    for (const r of sysRows) {
      const fields = await query('SELECT * FROM pulse.profile_fields WHERE profile_id=$1', [r.id]);
      const rules = await query('SELECT * FROM pulse.profile_rules WHERE profile_id=$1', [r.id]);
      profilesByCode.set(r.profile_code, { ...r, fields, rules });
    }

    for (const def of MOCK_PROFILES) {
      const checkRes = await validateProfile(def);
      if (!checkRes.valid) throw new Error(`Invalid mock profile ${def.profile_code}: ${checkRes.errors.join('; ')}`);
      const p = checkRes.normalized;
      const profileId = `mock-${def.profile_code.replace(/^MOCK_/, '').toLowerCase().replace(/_/g, '-').slice(0, 30)}`;
      const row = await insert('profiles', {
        profile_id: profileId,
        profile_code: p.profile_code,
        profile_name: p.profile_name,
        profile_version: p.profile_version,
        node_type: p.node_type,
        description: p.description,
        capabilities: p.capabilities,
        configuration_schema: JSON.stringify(p.configuration_schema),
        payload_encoder_key: p.payload_encoder_key,
        payload_version: p.payload_version,
        f_port: p.f_port,
        uplink_interval_seconds: p.uplink_interval_seconds,
        formatter_type: p.formatters.up_formatter,
        formatter_parameter: p.formatters.up_formatter_parameter,
        icon_type: p.icon_type,
        icon_color: p.icon_color,
        status: p.status,
        enabled: p.enabled,
        is_system: false,
        schema_checksum: checkRes.schema_checksum,
        created_by: MOCK_ACTOR,
        updated_by: MOCK_ACTOR,
      });
      const insertedFields = [];
      for (const field of p.fields) {
        insertedFields.push(await insert('profile_fields', {
          ...field,
          profile_id: row.id,
          default_value: JSON.stringify(field.default_value ?? null),
        }));
      }
      const insertedRules = [];
      for (const rule of p.rules) {
        insertedRules.push(await insert('profile_rules', { ...rule, profile_id: row.id }));
      }
      // Version history snapshots (v1 + v2 for v2 profile)
      for (let v = 1; v <= p.profile_version; v++) {
        await insert('profile_versions', {
          profile_id: row.id,
          version: v,
          snapshot: JSON.stringify({ ...p, profile_version: v }),
          change_note: v === 1 ? 'Initial profile definition' : 'Added PM2.5 threshold and VOC auto-learned field',
          created_by: MOCK_ACTOR,
        });
      }
      profilesByCode.set(p.profile_code, { ...row, fields: insertedFields, rules: insertedRules });
      summary.profiles++;
    }

    // ── C. Sites, Buildings, Floors, Zones, Assets ──
    const buildingUuid = new Map();
    const floorUuid = new Map();
    const floorBuildingUuid = new Map();
    const zoneUuid = new Map();
    const zoneGeo = new Map();
    const assetUuid = new Map();
    const zoneCapacities = {};

    for (const site of SITES) {
      summary.sites++;
      if (ttsAvailable) {
        const appRow = await one(
          `INSERT INTO public.applications
            (created_at, updated_at, application_id, name, description, administrative_contact_id, technical_contact_id, network_server_address, application_server_address, join_server_address, dev_eui_counter)
           VALUES (now(), now(), $1, $2, $3, $4, $4, $5, $5, $5, 0)
           RETURNING id`,
          [site.application_id, site.name, site.description, primaryAccountId, serverHost],
        );
        for (const acc of userAccounts) {
          await query(
            `INSERT INTO public.memberships (created_at, updated_at, account_id, rights, entity_id, entity_type)
             VALUES (now(), now(), $1, $2::int[], $3, 'application')`,
            [acc.id, [55], appRow.id],
          );
        }
        for (const [k, v] of [
          ['pulse-latitude', String(site.lat)],
          ['pulse-longitude', String(site.lon)],
          ['pulse-zoom', String(site.zoom)],
        ]) {
          await query(
            `INSERT INTO public.attributes (entity_id, entity_type, key, value) VALUES ($1, 'application', $2, $3)`,
            [appRow.id, k, v],
          );
        }
      }

      for (const bldg of site.buildings) {
        const bRow = await insert('buildings', {
          application_id: site.application_id,
          building_id: bldg.building_id,
          name: bldg.name,
          footprint: JSON.stringify(bldg.footprint),
        });
        buildingUuid.set(bldg.building_id, bRow.id);
        summary.buildings++;

        for (const fl of bldg.floors) {
          const img = floorPlanImages.get(fl.floor_id);
          const pic = await insert('pictures', { data: img.data });
          const fRow = await insert('floors', {
            application_id: site.application_id,
            floor_id: fl.floor_id,
            building_id: bRow.id,
            name: fl.name,
            floor_number: fl.floor_number,
            picture_id: pic.id,
            picture_width: img.width,
            picture_height: img.height,
          });
          floorUuid.set(fl.floor_id, fRow.id);
          floorBuildingUuid.set(fl.floor_id, bRow.id);
          summary.floors++;

          for (const z of fl.zones) {
            const zRow = await insert('zones', {
              application_id: site.application_id,
              zone_id: z.zone_id,
              floor_id: fRow.id,
              name: z.name,
              geometry: JSON.stringify(z.geometry),
            });
            zoneUuid.set(z.zone_id, zRow.id);
            zoneGeo.set(zRow.id, { zone_id: z.zone_id, floor_id: fRow.id, geometry: z.geometry });
            if (z.capacity) zoneCapacities[`${site.application_id}:${z.zone_id}`] = z.capacity;
            summary.zones++;
          }

          for (const a of fl.assets) {
            const aRow = await insert('assets', {
              application_id: site.application_id,
              asset_id: a.asset_id,
              floor_id: fRow.id,
              zone_id: a.zone_id ? zoneUuid.get(a.zone_id) : null,
              name: a.name,
            });
            assetUuid.set(a.asset_id, aRow.id);
            summary.assets++;
          }
        }
      }

      for (const z of site.siteZones) {
        const zRow = await insert('zones', {
          application_id: site.application_id,
          zone_id: z.zone_id,
          floor_id: null,
          name: z.name,
          geometry: JSON.stringify(z.geometry),
        });
        zoneUuid.set(z.zone_id, zRow.id);
        zoneGeo.set(zRow.id, { zone_id: z.zone_id, floor_id: null, geometry: z.geometry });
        summary.zones++;
      }

      for (const a of site.siteAssets) {
        const aRow = await insert('assets', {
          application_id: site.application_id,
          asset_id: a.asset_id,
          floor_id: null,
          zone_id: a.zone_id ? zoneUuid.get(a.zone_id) : null,
          name: a.name,
        });
        assetUuid.set(a.asset_id, aRow.id);
        summary.assets++;
      }
    }

    // ── D. Gateways & Gateway Approval Candidates ──
    for (const gw of MOCK_GATEWAYS) {
      if (ttsAvailable) {
        const gwRow = await one(
          `INSERT INTO public.gateways
            (created_at, updated_at, gateway_eui, gateway_id, name, description, administrative_contact_id, technical_contact_id,
             gateway_server_address, auto_update, frequency_plan_id, status_public, location_public, schedule_downlink_late,
             enforce_duty_cycle, schedule_anytime_delay, update_location_from_status, supports_lrfhss, disable_packet_broker_forwarding)
           VALUES (now(), now(), $1, $2, $3, $4, $5, $5, $6, false, 'EU_863_870_TTN', true, true, false, true, 530000000, false, false, false)
           RETURNING id`,
          [gw.eui, gw.gateway_id, gw.name, 'Mock gateway for testing', primaryAccountId, serverHost],
        );
        for (const acc of userAccounts) {
          await query(
            `INSERT INTO public.memberships (created_at, updated_at, account_id, rights, entity_id, entity_type)
             VALUES (now(), now(), $1, $2::int[], $3, 'gateway')`,
            [acc.id, [55], gwRow.id],
          );
        }
        await query(
          `INSERT INTO public.gateway_antennas (created_at, updated_at, gateway_id, index, gain, latitude, longitude, altitude, accuracy, placement)
           VALUES (now(), now(), $1, 0, 3, $2, $3, $4, 5, $5)`,
          [gwRow.id, gw.lat, gw.lon, gw.alt, gw.outdoor ? 2 : 1],
        );
      }
      if (gw.app) {
        const fId = gw.floor_id ? floorUuid.get(gw.floor_id) : null;
        const bId = gw.floor_id ? floorBuildingUuid.get(gw.floor_id) : null;
        await insert('gateways', {
          gateway_id: gw.gateway_id,
          application_id: gw.app,
          building_id: bId,
          floor_id: fId,
          x: fId ? gw.x : null,
          y: fId ? gw.y : null,
        });
      }
      summary.gateways++;
    }

    const gwCandidates = [
      { identity: 'eui:AA55FF0000001001', eui: 'AA55FF0000001001', observed_gateway_id: 'eui-aa55ff0000001001', protocol: 'udp', source_ip: '10.24.8.41', reason: 'Gateway is not registered in TTS', first: 14400, last: 45, seen: 28, status: 'pending' },
      { identity: 'eui:AA55FF0000001002', eui: 'AA55FF0000001002', observed_gateway_id: 'mock-cand-station-2', protocol: 'basic_station', source_ip: '10.24.8.52', reason: 'Gateway is not registered in TTS', first: 7200, last: 110, seen: 14, status: 'pending' },
      { identity: 'id:mock-cand-no-eui', eui: null, observed_gateway_id: 'mock-cand-no-eui', protocol: 'basic_station', source_ip: '10.24.9.19', reason: 'TTS refused gateway authentication or access', first: 3600, last: 300, seen: 6, status: 'pending' },
      { identity: 'eui:AA55FF0000001004', eui: 'AA55FF0000001004', observed_gateway_id: 'mock-cand-failed', protocol: 'basic_station', source_ip: '10.24.10.88', reason: 'Gateway is not registered in TTS', first: 86400, last: 5400, seen: 9, status: 'registration_failed', gateway_id: 'mock-cand-failed', decided_by: 'admin', decided_at: ago(5300), registration_error: 'Gateway EUI already claimed by another tenant' },
      { identity: 'eui:AA55FF0000001005', eui: 'AA55FF0000001005', observed_gateway_id: 'mock-gw-hq-roof', protocol: 'udp', source_ip: '10.24.1.10', reason: 'Gateway is not registered in TTS', first: 604800, last: 590000, seen: 4, status: 'accepted', gateway_id: 'mock-gw-hq-roof', decided_by: 'admin', decided_at: ago(589000) },
      { identity: 'eui:AA55FF0000001006', eui: 'AA55FF0000001006', observed_gateway_id: 'neighbor-gw-99', protocol: 'udp', source_ip: '192.168.99.44', reason: 'Gateway is not registered in TTS', first: 259200, last: 180000, seen: 3, status: 'rejected', decided_by: 'admin', decided_at: ago(175000) },
    ];
    for (const c of gwCandidates) {
      await insert('gateway_candidates', {
        identity: c.identity,
        eui: c.eui,
        observed_gateway_id: c.observed_gateway_id,
        protocol: c.protocol,
        source_ip: c.source_ip,
        reason: c.reason,
        first_seen_at: ago(c.first),
        last_seen_at: ago(c.last),
        seen_count: c.seen,
        status: c.status,
        gateway_id: c.gateway_id ?? null,
        decided_by: c.decided_by ?? null,
        decided_at: c.decided_at ?? null,
        registration_error: c.registration_error ?? null,
      });
      summary.gateway_candidates++;
    }

    // ── E. End Devices, BLE Sightings, BLE Downlinks & Uplink Telemetry History ──
    const devices = makeDevices();
    const bridgePos = new Map();
    const deviceRowsById = new Map();
    const uplinkBuffer = [];

    // First pass: capture bridge positions for mathematically accurate tracker localization
    for (const dev of devices) {
      if (dev.role === 'ble_bridge') {
        bridgePos.set(dev.device_id, {
          bridge_device_id: dev.device_id,
          building_id: floorBuildingUuid.get(dev.floor_id) ?? null,
          floor_id: floorUuid.get(dev.floor_id) ?? null,
          x: dev.x,
          y: dev.y,
        });
      }
    }

    for (const dev of devices) {
      const profile = profilesByCode.get(dev.profile);
      if (!profile) throw new Error(`Missing profile ${dev.profile} for ${dev.device_id}`);

      const placed = dev.placed ?? true;
      let bId = dev.floor_id ? floorBuildingUuid.get(dev.floor_id) : null;
      let fId = dev.floor_id ? floorUuid.get(dev.floor_id) : null;
      let zId = dev.zone_id ? zoneUuid.get(dev.zone_id) : null;
      let aId = dev.asset_id ? assetUuid.get(dev.asset_id) : null;
      let x = fId ? dev.x : (dev.transport === 'ble' ? dev.lon ?? null : null);
      let y = fId ? dev.y : (dev.transport === 'ble' ? dev.lat ?? null : null);

      const offsets = dev.age == null ? [] : buildTimelineOffsets(dev.age);
      const { latest, history } = generateSeriesForDevice(dev, profile, offsets, rand);

      // Compute authentic multilaterated position & zone for BLE indoor trackers
      if (dev.role === 'ble_tracker' && Array.isArray(dev.sightings) && dev.sightings.length) {
        const sightingInputs = dev.sightings.map(s => {
          const b = bridgePos.get(s.bridge);
          return {
            bridge_device_id: s.bridge,
            rssi: s.rssi,
            building_id: b.building_id,
            floor_id: b.floor_id,
            x: b.x,
            y: b.y,
            age_seconds: s.age,
          };
        });
        const est = estimatePosition(sightingInputs, { txPower: dev.base.reference_rssi ?? -59 });
        if (est) {
          bId = est.building_id;
          fId = est.floor_id;
          x = est.x;
          y = est.y;
          // Find enclosing zone on that floor
          for (const [uuid, zInfo] of zoneGeo.entries()) {
            if (zInfo.floor_id === fId && pointInPolygon(x, y, zInfo.geometry)) {
              zId = uuid;
              break;
            }
          }
          latest.tracking_bridge_count = est.bridge_count;
          latest.tracking_confidence = est.confidence;
          latest.tracking_bridges = est.bridges;
          if (history.length) {
            Object.assign(history[history.length - 1].payload, {
              tracking_bridge_count: est.bridge_count,
              tracking_confidence: est.confidence,
              tracking_bridges: est.bridges,
            });
          }
        }
      }

      const lastSeenAt = dev.age == null ? null : ago(dev.age);
      const configStatus = dev.configStatus || (dev.transport === 'ble' ? 'valid' : 'applied');

      // Insert LoRaWAN devices into TTS Identity Server (public.end_devices)
      if (ttsAvailable && dev.transport === 'lorawan') {
        const ttsDev = await one(
          `INSERT INTO public.end_devices
            (created_at, updated_at, application_id, device_id, name, description, join_eui, dev_eui,
             network_server_address, application_server_address, join_server_address, activated_at, last_seen_at)
           VALUES (now(), now(), $1, $2, $3, $4, $5, $6, $7, $7, $7, $8, $9)
           RETURNING id`,
          [dev.app, dev.device_id, dev.name, 'Mock end device for testing', JOIN_EUI, dev.dev_eui, serverHost, dev.age == null ? null : ago(45 * 86400), lastSeenAt],
        );
        if (placed && !fId && dev.lon != null && dev.lat != null) {
          await query(
            `INSERT INTO public.end_device_locations (created_at, updated_at, end_device_id, service, latitude, longitude, altitude, accuracy, source)
             VALUES (now(), now(), $1, 'user', $2, $3, 0, 5, 2)`,
            [ttsDev.id, dev.lat, dev.lon],
          );
        }
      }

      // Insert into pulse.end_devices
      const dRow = await insert('end_devices', {
        application_id: dev.app,
        device_id: dev.device_id,
        dev_eui: dev.dev_eui ?? null,
        transport: dev.transport,
        role: dev.role,
        name: dev.name,
        map_icon: dev.map_icon ?? 'sensor',
        placed,
        building_id: placed ? bId : null,
        floor_id: placed ? fId : null,
        zone_id: placed ? zId : null,
        asset_id: placed ? aId : null,
        x: placed ? x : null,
        y: placed ? y : null,
        profile_id: profile.id,
        profile_version: profile.profile_version,
        capabilities: profile.capabilities,
        configuration_status: configStatus,
        configuration_checksum: profile.schema_checksum || '',
        configuration_error: dev.configError ?? null,
        configuration_updated_at: ago(3 * 86400),
        telemetry: JSON.stringify(latest),
        alarm_active: false,
        alarm_message: 'OK',
        last_seen_at: lastSeenAt,
        bridge_device_id: dev.bridge_device_id ?? null,
        ble_sensor_id: dev.ble_sensor_id ?? null,
        ble_enabled: dev.transport === 'ble' ? (dev.ble_enabled ?? true) : null,
        ble_sequence: dev.ble_sequence ?? null,
        ble_rssi: dev.ble_rssi ?? null,
        ble_sample_age: dev.ble_sample_age ?? null,
      });
      deviceRowsById.set(`${dev.app}:${dev.device_id}`, { row: dRow, dev, profile });
      summary.end_devices++;

      // Configuration assignment history
      await insert('end_device_configurations', {
        created_at: ago(30 * 86400),
        updated_at: ago(30 * 86400),
        application_id: dev.app,
        device_id: dev.device_id,
        profile_id: profile.id,
        profile_version: profile.profile_version,
        configuration_status: configStatus,
        configuration_checksum: profile.schema_checksum || '',
        source: dev.transport === 'ble' ? 'ble_discovery' : 'provisioning',
        requested_by: MOCK_ACTOR,
      });

      // BLE tracker sightings
      if (dev.role === 'ble_tracker' && Array.isArray(dev.sightings)) {
        for (const s of dev.sightings) {
          await insert('ble_sightings', {
            application_id: dev.app,
            device_id: dev.device_id,
            bridge_device_id: s.bridge,
            ble_sequence: dev.ble_sequence,
            rssi: s.rssi,
            sample_age: s.age,
            observed_at: ago((dev.age ?? 20) + s.age),
          });
          summary.ble_sightings++;
        }
      }

      // BLE downlink commands
      if (dev.downlink) {
        const dl = dev.downlink;
        await insert('ble_downlinks', {
          created_at: ago((dl.appliedAgo ?? 900) + 120),
          updated_at: ago(dl.appliedAgo ?? 300),
          application_id: dev.app,
          device_id: dev.device_id,
          bridge_device_id: dev.bridge_device_id,
          sequence: Date.now() - (dl.appliedAgo ?? 300) * 1000,
          kind: dl.kind,
          interval_seconds: dl.interval_seconds ?? null,
          message: dl.message ?? null,
          status: dl.status,
          applied_at: dl.status === 'applied' ? ago(dl.appliedAgo ?? 300) : null,
          error: dl.error ?? null,
        });
        summary.ble_downlinks++;
      }

      // Queue uplink history rows
      for (const h of history) {
        uplinkBuffer.push({ application_id: dev.app, device_id: dev.device_id, received_at: h.received_at, payload: h.payload });
      }
    }

    await batchInsertUplinks(uplinkBuffer);
    summary.uplink_messages = uplinkBuffer.length;

    // ── F. Alarms (Active, Acknowledged, Resolved), Rule States & Per-Device Overrides ──
    const alarmSpecs = [
      // Active (unacknowledged, unresolved) — mock-hq-campus
      { app: 'mock-hq-campus', dev: 'mock-hq-safety-mech', type: 'safety', source: 'profile', severity: 'critical', rule: 'SAFETY_WATER_LEAK', field: 'leak', op: '==', actual: true, msg: 'Water leak detected in monitored area', createdAgo: 420 },
      { app: 'mock-hq-campus', dev: 'mock-hq-iaq-confeast', type: 'air_quality', source: 'profile', severity: 'critical', rule: 'IAQ_CRIT_CO2', field: 'co2', op: '>', th1: 1500, actual: 1640, msg: 'Critical CO₂ concentration: 1640 ppm exceeds 1500 ppm', createdAgo: 780 },
      { app: 'mock-hq-campus', dev: 'mock-hq-dc-hot', type: 'environment', source: 'profile', severity: 'critical', rule: 'IAQ_CRIT_TEMP', field: 'temperature', op: '>', th1: 31, actual: 32.4, msg: 'Critical overheating: 32.4 °C exceeds 31 °C', createdAgo: 1200 },
      { app: 'mock-hq-campus', dev: 'mock-hq-energy-ups', type: 'energy', source: 'profile', severity: 'warning', rule: 'ENERGY_HIGH_POWER', field: 'power_w', op: '>', th1: 18000, actual: 19476, msg: 'High power demand: 19476 W exceeds 18000 W', createdAgo: 1800 },
      { app: 'mock-hq-campus', dev: 'mock-ble-lab-tilt', type: 'system', source: 'system', severity: 'warning', msg: 'Low battery level', createdAgo: 5400 },
      { app: 'mock-hq-campus', dev: 'mock-hq-weather-mast', type: 'system', source: 'system', severity: 'warning', msg: 'Poor LoRa signal quality', createdAgo: 3200 },
      { app: 'mock-hq-campus', dev: 'mock-hq-offline-pod', type: 'SYSTEM_OFFLINE', source: 'system', severity: 'warning', msg: 'Device offline', createdAgo: 129600 },
      // Acknowledged (open) — mock-hq-campus
      { app: 'mock-hq-campus', dev: 'mock-hq-iaq-lab', type: 'air_quality', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_PM25', field: 'pm25', op: '>', th1: 35, actual: 41.2, msg: 'Particulate matter PM2.5 at 41.2 µg/m³ exceeds 35 µg/m³', createdAgo: 4800, ackAgo: 2100 },

      // Active & Acknowledged — mock-logistics-hub
      { app: 'mock-logistics-hub', dev: 'mock-log-freezer-a', type: 'environment', source: 'profile', severity: 'critical', rule: 'COLD_TEMP_BREACH', field: 'temperature', op: '>', th1: -14, actual: -11.2, msg: 'Cold-chain breach: chamber at -11.2 °C exceeds -14 °C', createdAgo: 660 },
      { app: 'mock-logistics-hub', dev: 'mock-log-dock-3', type: 'safety', source: 'profile', severity: 'warning', rule: 'SAFETY_DOOR_OPEN', field: 'door_open', op: 'is_true', actual: true, msg: 'Secured door or bay left open', createdAgo: 980 },
      { app: 'mock-logistics-hub', dev: 'mock-log-offline-dock', type: 'SYSTEM_OFFLINE', source: 'system', severity: 'warning', msg: 'Device offline', createdAgo: 86400 },
      { app: 'mock-logistics-hub', dev: 'mock-log-offline-dock', type: 'system', source: 'system', severity: 'warning', msg: 'Critical battery level', createdAgo: 173000, ackAgo: 160000 },
      { app: 'mock-logistics-hub', dev: 'mock-log-airlock-env', type: 'environment', source: 'profile', severity: 'warning', rule: 'IAQ_HUMIDITY_BAND', field: 'humidity', op: 'outside', th1: 25, th2: 68, actual: 74.2, msg: 'Humidity 74.2% outside 25%–68% comfort range', createdAgo: 7400, ackAgo: 4200 },

      // Active — mock-retail-plaza
      { app: 'mock-retail-plaza', dev: 'mock-ret-iaq-food', type: 'air_quality', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_CO2', field: 'co2', op: '>', th1: 1000, actual: 1180, msg: 'CO₂ elevated: 1180 ppm exceeds 1000 ppm', createdAgo: 1500 },

      // Resolved historical alarms across all 3 sites (spanning 1d to 28d ago)
      { app: 'mock-hq-campus', dev: 'mock-hq-iaq-office', type: 'air_quality', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_CO2', field: 'co2', op: '>', th1: 1000, actual: 1140, msg: 'CO₂ elevated: 1140 ppm exceeds 1000 ppm', createdAgo: 92000, ackAgo: 90500, resAgo: 86400, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-hq-campus', dev: 'mock-hq-energy-ahu', type: 'energy', source: 'profile', severity: 'warning', rule: 'ENERGY_HIGH_POWER', field: 'power_w', op: '>', th1: 18000, actual: 19840, msg: 'High power demand: 19840 W exceeds 18000 W', createdAgo: 180000, ackAgo: 179000, resAgo: 175000, resBy: 'admin', resReason: 'Resolved by user' },
      { app: 'mock-hq-campus', dev: 'mock-hq-iaq-cafe', type: 'environment', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_TEMP', field: 'temperature', op: '>', th1: 27, actual: 28.4, msg: 'Temperature 28.4 °C exceeds 27 °C', createdAgo: 310000, resAgo: 302000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-hq-campus', dev: 'mock-hq-occ-office', type: 'occupancy', source: 'profile', severity: 'warning', rule: 'OCC_HIGH_DENSITY', field: 'occupancy', op: '>=', th1: 45, actual: 51, msg: 'Zone crowding: 51 people (limit 45)', createdAgo: 420000, resAgo: 412000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-hq-campus', dev: 'mock-hq-door-service', type: 'safety', source: 'profile', severity: 'warning', rule: 'SAFETY_DOOR_OPEN', field: 'door_open', op: 'is_true', actual: true, msg: 'Secured door or bay left open', createdAgo: 520000, ackAgo: 519000, resAgo: 518000, resBy: 'admin', resReason: 'Resolved by user' },
      { app: 'mock-hq-campus', dev: 'mock-hq-dc-hot', type: 'environment', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_TEMP', field: 'temperature', op: '>', th1: 27, actual: 29.8, msg: 'Temperature 29.8 °C exceeds 27 °C', createdAgo: 780000, resAgo: 760000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-hq-campus', dev: 'mock-hq-elev-sensor', type: 'SYSTEM_OFFLINE', source: 'system', severity: 'warning', msg: 'Device offline', createdAgo: 950000, resAgo: 910000, resBy: 'system', resReason: 'Device telemetry resumed' },
      { app: 'mock-hq-campus', dev: 'mock-hq-energy-ups', type: 'energy', source: 'profile', severity: 'critical', rule: 'ENERGY_VOLTAGE_OOB', field: 'voltage', op: 'outside', th1: 215, th2: 248, actual: 211.4, msg: 'Line voltage 211.4 V outside 215–248 V tolerance', createdAgo: 1250000, ackAgo: 1249000, resAgo: 1247000, resBy: 'admin', resReason: 'Resolved by user' },
      { app: 'mock-hq-campus', dev: 'mock-hq-safety-mech', type: 'water', source: 'profile', severity: 'warning', rule: 'SAFETY_HIGH_WATER_FLOW', field: 'water_lpm', op: '>', th1: 42, actual: 49.3, msg: 'Unusual water flow: 49.3 L/min exceeds 42 L/min', createdAgo: 1680000, resAgo: 1670000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-logistics-hub', dev: 'mock-log-freezer-b', type: 'environment', source: 'profile', severity: 'info', rule: 'COLD_DEFROST_INFO', field: 'compressor_state', op: 'contains', actual: 'defrost', msg: 'Defrost cycle active (defrost)', createdAgo: 64000, resAgo: 60400, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-logistics-hub', dev: 'mock-log-energy-comp', type: 'energy', source: 'profile', severity: 'warning', rule: 'ENERGY_HIGH_POWER', field: 'power_w', op: '>', th1: 18000, actual: 19620, msg: 'High power demand: 19620 W exceeds 18000 W', createdAgo: 280000, resAgo: 274000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-logistics-hub', dev: 'mock-log-dock-3', type: 'safety', source: 'profile', severity: 'warning', rule: 'SAFETY_DOOR_OPEN', field: 'door_open', op: 'is_true', actual: true, msg: 'Secured door or bay left open', createdAgo: 540000, ackAgo: 538000, resAgo: 535000, resBy: 'admin', resReason: 'Resolved by user' },
      { app: 'mock-retail-plaza', dev: 'mock-ret-energy-main', type: 'energy', source: 'profile', severity: 'warning', rule: 'ENERGY_HIGH_POWER', field: 'power_w', op: '>', th1: 18000, actual: 21450, msg: 'High power demand: 21450 W exceeds 18000 W', createdAgo: 112000, resAgo: 104000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-retail-plaza', dev: 'mock-ret-occ-concourse', type: 'occupancy', source: 'profile', severity: 'warning', rule: 'OCC_HIGH_DENSITY', field: 'occupancy', op: '>=', th1: 45, actual: 94, msg: 'Zone crowding: 94 people (limit 45)', createdAgo: 240000, resAgo: 228000, resBy: 'system', resReason: 'Condition cleared' },
      { app: 'mock-retail-plaza', dev: 'mock-ret-iaq-food', type: 'air_quality', source: 'profile', severity: 'warning', rule: 'IAQ_HIGH_CO2', field: 'co2', op: '>', th1: 1000, actual: 1290, msg: 'CO₂ elevated: 1290 ppm exceeds 1000 ppm', createdAgo: 380000, ackAgo: 378000, resAgo: 370000, resBy: 'system', resReason: 'Condition cleared' },
    ];

    const openAlarmsByDevice = new Map();
    for (const a of alarmSpecs) {
      const entry = deviceRowsById.get(`${a.app}:${a.dev}`);
      if (!entry) continue;
      const alarmRow = await insert('alarms', {
        created_at: ago(a.createdAgo),
        updated_at: ago(a.resAgo ?? a.ackAgo ?? a.createdAgo),
        application_id: a.app,
        device_id: a.dev,
        node_type: entry.profile.node_type,
        alarm_type: a.type,
        alarm_message: a.msg,
        source: a.source,
        severity: a.severity,
        profile_id: a.source === 'profile' ? entry.profile.id : null,
        profile_version: a.source === 'profile' ? entry.profile.profile_version : null,
        rule_code: a.rule ?? null,
        field_key: a.field ?? null,
        operator: a.op ?? null,
        threshold_value: a.th1 ?? null,
        threshold_value_2: a.th2 ?? null,
        actual_value: a.actual !== undefined ? JSON.stringify(a.actual) : null,
        telemetry: JSON.stringify(entry.row.telemetry || {}),
        acknowledged_at: a.ackAgo ? ago(a.ackAgo) : null,
        acknowledged_by: a.ackAgo ? 'admin' : null,
        resolved_at: a.resAgo ? ago(a.resAgo) : null,
        resolved_by: a.resAgo ? (a.resBy || 'system') : null,
        resolved_reason: a.resReason ?? null,
      });
      summary.alarms++;

      if (!a.resAgo) {
        const key = `${a.app}:${a.dev}`;
        (openAlarmsByDevice.get(key) || openAlarmsByDevice.set(key, []).get(key)).push(a.msg);
      }

      if (a.rule) {
        const active = !a.resAgo;
        await query(
          `INSERT INTO pulse.alarm_rule_states
            (created_at, updated_at, application_id, device_id, rule_code, is_condition_active, first_matched_at, last_triggered_at, last_cleared_at, alarm_id, occurrence_count)
           VALUES (now(), now(), $1, $2, $3, $4, $5, $5, $6, $7, $8)
           ON CONFLICT (application_id, device_id, rule_code)
           DO UPDATE SET is_condition_active=excluded.is_condition_active, last_triggered_at=GREATEST(pulse.alarm_rule_states.last_triggered_at, excluded.last_triggered_at),
             alarm_id=COALESCE(excluded.alarm_id, pulse.alarm_rule_states.alarm_id), occurrence_count=pulse.alarm_rule_states.occurrence_count + 1, updated_at=now()`,
          [a.app, a.dev, a.rule, active, ago(a.createdAgo), a.resAgo ? ago(a.resAgo) : null, active ? alarmRow.id : null, active ? 2 : 1],
        );
      }
    }

    // Sync end_devices.alarm_active & alarm_message with open unresolved alarms
    for (const [key, messages] of openAlarmsByDevice.entries()) {
      const entry = deviceRowsById.get(key);
      if (!entry) continue;
      const unique = [...new Set(messages)].join(', ');
      await query('UPDATE pulse.end_devices SET alarm_active=true, alarm_message=$2 WHERE id=$1', [entry.row.id, unique]);
    }

    // Per-device alarm rule overrides
    const overrides = [
      { app: 'mock-logistics-hub', dev: 'mock-log-chiller-1', rule: 'COLD_TEMP_BREACH', th1: 6.0, enabled: true, note: 'Chilled goods bay operates at +2 to +5 °C rather than deep freeze' },
      { app: 'mock-hq-campus', dev: 'mock-hq-dc-hot', rule: 'IAQ_HIGH_TEMP', th1: 30.0, enabled: true, note: 'Server hot aisle baseline runs warmer than office space' },
      { app: 'mock-hq-campus', dev: 'mock-hq-dc-cold', rule: 'IAQ_LOW_TEMP', th1: 15.0, enabled: true, note: 'Cold aisle supply setpoint is 18 °C' },
      { app: 'mock-hq-campus', dev: 'mock-hq-occ-office', rule: 'OCC_HIGH_DENSITY', th1: 55.0, enabled: true, note: 'Open workspace seats up to 60 engineers' },
      { app: 'mock-hq-campus', dev: 'mock-hq-iaq-soc', rule: 'IAQ_HIGH_CO2', th1: 900.0, enabled: true, note: 'Stricter ventilation target for 24/7 SOC room' },
      { app: 'mock-retail-plaza', dev: 'mock-ret-occ-concourse', rule: 'OCC_HIGH_DENSITY', th1: 110.0, enabled: true, note: 'Concourse fire capacity is 120 visitors' },
      { app: 'mock-retail-plaza', dev: 'mock-ret-energy-main', rule: 'ENERGY_HIGH_POWER', th1: 24000.0, enabled: true, note: '800A retail switchboard normal daytime peak is 22 kW' },
      { app: 'mock-hq-campus', dev: 'mock-hq-light-corridor', rule: 'OCC_AFTER_HOURS', enabled: false, note: 'Corridor security patrols trigger expected nighttime motion' },
    ];
    for (const o of overrides) {
      await insert('alarm_rule_overrides', {
        application_id: o.app,
        device_id: o.dev,
        rule_code: o.rule,
        threshold_value: o.th1 ?? null,
        threshold_value_2: o.th2 ?? null,
        enabled: o.enabled ?? null,
        note: o.note,
        updated_by: 'admin',
      });
      summary.alarm_rule_overrides++;
    }

    // Mock alert email recipients (cleaned up via @mock-helios.example)
    const mockRecipients = [
      { email: 'ops-alerts@mock-helios.example', enabled: true },
      { email: 'facilities@mock-helios.example', enabled: true },
      { email: 'night-shift@mock-helios.example', enabled: false },
    ];
    for (const r of mockRecipients) {
      await insert('alarm_recipients', r);
      summary.alarm_recipients++;
    }

    // ── G. Over-the-Air Enrollment Candidates (all statuses) ──
    const fakeKeyHash = createHash('sha256').update('mock-enrollment-key').digest('hex');
    const enrollCandidates = [
      { app: 'mock-hq-campus', dev_eui: 'A5A5EE0000000001', device_id: 'mock-join-alpha-1', status: 'pending', gw: 'mock-gw-hq-alpha-f1', rssi: -68, snr: 10.2, seen: 5, lastAgo: 90 },
      { app: 'mock-hq-campus', dev_eui: 'A5A5EE0000000002', device_id: 'mock-join-alpha-2', status: 'pending', gw: 'mock-gw-hq-roof', rssi: -84, snr: 6.5, seen: 3, lastAgo: 210 },
      { app: 'mock-hq-campus', dev_eui: 'A5A5EE0000000003', device_id: 'mock-join-waiting', status: 'awaiting_join', gw: 'mock-gw-hq-beta-dc', rssi: -79, snr: 7.8, seen: 2, lastAgo: 1800, decidedAgo: 1700 },
      { app: 'mock-hq-campus', dev_eui: 'A5A5EE0000000004', device_id: 'mock-join-failed', status: 'registration_failed', gw: 'mock-gw-hq-roof', rssi: -91, snr: 4.1, seen: 4, lastAgo: 7200, decidedAgo: 7000, error: 'Join Server rejected AppKey format during registration', ttn_check: { components: { is: 'registered', ns: 'missing', as: 'registered', js: 'missing' }, complete: false, checked_at: ago(3600).toISOString() } },
      { app: 'mock-hq-campus', dev_eui: 'A5A5EE0000000005', device_id: 'mock-join-rejected', status: 'rejected', gw: 'mock-gw-hq-roof', rssi: -112, snr: -4.5, seen: 1, lastAgo: 28800, decidedAgo: 25200 },
      { app: 'mock-hq-campus', dev_eui: deviceRowsById.get('mock-hq-campus:mock-hq-iaq-lobby').dev.dev_eui, device_id: 'mock-hq-iaq-lobby', status: 'online', gw: 'mock-gw-hq-roof', rssi: -74, snr: 9.2, seen: 1, lastAgo: 86400 * 5, decidedAgo: 86400 * 5, onlineAgo: 86400 * 5 - 120 },
      { app: 'mock-logistics-hub', dev_eui: 'A5A5EE0000000011', device_id: 'mock-join-cold-1', status: 'pending', gw: 'mock-gw-logistics-1', rssi: -75, snr: 8.8, seen: 4, lastAgo: 160 },
      { app: 'mock-logistics-hub', dev_eui: 'A5A5EE0000000012', device_id: 'mock-join-dock-2', status: 'awaiting_join', gw: 'mock-gw-logistics-dock', rssi: -64, snr: 10.5, seen: 2, lastAgo: 180, decidedAgo: 120 },
      { app: 'mock-retail-plaza', dev_eui: 'A5A5EE0000000021', device_id: 'mock-join-retail-1', status: 'pending', gw: 'mock-gw-retail-roof', rssi: -72, snr: 9.4, seen: 3, lastAgo: 300 },
    ];
    for (const ec of enrollCandidates) {
      await insert('enrollment_candidates', {
        created_at: ago(ec.lastAgo + 600),
        updated_at: ago(ec.lastAgo),
        application_id: ec.app,
        dev_eui: ec.dev_eui,
        join_eui: JOIN_EUI,
        device_id: ec.device_id,
        status: ec.status,
        verified_key_hash: fakeKeyHash,
        last_seen_at: ago(ec.lastAgo),
        seen_count: ec.seen,
        gateway_id: ec.gw,
        rssi: ec.rssi,
        snr: ec.snr,
        decided_by: ec.decidedAgo ? 'admin' : null,
        decided_at: ec.decidedAgo ? ago(ec.decidedAgo) : null,
        registration_error: ec.error ?? null,
        online_at: ec.onlineAgo ? ago(ec.onlineAgo) : null,
        ttn_check: ec.ttn_check ? JSON.stringify(ec.ttn_check) : null,
      });
      summary.enrollment_candidates++;
    }

    // ── H. Audit Events (rich realistic trail across all action categories) ──
    const auditSpecs = [
      { actor: 'admin', action: 'create_profile', target_type: 'profile', target_id: 'mock-iaq-pro-v2', app: null, agoS: 86400 * 28, details: { mock: true, profile_code: 'MOCK_IAQ_PRO_V2' } },
      { actor: 'admin', action: 'update_profile', target_type: 'profile', target_id: 'mock-iaq-pro-v2', app: null, agoS: 86400 * 21, details: { mock: true, profile_code: 'MOCK_IAQ_PRO_V2', version: 2 } },
      { actor: 'admin', action: 'create_profile', target_type: 'profile', target_id: 'mock-energy-3ph-v1', app: null, agoS: 86400 * 27, details: { mock: true, profile_code: 'MOCK_ENERGY_3PH_V1' } },
      { actor: 'admin', action: 'create_profile', target_type: 'profile', target_id: 'mock-safety-guard-v1', app: null, agoS: 86400 * 26, details: { mock: true, profile_code: 'MOCK_SAFETY_GUARD_V1' } },
      { actor: 'admin', action: 'disable_profile', target_type: 'profile', target_id: 'mock-legacy-env-v1', app: null, agoS: 86400 * 14, details: { mock: true, enabled: false } },
      { actor: 'admin', action: 'create_building', target_type: 'building', target_id: 'mock-bldg-alpha', app: 'mock-hq-campus', agoS: 86400 * 25, details: { name: 'Alpha R&D Center' } },
      { actor: 'admin', action: 'create_floor', target_type: 'floor', target_id: 'mock-alpha-f0', app: 'mock-hq-campus', agoS: 86400 * 25 - 60, details: { name: 'Ground Floor — Lobby & Offices' } },
      { actor: 'admin', action: 'create_zone', target_type: 'zone', target_id: 'mock-z-open-office', app: 'mock-hq-campus', agoS: 86400 * 25 - 120, details: { name: 'Open Workspace' } },
      { actor: 'admin', action: 'create_asset', target_type: 'asset', target_id: 'mock-asset-chiller-a', app: 'mock-hq-campus', agoS: 86400 * 24, details: { name: 'Primary Chiller Plant' } },
      { actor: 'admin', action: 'gateway_accepted', target_type: 'gateway', target_id: 'mock-gw-hq-roof', app: 'mock-hq-campus', agoS: 86400 * 23, details: { eui: 'AA55CC0000000101' } },
      { actor: 'admin', action: 'gateway_placed', target_type: 'gateway', target_id: 'mock-gw-hq-alpha-f1', app: 'mock-hq-campus', agoS: 86400 * 22, details: { floor_id: 'mock-alpha-f1' } },
      { actor: 'admin', action: 'gateway_rejected', target_type: 'gateway_candidate', target_id: 'eui:AA55FF0000001006', app: null, agoS: 175000, details: { mock: true, reason: 'Unrecognized external gateway' } },
      { actor: 'admin', action: 'bulk_import_devices', target_type: 'application', target_id: 'mock-hq-campus', app: 'mock-hq-campus', agoS: 86400 * 20, details: { imported: 18, failed: 0 } },
      { actor: 'admin', action: 'ble_bridge_enabled', target_type: 'end_device', target_id: 'mock-hq-bridge-nw', app: 'mock-hq-campus', agoS: 86400 * 18, details: {} },
      { actor: 'admin', action: 'ble_bridge_enabled', target_type: 'end_device', target_id: 'mock-hq-bridge-ne', app: 'mock-hq-campus', agoS: 86400 * 18 - 30, details: {} },
      { actor: 'ble_relay', action: 'ble_sensor_discovered', target_type: 'end_device', target_id: 'mock-ble-lab-bench', app: 'mock-hq-campus', agoS: 86400 * 17, details: { bridge_device_id: 'mock-hq-bridge-nw' } },
      { actor: 'admin', action: 'ble_sensor_registered', target_type: 'end_device', target_id: 'mock-trk-oscilloscope', app: 'mock-hq-campus', agoS: 86400 * 16, details: { bridge_device_id: 'mock-hq-bridge-nw', role: 'ble_tracker' } },
      { actor: 'admin', action: 'ble_command_queued', target_type: 'end_device', target_id: 'mock-ble-lab-bench', app: 'mock-hq-campus', agoS: 3720, details: { kind: 'interval', interval_seconds: 120, status: 'queued' } },
      { actor: 'ble_relay', action: 'ble_command_applied', target_type: 'end_device', target_id: 'mock-ble-lab-bench', app: 'mock-hq-campus', agoS: 3600, details: { kind: 'interval', bridge_device_id: 'mock-hq-bridge-nw' } },
      { actor: 'admin', action: 'ble_command_queued', target_type: 'end_device', target_id: 'mock-ble-conf-table', app: 'mock-hq-campus', agoS: 420, details: { kind: 'message', status: 'queued' } },
      { actor: 'admin', action: 'enrollment_window_opened', target_type: 'application', target_id: 'mock-hq-campus', app: 'mock-hq-campus', agoS: 3600, details: { seconds: 600 } },
      { actor: 'admin', action: 'device_enrollment_accept', target_type: 'end_device', target_id: 'mock-join-waiting', app: 'mock-hq-campus', agoS: 1700, details: { dev_eui: 'A5A5EE0000000003' } },
      { actor: 'admin', action: 'alarm_rule_override_updated', target_type: 'end_device', target_id: 'mock-log-chiller-1', app: 'mock-logistics-hub', agoS: 86400 * 12, details: { rule_code: 'COLD_TEMP_BREACH', threshold_value: 6.0 } },
      { actor: 'admin', action: 'alarm_rule_override_updated', target_type: 'end_device', target_id: 'mock-hq-dc-hot', app: 'mock-hq-campus', agoS: 86400 * 10, details: { rule_code: 'IAQ_HIGH_TEMP', threshold_value: 30.0 } },
      { actor: 'admin', action: 'alarm_acknowledged', target_type: 'alarm', target_id: 'mock-hq-iaq-lab', app: 'mock-hq-campus', agoS: 2100, details: { severity: 'warning' } },
      { actor: 'admin', action: 'alarm_resolved', target_type: 'alarm', target_id: 'mock-hq-energy-ahu', app: 'mock-hq-campus', agoS: 175000, details: { reason: 'Resolved by user' } },
      { actor: 'admin', action: 'device_profile_changed', target_type: 'end_device', target_id: 'mock-hq-fmt-pending', app: 'mock-hq-campus', agoS: 86400 * 3, details: { profile_code: 'MOCK_ENERGY_3PH_V1' } },
      { actor: 'ttn_webhook', action: 'device_auto_discovered', target_type: 'end_device', target_id: 'mock-hq-unplaced-1', app: 'mock-hq-campus', agoS: 4800, details: {} },
      { actor: 'admin', action: 'create_building', target_type: 'building', target_id: 'mock-bldg-cold', app: 'mock-logistics-hub', agoS: 86400 * 19, details: { name: 'Cold Storage Facility' } },
      { actor: 'admin', action: 'create_building', target_type: 'building', target_id: 'mock-bldg-plaza', app: 'mock-retail-plaza', agoS: 86400 * 15, details: { name: 'Meridian Galleria' } },
      { actor: 'admin', action: 'update_dashboard_settings', target_type: 'dashboard_settings', target_id: 'tariff,zone_capacities', app: null, agoS: 86400 * 7, details: { mock: true, tariff_type: 'time_of_use' } },
    ];
    for (const ev of auditSpecs) {
      await insert('audit_events', {
        created_at: ago(ev.agoS),
        actor: ev.actor,
        action: ev.action,
        target_type: ev.target_type,
        target_id: ev.target_id,
        application_id: ev.app,
        message: ev.action.replaceAll('_', ' '),
        details: JSON.stringify(ev.details),
      });
      summary.audit_events++;
    }

    // ── I. Dashboard Settings (backup real settings, enable TOU tariff + zone capacities) ──
    const existingTariff = await one("SELECT setting_value FROM pulse.dashboard_settings WHERE setting_key='tariff'");
    const existingCaps = await one("SELECT setting_value FROM pulse.dashboard_settings WHERE setting_key='zone_capacities'");
    await query(
      `INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value)
       VALUES (now(), now(), $1, $2::jsonb)
       ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()`,
      [
        SETTINGS_BACKUP_KEY,
        JSON.stringify({
          had_tariff: Boolean(existingTariff),
          prev_tariff: existingTariff?.setting_value ?? null,
          had_zone_capacities: Boolean(existingCaps),
          prev_zone_capacities: existingCaps?.setting_value ?? null,
        }),
      ],
    );

    if (!existingTariff) {
      const mockTariff = {
        currency: 'EUR',
        tariff_type: 'time_of_use',
        rate_per_kwh: 0.28,
        tou: [
          { from: '00:00', to: '07:00', rate: 0.18 },
          { from: '07:00', to: '17:00', rate: 0.34 },
          { from: '17:00', to: '21:00', rate: 0.42 },
          { from: '21:00', to: '00:00', rate: 0.22 },
        ],
      };
      await query(
        `INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value)
         VALUES (now(), now(), 'tariff', $1::jsonb)
         ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()`,
        [JSON.stringify(mockTariff)],
      );
    }

    const mergedCaps = { ...(existingCaps?.setting_value || {}), ...zoneCapacities };
    await query(
      `INSERT INTO pulse.dashboard_settings (created_at, updated_at, setting_key, setting_value)
       VALUES (now(), now(), 'zone_capacities', $1::jsonb)
       ON CONFLICT (setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=now()`,
      [JSON.stringify(mergedCaps)],
    );
  });

  return summary;
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. CLI Entry Point (`node server/mock-data.mjs seed|clear`)
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  nextEnv.loadEnvConfig(process.cwd(), true);
  const command = process.argv[2];
  if (!['seed', 'clear'].includes(command)) {
    console.error('Usage: node server/mock-data.mjs <seed|clear>');
    process.exit(1);
  }
  const started = Date.now();
  try {
    if (command === 'seed') {
      const summary = await seedMockData();
      const elapsed = ((Date.now() - started) / 1000).toFixed(2);
      console.log(`Mock data seeded in ${elapsed}s:`);
      for (const [k, v] of Object.entries(summary)) console.log(`  ${k}: ${v}`);
      console.log(`\nMock sites created: ${MOCK_APP_IDS.join(', ')}`);
      console.log('Run "npm run mock:clear" at any time to remove all mock data without touching real data.');
    } else {
      const counts = await clearMockData();
      const elapsed = ((Date.now() - started) / 1000).toFixed(2);
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      console.log(`Mock data cleared in ${elapsed}s (${total} rows removed):`);
      for (const [k, v] of Object.entries(counts)) if (v > 0) console.log(`  ${k}: ${v}`);
    }
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`Mock data ${process.argv[2] || ''} failed:`, error.message);
    process.exit(1);
  });
}
