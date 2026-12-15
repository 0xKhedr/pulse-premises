import type { FloorDevice, FloorGateway } from './map-helpers';

/** A GeoJSON polygon: lon/lat on a site map, image pixels (y down) on a floor plan. */
export type Polygon = { type: 'Polygon'; coordinates: number[][][] };

/** A site is a TTS application; its map view is kept in the application's attributes. */
export type Site = {
  id: string;
  name: string;
  latitude?: number | null;
  longitude?: number | null;
  zoom?: number | null;
  /** GPS map bounds [west, south, east, north]; keeps navigation inside the site. */
  mapBounds?: [number, number, number, number] | null;
  attributes?: Record<string, string>;
};
export type Building = { id: string; site_id: string; name: string; footprint?: Polygon | null };
export type Floor = {
  id: string;
  building_id: string;
  name: string;
  floor_number?: string | null;
  image_path?: string | null;
  image_width?: number | null;
  image_height?: number | null;
};
/** site_id is set when the zone is drawn on the site map (no floor). */
export type Zone = { id: string; site_id?: string | null; floor_id?: string | null; name: string; geometry?: Polygon | null };
/** site_id is set when the asset is directly on the site (no floor or zone). */
export type Asset = { id: string; name: string; site_id?: string | null; floor_id?: string | null; zone_id?: string | null };

/**
 * A device as the premises pages show it: the TTS end device merged with its
 * Pulse part. On the site map x/y are longitude/latitude (TTS locations.user);
 * on a floor they are floor plan pixels.
 */
export type TrackingInfo = {
  bridge_count: number;
  confidence: string;
  bridges: Array<{ bridge_device_id: string; rssi: number }>;
};

export type PremisesDevice = FloorDevice & {
  site_id?: string | null;
  building_id?: string | null;
  zone_id?: string | null;
  asset_id?: string | null;
  commissioned?: boolean;
  transport?: string | null;
  role?: string | null;
  tracking?: TrackingInfo | null;
};
/** A gateway placed on the site; id is its gateway_id. On the site map x/y come from the TTS antenna location. */
export type PremisesGateway = FloorGateway & { site_id?: string | null; building_id?: string | null; floor_id?: string | null };

export type Premises = {
  site: Site;
  buildings: Building[];
  floors: Floor[];
  zones: Zone[];
  assets: Asset[];
  devices: PremisesDevice[];
  gateways: PremisesGateway[];
  unplaced_devices: PremisesDevice[];
  unplaced_gateways: PremisesGateway[];
};

export type NodeKind = 'site' | 'building' | 'floor' | 'zone' | 'asset' | 'device' | 'gateway';
export type Selection = { kind: NodeKind; id: string } | null;

/** What the map shows: the site's GPS map, or one floor plan. */
export type MapView = { kind: 'site' } | { kind: 'floor'; floorId: string };

export const sameSelection = (a: Selection, b: Selection) => !!a && !!b && a.kind === b.kind && String(a.id) === String(b.id);

/** Floors of a building, highest first (the order of a floor stack). */
export function floorStack(premises: Premises, buildingId: string): Floor[] {
  const level = (floor: Floor) => Number.parseFloat(floor.floor_number ?? '') || 0;
  return premises.floors.filter(floor => floor.building_id === buildingId).sort((a, b) => level(b) - level(a) || a.name.localeCompare(b.name));
}

/** The map an item is drawn on: its floor if it has one, otherwise the site map. */
export function mapOf(item: { floor_id?: string | null }): MapView {
  return item.floor_id ? { kind: 'floor', floorId: item.floor_id } : { kind: 'site' };
}

/** Where an asset sits, resolved to a floor (or the site map). */
export function assetFloorId(premises: Premises, asset: Asset): string | null {
  if (asset.floor_id) return asset.floor_id;
  if (asset.zone_id) return premises.zones.find(zone => zone.id === asset.zone_id)?.floor_id ?? null;
  return null;
}

export type Coordinate = [number, number];

/** Ray-casting point-in-polygon test in whatever frame both use. */
export function pointInPolygon([x, y]: Coordinate, polygon?: Polygon | null): boolean {
  const ring = polygon?.coordinates?.[0];
  if (!ring || ring.length < 4) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
