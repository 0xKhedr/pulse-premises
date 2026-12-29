'use client';

// The premises of a site, read from The Things Stack (the application, its end
// devices and gateways) and from Pulse (buildings, floors, zones, assets and
// the Pulse part of devices and gateways), merged into one Premises value.

import { pulse, requestJson, tts } from '@/lib/api-client';
import type { TelemetryField } from './map-helpers';
import type { Asset, Building, Floor, Polygon, Premises, PremisesDevice, PremisesGateway, Site, TrackingInfo, Zone } from './types';

type Ids<K extends string> = { [key in K]?: string } | null | undefined;
type Location = { latitude?: number; longitude?: number; altitude?: number; source?: string };

export type TtsApplication = { ids: { application_id: string }; name?: string; attributes?: Record<string, string> };
export type TtsEndDevice = {
  ids: { device_id: string; dev_eui?: string; application_ids: { application_id: string } };
  name?: string;
  locations?: Record<string, Location>;
  last_seen_at?: string;
};
export type TtsGateway = { ids: { gateway_id: string; eui?: string }; name?: string; antennas?: Array<{ location?: Location } & Record<string, unknown>> };
type ConnectionStats = { connected_at?: string; disconnected_at?: string; last_status_received_at?: string; last_uplink_received_at?: string };

/** The Pulse part of an end device (GET /api/v3/pulse/applications/{id}/devices). */
export type PulseEndDevice = {
  ids: { device_id: string; dev_eui?: string; application_ids: { application_id: string } };
  transport?: string;
  role?: string;
  name?: string | null;
  map_icon?: string | null;
  placed?: boolean;
  placement?: { building_ids?: Ids<'building_id'>; floor_ids?: Ids<'floor_id'>; zone_ids?: Ids<'zone_id'>; asset_ids?: Ids<'asset_id'>; x?: number | null; y?: number | null } | null;
  profile_ids?: { profile_id: string } | null;
  profile?: { profile_code?: string; profile_name?: string; profile_version?: number; payload_version?: number; node_type?: string; capabilities?: string[]; icon_type?: string; icon_color?: string } | null;
  capabilities?: string[];
  configuration?: { status?: string | null; checksum?: string | null; error?: string | null; updated_at?: string | null };
  telemetry?: Record<string, unknown>;
  telemetry_fields?: TelemetryField[];
  display_telemetry?: TelemetryField[];
  alarm_active?: boolean;
  alarm_message?: string;
  last_seen_at?: string | null;
  connection_state?: string;
  last_seen_age_seconds?: number | null;
  stale_after_seconds?: number;
  offline_after_seconds?: number;
  ble?: { sensor_id?: string; bridge_device_ids?: { device_id?: string }; enabled?: boolean; sequence?: number | null; rssi?: number | null; sample_age_seconds?: number | null } | null;
  tracking?: TrackingInfo | null;
};
type PulseGateway = { ids: { gateway_id: string }; application_ids: { application_id: string }; placement: { building_ids?: Ids<'building_id'>; floor_ids?: Ids<'floor_id'>; x?: number | null; y?: number | null } };

const LATITUDE = 'pulse-latitude';
const LONGITUDE = 'pulse-longitude';
const ZOOM = 'pulse-zoom';
const num = (value?: string) => (value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const located = (location?: Location) => (location && Number.isFinite(location.latitude) && Number.isFinite(location.longitude) && (location.latitude !== 0 || location.longitude !== 0) ? location : null);

export function siteFrom(app: TtsApplication): Site {
  const attributes = app.attributes ?? {};
  let mapBounds: Site['mapBounds'] = null;
  try {
    const bounds = JSON.parse(attributes['pulse-map-bounds'] || 'null');
    if (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite)
      && bounds[0] >= -180 && bounds[2] <= 180 && bounds[1] >= -85 && bounds[3] <= 85
      && bounds[0] < bounds[2] && bounds[1] < bounds[3]) mapBounds = bounds as NonNullable<Site['mapBounds']>;
  } catch { /* An invalid optional map restriction leaves the normal site view available. */ }
  return {
    id: app.ids.application_id,
    name: app.name || app.ids.application_id,
    latitude: num(attributes[LATITUDE]),
    longitude: num(attributes[LONGITUDE]),
    zoom: num(attributes[ZOOM]),
    mapBounds,
    attributes,
  };
}

