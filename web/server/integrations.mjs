import { env, flag } from './config.mjs';
import { ApiError, check } from './errors.mjs';
import { devicePath, enc, isNotFound, tts, TtsError } from './tts.mjs';

// Multi-component TTS operations that Pulse performs for the signed-in user
// (registering a device it provisions, setting the formatter of its profile),
// and the optional ThingsBoard mirror.

const lorawan = () => ({
  lorawan_version: env('LORAWAN_VERSION', 'MAC_V1_0_3'),
  lorawan_phy_version: env('LORAWAN_PHY_VERSION', 'PHY_V1_0_3_REV_A'),
  frequency_plan_id: env('LORAWAN_FREQUENCY_PLAN_ID', 'EU_863_870_TTN'),
  supports_join: true,
});

/** The server addresses an application's devices use (the application's own). */
async function addresses(session, applicationId) {
  const application = await tts(session, 'GET', `/api/v3/applications/${enc(applicationId)}?field_mask=network_server_address,application_server_address,join_server_address`);
  return {
    network_server_address: application.network_server_address,
    application_server_address: application.application_server_address,
    join_server_address: application.join_server_address,
  };
}

/** Registers an OTAA device in the IS, JS, NS and AS of TTS (like the Console does). */
export async function registerDevice(session, applicationId, device, profile) {
  const ids = { device_id: device.device_id, dev_eui: device.dev_eui, join_eui: device.join_eui, application_ids: { application_id: applicationId } };
  const servers = Object.fromEntries(Object.entries(await addresses(session, applicationId)).filter(([, value]) => value));
  const settings = lorawan();
  try {
    await tts(session, 'POST', `/api/v3/applications/${enc(applicationId)}/devices`, { end_device: { ids, name: device.name || device.device_id, ...servers }, field_mask: { paths: ['name', ...Object.keys(servers)] } });
  } catch (error) {
    if (!(error instanceof TtsError && error.status === 409)) throw error;
    const existing = await tts(session, 'GET', `${devicePath(applicationId, device.device_id)}?field_mask=ids`);
    check(existing.ids?.dev_eui?.toUpperCase() === device.dev_eui.toUpperCase(), 'A TTS device with this ID has another DevEUI', 'already_exists', 'device_exists');
  }
  await tts(session, 'PUT', devicePath(applicationId, device.device_id, 'js'), { end_device: { ids, network_server_address: servers.network_server_address, application_server_address: servers.application_server_address, root_keys: { app_key: { key: device.app_key } } }, field_mask: { paths: ['network_server_address', 'application_server_address', 'root_keys.app_key.key'] } });
  await tts(session, 'PUT', devicePath(applicationId, device.device_id, 'ns'), { end_device: { ids, ...settings }, field_mask: { paths: Object.keys(settings) } });
  await tts(session, 'PUT', devicePath(applicationId, device.device_id, 'as'), { end_device: { ids }, field_mask: { paths: [] } });
  if (profile) await setFormatter(session, applicationId, device.device_id, profile);
}

/** Sets the device's uplink formatter in the TTS Application Server from its profile. */
export function setFormatter(session, applicationId, deviceId, profile) {
  return tts(session, 'PUT', devicePath(applicationId, deviceId, 'as'), {
    end_device: { ids: { device_id: deviceId, application_ids: { application_id: applicationId } }, formatters: { up_formatter: profile.formatter_type, up_formatter_parameter: profile.formatter_type === 'FORMATTER_JAVASCRIPT' ? profile.formatter_parameter : '' } },
    field_mask: { paths: ['formatters.up_formatter', 'formatters.up_formatter_parameter'] },
  });
}

/** Which TTS components hold the device, for enrollment checks. */
export async function inspectDevice(session, applicationId, deviceId, devEui) {
  const components = {};
  let session_started_at = null;
  for (const component of ['is', 'ns', 'as', 'js']) {
    try {
      const row = await tts(session, 'GET', `${devicePath(applicationId, deviceId, component === 'is' ? '' : component)}?field_mask=${component === 'ns' ? 'ids,session.started_at' : 'ids'}`);
      check(!row.ids?.dev_eui || row.ids.dev_eui.toUpperCase() === devEui.toUpperCase(), 'The TTS device has another DevEUI', 'failed_precondition', 'identity_mismatch');
      components[component] = 'registered';
      if (component === 'ns') session_started_at = row.session?.started_at || null;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      components[component] = 'missing';
    }
  }
  return { components, complete: Object.values(components).every(value => value === 'registered'), session_started_at };
}

/** Removes a device from every TTS component (missing parts are fine). */
export async function deleteDevice(session, applicationId, deviceId) {
  for (const component of ['as', 'ns', 'js', '']) {
    try { await tts(session, 'DELETE', devicePath(applicationId, deviceId, component)); } catch (error) { if (!isNotFound(error)) throw error; }
  }
}

// --- ThingsBoard (optional mirror of devices and telemetry) ---
const tbKey = Symbol.for('pulse.thingsboard.token');
const tbUrl = () => env('THINGSBOARD_URL', 'http://localhost:8080').replace(/\/$/, '');
async function tbToken(force = false) {
  const cached = globalThis[tbKey];
  if (!force && cached?.expires > Date.now()) return cached.token;
  const response = await fetch(`${tbUrl()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: env('TB_USERNAME', 'tenant@thingsboard.org'), password: env('TB_PASSWORD', 'tenant') }), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new ApiError('unavailable', 'thingsboard_unavailable', `ThingsBoard returned HTTP ${response.status}`);
  const { token } = await response.json();
  globalThis[tbKey] = { token, expires: Date.now() + 7200000 };
  return token;
}
async function tbRequest(method, path, body, retry = true) {
  const token = await tbToken(!retry);
  const response = await fetch(`${tbUrl()}${path}`, { method, headers: { 'X-Authorization': `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (response.status === 401 && retry) return tbRequest(method, path, body, false);
  if (response.status === 404) return null;
  if (!response.ok) throw new ApiError('unavailable', 'thingsboard_unavailable', `ThingsBoard returned HTTP ${response.status}`);
  return response.status === 204 ? {} : response.json().catch(() => ({}));
}
/** Mirrors a device (and optionally a telemetry sample) to ThingsBoard when enabled. */
export async function syncThingsBoard(device, telemetry, profile, place = {}) {
  if (!flag('THINGSBOARD_ENABLED')) return false;
  let remote = await tbRequest('GET', `/api/tenant/devices?deviceName=${enc(device.device_id)}`);
  if (!remote) remote = await tbRequest('POST', '/api/device', { name: device.device_id, type: profile?.tb_device_profile_name || profile?.node_type || 'default', label: device.name });
  const id = remote?.id?.id;
  if (!id) return false;
  await tbRequest('POST', `/api/plugins/telemetry/DEVICE/${enc(id)}/SERVER_SCOPE`, { device_id: device.device_id, application_id: device.application_id, ...place, profile_code: profile?.profile_code, profile_version: profile?.profile_version });
  if (telemetry) await tbRequest('POST', `/api/plugins/telemetry/DEVICE/${enc(id)}/timeseries/ANY`, telemetry);
  return true;
}