/** Flattens a Pulse end device (merged with its TTS end device, when there is one) for the premises pages. */
export function deviceFrom(siteId: string, part: PulseEndDevice | null, registered: TtsEndDevice | null): PremisesDevice & { registered: boolean } {
  const ids = part?.ids ?? registered!.ids;
  const placement = part?.placed ? part.placement : null;
  const floorId = placement?.floor_ids?.floor_id ?? null;
  const location = located(registered?.locations?.user);
  const onSite = !!placement && !floorId;
  return {
    device_id: ids.device_id,
    dev_eui: ids.dev_eui ?? registered?.ids.dev_eui ?? null,
    label: registered?.name || part?.name || ids.device_id,
    registered: !!registered,
    transport: part?.transport ?? 'lorawan',
    role: part?.role ?? 'sensor',
    tracking: part?.tracking ?? null,
    map_icon: part?.map_icon ?? null,
    node_type: part?.profile?.node_type ?? null,
    icon_type: part?.profile?.icon_type ?? null,
    profile: part?.profile ?? null,
    profile_name: part?.profile?.profile_name ?? null,
    profile_code: part?.profile?.profile_code ?? null,
    profile_version: part?.profile?.profile_version ?? null,
    payload_version: part?.profile?.payload_version ?? null,
    configuration_status: part?.configuration?.status ?? null,
    capabilities: part?.capabilities ?? [],
    telemetry: part?.telemetry ?? null,
    telemetry_fields: part?.telemetry_fields ?? [],
    display_telemetry: part?.display_telemetry ?? [],
    alarm_active: part?.alarm_active ?? false,
    alarm_message: part?.alarm_message ?? null,
    last_seen_at: part?.last_seen_at ?? registered?.last_seen_at ?? null,
    connection_state: part?.connection_state ?? 'never_connected',
    stale_after_seconds: part?.stale_after_seconds ?? null,
    offline_after_seconds: part?.offline_after_seconds ?? null,
    commissioned: !!part?.placed,
    site_id: placement ? siteId : null,
    building_id: placement?.building_ids?.building_id ?? null,
    floor_id: floorId,
    zone_id: placement?.zone_ids?.zone_id ?? null,
    asset_id: placement?.asset_ids?.asset_id ?? null,
    // On the site map a TTS device's position is its user location; Pulse keeps
    // site-map positions only for devices TTS does not know (BLE sensors).
    x: onSite && registered ? (location?.longitude ?? null) : (placement?.x ?? null),
    y: onSite && registered ? (location?.latitude ?? null) : (placement?.y ?? null),
  };
}

function gatewayStatus(stats?: ConnectionStats): { status: string; last_seen: string | null } {
  const last_seen = stats?.last_status_received_at || stats?.last_uplink_received_at || stats?.connected_at || null;
  if (!stats) return { status: 'unknown', last_seen };
  const online = Boolean(
    stats.connected_at && (!stats.disconnected_at || Date.parse(stats.connected_at) > Date.parse(stats.disconnected_at)),
  );
  return { status: online ? 'online' : 'offline', last_seen };
}

/** Connection stats of many gateways, keyed by gateway ID (empty when the Gateway Server cannot say). */
export async function gatewayStats(gatewayIds: string[]): Promise<Record<string, ConnectionStats>> {
  if (!gatewayIds.length) return {};
  try {
    const result = await requestJson<{ entries?: Record<string, ConnectionStats> }>(tts('gs', 'gateways', 'connection', 'stats'), {
      method: 'POST',
      json: { gateway_ids: gatewayIds.map(gateway_id => ({ gateway_id })), field_mask: { paths: ['connected_at', 'disconnected_at', 'last_status_received_at', 'last_uplink_received_at'] } },
    });
    return result.entries ?? {};
  } catch {
    return {};
  }
}

/** All TTS end devices of an application (the IS registry). */
export async function listTtsDevices(siteId: string, fields = 'name,locations,last_seen_at'): Promise<TtsEndDevice[]> {
  const data = await requestJson<{ end_devices?: TtsEndDevice[] }>(`${tts('applications', siteId, 'devices')}?field_mask=${fields}&limit=1000`);
  return data.end_devices ?? [];
}

/** The Pulse part of every device of a site. */
export async function listPulseDevices(siteId: string, surface = 'floor'): Promise<PulseEndDevice[]> {
  const data = await requestJson<{ end_devices?: PulseEndDevice[] }>(`${pulse('applications', siteId, 'devices')}?surface=${surface}`);
  return data.end_devices ?? [];
}

/** Every device of a site: TTS end devices merged with their Pulse part, plus Pulse-only (BLE) devices. */
export async function listSiteDevices(siteId: string, surface = 'floor') {
  const [registered, parts] = await Promise.all([listTtsDevices(siteId), listPulseDevices(siteId, surface)]);
  const byId = new Map(parts.map(part => [part.ids.device_id, part]));
  const devices = registered.map(device => deviceFrom(siteId, byId.get(device.ids.device_id) ?? null, device));
  const known = new Set(registered.map(device => device.ids.device_id));
  for (const part of parts) if (!known.has(part.ids.device_id)) devices.push(deviceFrom(siteId, part, null));
  return devices.sort((a, b) => String(a.label).localeCompare(String(b.label)));
}

export async function loadPremises(siteId: string, surface = 'floor'): Promise<Premises> {
  const app = (path: string) => pulse('applications', siteId, path);
  const [application, devices, buildings, floors, zones, assets, placedGateways, gateways] = await Promise.all([
    requestJson<TtsApplication>(`${tts('applications', siteId)}?field_mask=name,attributes`),
    listSiteDevices(siteId, surface),
    requestJson<{ buildings?: Array<{ ids: { building_id: string }; name: string; footprint?: Polygon | null }> }>(app('buildings')),
    requestJson<{ floors?: Array<{ ids: { floor_id: string }; building_ids?: Ids<'building_id'>; name: string; floor_number?: string | null; picture?: { sizes?: Record<string, string> } | null; picture_width?: number | null; picture_height?: number | null }> }>(app('floors')),
    requestJson<{ zones?: Array<{ ids: { zone_id: string }; floor_ids?: Ids<'floor_id'>; name: string; geometry?: Polygon | null }> }>(app('zones')),
    requestJson<{ assets?: Array<{ ids: { asset_id: string }; floor_ids?: Ids<'floor_id'>; zone_ids?: Ids<'zone_id'>; name: string }> }>(app('assets')),
    requestJson<{ gateways?: PulseGateway[] }>(app('gateways')),
    requestJson<{ gateways?: TtsGateway[] }>(`${tts('gateways')}?field_mask=name,antennas&limit=1000`).catch(() => ({ gateways: [] as TtsGateway[] })),
  ]);
  const site = siteFrom(application);
  const placed = new Map((placedGateways.gateways ?? []).map(gateway => [gateway.ids.gateway_id, gateway]));
  const stats = await gatewayStats((gateways.gateways ?? []).map(gateway => gateway.ids.gateway_id));
  const allGateways: PremisesGateway[] = (gateways.gateways ?? []).map(gateway => {
    const id = gateway.ids.gateway_id;
    const placement = placed.get(id)?.placement;
    const floorId = placement?.floor_ids?.floor_id ?? null;
    const location = located(gateway.antennas?.[0]?.location);
    return {
      id,
      gateway_id: id,
      name: gateway.name || id,
      ...gatewayStatus(stats[id]),
      site_id: placement ? siteId : null,
      building_id: placement?.building_ids?.building_id ?? null,
      floor_id: floorId,
      x: floorId ? (placement?.x ?? null) : (location?.longitude ?? null),
      y: floorId ? (placement?.y ?? null) : (location?.latitude ?? null),
    };
  });
  return {
    site,
    buildings: (buildings.buildings ?? []).map((b): Building => ({ id: b.ids.building_id, site_id: siteId, name: b.name, footprint: b.footprint ?? null })),
    floors: (floors.floors ?? []).map(
      (f): Floor => ({
        id: f.ids.floor_id,
        building_id: f.building_ids?.building_id ?? '',
        name: f.name,
        floor_number: f.floor_number ?? null,
        image_path: f.picture?.sizes?.['0'] ?? null,
        image_width: f.picture_width ?? null,
        image_height: f.picture_height ?? null,
      }),
    ),
    zones: (zones.zones ?? []).map((z): Zone => ({ id: z.ids.zone_id, floor_id: z.floor_ids?.floor_id ?? null, site_id: z.floor_ids ? null : siteId, name: z.name, geometry: z.geometry ?? null })),
    assets: (assets.assets ?? []).map(
      (a): Asset => ({ id: a.ids.asset_id, name: a.name, floor_id: a.floor_ids?.floor_id ?? null, zone_id: a.zone_ids?.zone_id ?? null, site_id: a.floor_ids || a.zone_ids ? null : siteId }),
    ),
    devices: devices.filter(device => device.commissioned),
    unplaced_devices: devices.filter(device => !device.commissioned),
    gateways: allGateways.filter(gateway => gateway.site_id),
    unplaced_gateways: allGateways.filter(gateway => !gateway.site_id),
  };
}

// ───────── Changes ─────────

/** Where on the site something belongs: the site itself, or a floor, zone or asset. */
export type Place = { floor_id?: string | null; zone_id?: string | null; asset_id?: string | null };

const placementMessage = (place: Place) => ({
  ...(place.floor_id ? { floor_ids: { floor_id: place.floor_id } } : {}),
  ...(place.zone_id ? { zone_ids: { zone_id: place.zone_id } } : {}),
  ...(place.asset_id ? { asset_ids: { asset_id: place.asset_id } } : {}),
});

/** Changes the site's map view (TTS application attributes). */
export async function saveSiteView(site: Site, view: { latitude: number; longitude: number; zoom: number }) {
  if (site.mapBounds) throw new Error('This site map is locked to its campus.');
  const attributes = { ...(site.attributes ?? {}), [LATITUDE]: String(view.latitude), [LONGITUDE]: String(view.longitude), [ZOOM]: String(view.zoom) };
  await requestJson(tts('applications', site.id), { method: 'PUT', json: { application: { ids: { application_id: site.id }, attributes }, field_mask: { paths: ['attributes'] } } });
}

export async function renameSite(siteId: string, name: string) {
  await requestJson(tts('applications', siteId), { method: 'PUT', json: { application: { ids: { application_id: siteId }, name }, field_mask: { paths: ['name'] } } });
}

/** Creates a site: a TTS application owned by the user. */
export async function createSite(userId: string, applicationId: string, name: string) {
  await requestJson(tts('users', userId, 'applications'), { method: 'POST', json: { application: { ids: { application_id: applicationId }, name } } });
}

/**
 * Places a device on the site. onFloor: the place is on a floor plan, where
 * point is in pixels (kept by Pulse). On the site map point is x = longitude,
 * y = latitude, kept as the TTS device's user location (Pulse keeps it only for
 * devices TTS does not know, such as BLE sensors). point undefined leaves the
 * position as it is; null removes the pin.
 */
export async function placeDevice(siteId: string, device: PremisesDevice & { registered?: boolean }, place: Place, onFloor: boolean, point?: { x: number; y: number } | null) {
  const inPulse = onFloor || !device.registered;
  await requestJson(pulse('applications', siteId, 'devices', device.device_id), {
    method: 'PUT',
    json: { end_device: { placement: { ...placementMessage(place), ...(inPulse && point ? point : {}) } }, field_mask: { paths: ['placement'] } },
  });
  if (!inPulse && point !== undefined) await setDeviceLocation(siteId, device.device_id, point ? { latitude: point.y, longitude: point.x } : null);
}

/** Sets or clears the TTS end device's user location, keeping its other locations. */
export async function setDeviceLocation(siteId: string, deviceId: string, location: { latitude: number; longitude: number } | null) {
  const path = tts('applications', siteId, 'devices', deviceId);
  const current = await requestJson<TtsEndDevice>(`${path}?field_mask=locations`);
  const locations = { ...(current.locations ?? {}) };
  if (location) locations.user = { ...location, altitude: locations.user?.altitude ?? 0, source: 'SOURCE_REGISTRY' };
  else delete locations.user;
  await requestJson(path, { method: 'PUT', json: { end_device: { ids: current.ids, locations }, field_mask: { paths: ['locations'] } } });
}

export async function unplaceDevice(siteId: string, deviceId: string) {
  await requestJson(pulse('applications', siteId, 'devices', deviceId), { method: 'PUT', json: { end_device: { placement: null }, field_mask: { paths: ['placement'] } } });
}

/** Places a gateway on a floor at x/y pixels, or on the site map at its TTS antenna location. */
export async function placeGateway(siteId: string, gatewayId: string, floorId: string | null, point?: { x: number; y: number } | null) {
  await requestJson(pulse('applications', siteId, 'gateways', gatewayId), {
    method: 'PUT',
    json: { gateway: { placement: { ...(floorId ? { floor_ids: { floor_id: floorId }, ...(point ?? {}) } : {}) } }, field_mask: { paths: ['placement'] } },
  });
  if (!floorId && point) {
    const path = tts('gateways', gatewayId);
    const current = await requestJson<TtsGateway>(`${path}?field_mask=antennas`);
    const [first = {}, ...rest] = current.antennas ?? [];
    const location = { latitude: point.y, longitude: point.x, altitude: first.location?.altitude ?? 0, source: 'SOURCE_REGISTRY' };
    await requestJson(path, { method: 'PUT', json: { gateway: { ids: { gateway_id: gatewayId }, antennas: [{ ...first, location }, ...rest] }, field_mask: { paths: ['antennas'] } } });
  }
}

export async function unplaceGateway(siteId: string, gatewayId: string) {
  await requestJson(pulse('applications', siteId, 'gateways', gatewayId), { method: 'DELETE' });
}

export type EntityKind = 'building' | 'floor' | 'zone' | 'asset';
type EntityFields = { name?: string; floor_number?: string | null; footprint?: Polygon | null; geometry?: Polygon | null; building_id?: string; floor_id?: string | null; zone_id?: string | null };

function entityMessage(fields: EntityFields) {
  const message: Record<string, unknown> = {};
  const paths: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const path = key.endsWith('_id') ? `${key}s` : key;
    message[path] = key.endsWith('_id') ? (value ? { [key]: value } : null) : value;
    paths.push(path);
  }
  return { message, paths };
}

/** Creates a building, floor, zone or asset; returns its ID. */
export async function createEntity(siteId: string, kind: EntityKind, fields: EntityFields): Promise<string> {
  const { message } = entityMessage(fields);
  const created = await requestJson<{ ids: Record<string, string> }>(pulse('applications', siteId, `${kind}s`), { method: 'POST', json: { [kind]: message } });
  return created.ids[`${kind}_id`];
}

/** Updates the given fields of a building, floor, zone or asset. */
export async function updateEntity(siteId: string, kind: EntityKind, id: string, fields: EntityFields) {
  const { message, paths } = entityMessage(fields);
  await requestJson(pulse('applications', siteId, `${kind}s`, id), { method: 'PUT', json: { [kind]: message, field_mask: { paths } } });
}

export async function deleteEntity(siteId: string, kind: EntityKind, id: string) {
  await requestJson(pulse('applications', siteId, `${kind}s`, id), { method: 'DELETE' });
}

/** Uploads a floor plan image (stored by Pulse as PNG). */
export async function uploadFloorPlan(siteId: string, floorId: string, file: File) {
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('Could not read the image'));
    reader.readAsDataURL(file);
  });
  await requestJson(pulse('applications', siteId, 'floors', floorId), { method: 'PUT', json: { floor: { picture: { embedded: { mime_type: file.type, data } } }, field_mask: { paths: ['picture'] } } });
}

/** Device page links. */
export const deviceHref = (siteId: string, deviceId: string) => `/sites/${encodeURIComponent(siteId)}/devices/${encodeURIComponent(deviceId)}`;
export const buildingHref = (siteId: string, buildingId: string) => `/sites/${encodeURIComponent(siteId)}/buildings/${encodeURIComponent(buildingId)}`;
export const assetHref = (siteId: string, assetId: string) => `/sites/${encodeURIComponent(siteId)}/assets/${encodeURIComponent(assetId)}`;
