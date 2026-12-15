'use client';

// One OpenLayers map for the Premises editor and Monitor. It draws either the
// site's GPS map (OSM, lon/lat) or one floor plan (static image, pixel
// coordinates with y pointing down in the database). Callers always see
// coordinates in the database frame; the y-flip for floor plans lives here.

import { useEffect, useRef } from 'react';
import OlMap from 'ol/Map';
import View from 'ol/View';
import Feature from 'ol/Feature';
import Collection from 'ol/Collection';
import TileLayer from 'ol/layer/Tile';
import ImageLayer from 'ol/layer/Image';
import VectorLayer from 'ol/layer/Vector';
import OSM from 'ol/source/OSM';
import Static from 'ol/source/ImageStatic';
import VectorSource from 'ol/source/Vector';
import Projection from 'ol/proj/Projection';
import { fromLonLat, toLonLat, transformExtent } from 'ol/proj';
import { createEmpty, extend, getCenter, isEmpty, type Extent } from 'ol/extent';
import OlPoint from 'ol/geom/Point';
import OlPolygon from 'ol/geom/Polygon';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text } from 'ol/style';
import Draw from 'ol/interaction/Draw';
import Translate from 'ol/interaction/Translate';
import type { FeatureLike } from 'ol/Feature';
import { resolveDeviceState } from './map-helpers';
import type { Building, Coordinate, Floor, MapView, Polygon, PremisesDevice, PremisesGateway, Selection, Site, Zone } from './types';

export type SiteViewState = { latitude: number; longitude: number; zoom: number };

export type PremisesMapProps = {
  view: MapView;
  site: Site;
  floor?: Floor | null;
  buildings?: Building[];
  zones: Zone[];
  devices: PremisesDevice[];
  gateways: PremisesGateway[];
  selection: Selection;
  onSelect: (selection: Selection) => void;
  /** Lets devices and gateways be dragged to a new position. */
  editable?: boolean;
  /** While set, clicks draw a polygon for this building footprint or zone. */
  draw?: { kind: 'building' | 'zone'; id: string } | null;
  onDrawEnd?: (polygon: Polygon) => void;
  onMove?: (kind: 'device' | 'gateway', id: string, coordinate: Coordinate) => void;
  /** Something dragged from a list was dropped on the map (dataTransfer text). */
  onDrop?: (data: string, coordinate: Coordinate) => void;
  /** Reports the visible centre and zoom of the site map after each move. */
  onSiteViewChange?: (state: SiteViewState) => void;
};

const STATE_COLORS: Record<string, string> = { online: '#198038', offline: '#da1e28', alert: '#f1c21b', stale: '#8d959f', never_connected: '#8d959f' };
const BLUE = '#0f62fe';
const VIOLET = '#8a3ffc';

function label(text: string, offsetY = 0) {
  return new Text({
    text,
    offsetY,
    font: '600 12px "DM Sans", "Segoe UI", sans-serif',
    fill: new Fill({ color: '#1c2029' }),
    stroke: new Stroke({ color: 'rgba(255,255,255,0.95)', width: 3 }),
    overflow: true,
  });
}

function styleFor(feature: FeatureLike): Style | Style[] {
  const kind = feature.get('kind');
  const selected = !!feature.get('selected');
  const name = String(feature.get('name') ?? '');
  if (kind === 'building' || kind === 'zone') {
    const color = kind === 'building' ? BLUE : VIOLET;
    return new Style({
      fill: new Fill({ color: kind === 'building' ? `rgba(15,98,254,${selected ? 0.2 : 0.08})` : `rgba(138,63,252,${selected ? 0.18 : 0.06})` }),
      stroke: new Stroke({ color, width: selected ? 2.5 : 1.5, lineDash: kind === 'zone' ? [6, 4] : undefined }),
      text: label(name),
    });
  }
  if (kind === 'gateway') {
    return new Style({
      image: new RegularShape({ points: 4, radius: selected ? 10 : 8, angle: Math.PI / 4, fill: new Fill({ color: feature.get('online') ? '#2f3540' : '#8d959f' }), stroke: new Stroke({ color: selected ? BLUE : '#fff', width: 2 }) }),
      text: selected ? label(name, -18) : undefined,
    });
  }
  const dot = new Style({
    image: new CircleStyle({ radius: selected ? 9 : 7, fill: new Fill({ color: STATE_COLORS[feature.get('state')] ?? '#8d959f' }), stroke: new Stroke({ color: selected ? BLUE : '#fff', width: selected ? 3 : 2 }) }),
    text: selected ? label(name, -18) : undefined,
    zIndex: selected ? 10 : 2,
  });
  if (feature.get('tracker')) {
    const bridges = Number(feature.get('bridges') ?? 0);
    const haloRadius = bridges >= 4 ? 12 : bridges === 3 ? 16 : bridges === 2 ? 23 : 32;
    const halo = new Style({
      image: new CircleStyle({
        radius: haloRadius,
        fill: new Fill({ color: 'rgba(15, 98, 254, 0.14)' }),
        stroke: new Stroke({ color: BLUE, width: 1.5, lineDash: [4, 3] }),
      }),
      zIndex: 1,
    });
    return [halo, dot];
  }
  return dot;
}

export default function PremisesMap(props: PremisesMapProps) {
  const { view, site, floor } = props;
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<OlMap | null>(null);
  const shapes = useRef(new VectorSource());
  const points = useRef(new VectorSource());
  const framed = useRef(false);
  // Latest callbacks, so the map is built once per view and never sees stale props.
  const latest = useRef(props);
  latest.current = props;

  const height = floor?.image_height ?? 0;
  const toMap = (c: number[]): number[] => (view.kind === 'site' ? fromLonLat([c[0], c[1]]) : [c[0], height - c[1]]);
  const fromMap = (c: number[]): Coordinate => {
    if (view.kind === 'site') {
      const [lon, lat] = toLonLat(c);
      return [Number(lon.toFixed(7)), Number(lat.toFixed(7))];
    }
    return [Math.round(c[0]), Math.round(height - c[1])];
  };
  const convert = useRef({ toMap, fromMap });
  convert.current = { toMap, fromMap };

  // Build the map once for this view (the parent remounts it with a new key per view).
  useEffect(() => {
    if (!element.current) return;
    let base;
    let olView: View;
    if (view.kind === 'floor' && floor?.image_path && floor.image_width && floor.image_height) {
      const extent: Extent = [0, 0, floor.image_width, floor.image_height];
      const projection = new Projection({ code: `floor-${floor.id}`, units: 'pixels', extent });
      base = new ImageLayer({ source: new Static({ url: floor.image_path, imageExtent: extent, projection }) });
      olView = new View({ projection, center: getCenter(extent), zoom: 1, maxZoom: 6, extent: [-extent[2], -extent[3], extent[2] * 2, extent[3] * 2] });
    } else {
      base = new TileLayer({ source: new OSM() });
      const located = site.longitude != null && site.latitude != null;
      olView = new View({
        center: fromLonLat(located ? [site.longitude!, site.latitude!] : [10, 30]),
        zoom: located ? (site.zoom ?? 17) : 2,
        maxZoom: 21,
        ...(site.mapBounds ? {
          extent: transformExtent(site.mapBounds, 'EPSG:4326', 'EPSG:3857'),
          minZoom: 16,
          smoothExtentConstraint: false,
          multiWorld: false,
        } : {}),
      });
    }
    const map = new OlMap({
      target: element.current,
      layers: [base, new VectorLayer({ source: shapes.current, style: styleFor }), new VectorLayer({ source: points.current, style: styleFor })],
      view: olView,
    });
    mapRef.current = map;

    // The pane can still be settling when the map mounts: follow its size, and keep a
    // floor plan fitted to it.
    const fitFloor = () => {
      map.updateSize();
      const size = map.getSize();
      if (view.kind === 'floor' && floor?.image_width && floor.image_height && size?.[0] && size[1]) {
        olView.fit([0, 0, floor.image_width, floor.image_height], { padding: [24, 24, 24, 24] });
      }
    };
    fitFloor();
    const resize = new ResizeObserver(fitFloor);
    resize.observe(element.current);

    map.on('singleclick', event => {
      const hit = map.forEachFeatureAtPixel(event.pixel, feature => feature, { hitTolerance: 4 });
      latest.current.onSelect(hit ? { kind: hit.get('kind'), id: hit.get('id') } : null);
    });
    map.on('pointermove', event => {
      if (event.dragging) return;
      const target = map.getTargetElement();
      if (target) target.style.cursor = map.hasFeatureAtPixel(event.pixel, { hitTolerance: 4 }) ? 'pointer' : '';
    });
    map.on('moveend', () => {
      if (view.kind !== 'site') return;
      const [longitude, latitude] = toLonLat(olView.getCenter()!);
      latest.current.onSiteViewChange?.({ latitude: Number(latitude.toFixed(7)), longitude: Number(longitude.toFixed(7)), zoom: Number((olView.getZoom() ?? 17).toFixed(2)) });
    });
    return () => {
      resize.disconnect();
      map.setTarget(undefined);
      mapRef.current = null;
    };
    // The parent gives each view its own key, so the map is rebuilt when the view changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep features in step with the data.
  const { buildings = [], zones, devices, gateways, selection } = props;
  useEffect(() => {
    const { toMap } = convert.current;
    const isSelected = (kind: string, id: string) => selection?.kind === kind && selection.id === id;
    const polygon = (kind: string, id: string, name: string, geometry?: Polygon | null) => {
      if (!geometry?.coordinates?.[0]?.length) return null;
      const feature = new Feature(new OlPolygon([geometry.coordinates[0].map(toMap)]));
      feature.setProperties({ kind, id, name, selected: isSelected(kind, id) });
      return feature;
    };
    shapes.current.clear();
    shapes.current.addFeatures(
      [
        ...(view.kind === 'site' ? buildings.map(b => polygon('building', b.id, b.name, b.footprint)) : []),
        ...zones.map(z => polygon('zone', z.id, z.name, z.geometry)),
      ].filter((f): f is Feature<OlPolygon> => !!f),
    );
    points.current.clear();
    const point = (kind: string, id: string, name: string, x: number, y: number, extra: Record<string, unknown>) => {
      const feature = new Feature(new OlPoint(toMap([x, y])));
      feature.setProperties({ kind, id, name, selected: isSelected(kind, id), ...extra });
      return feature;
    };
    points.current.addFeatures([
      ...gateways.filter(g => g.x != null && g.y != null && g.id != null).map(g => point('gateway', g.id!, g.name || g.gateway_id, g.x!, g.y!, { online: g.status === 'online' })),
      ...devices.filter(d => d.x != null && d.y != null).map(d => point('device', d.device_id, d.label || d.device_id, d.x!, d.y!, { state: resolveDeviceState(d), tracker: d.role === 'ble_tracker', bridges: d.tracking?.bridge_count ?? 0 })),
    ]);
    // A site with no saved centre is framed on whatever has been drawn, once.
    const map = mapRef.current;
    if (map && !framed.current && view.kind === 'site' && (site.latitude == null || site.longitude == null)) {
      const extent = createEmpty();
      for (const feature of [...shapes.current.getFeatures(), ...points.current.getFeatures()]) extend(extent, feature.getGeometry()!.getExtent());
      if (!isEmpty(extent)) {
        map.getView().fit(extent, { padding: [48, 48, 48, 48], maxZoom: 18 });
        framed.current = true;
      }
    }
  }, [view.kind, site.latitude, site.longitude, buildings, zones, devices, gateways, selection]);

  // Dragging devices and gateways.
  const editable = !!props.editable;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !editable) return;
    const translate = new Translate({ filter: feature => ['device', 'gateway'].includes(feature.get('kind')) });
    translate.on('translateend', event => {
      const [a, b] = [event.startCoordinate, event.coordinate];
      if (a[0] === b[0] && a[1] === b[1]) return;
      const feature = event.features.item(0);
      const geometry = feature?.getGeometry() as OlPoint | undefined;
      if (feature && geometry) latest.current.onMove?.(feature.get('kind'), feature.get('id'), convert.current.fromMap(geometry.getCoordinates()));
    });
    map.addInteraction(translate);
    return () => {
      map.removeInteraction(translate);
    };
  }, [editable]);

  // Drawing a footprint or zone.
  const drawKey = props.draw ? `${props.draw.kind}-${props.draw.id}` : '';
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !drawKey) return;
    const draw = new Draw({ type: 'Polygon', features: new Collection() });
    draw.on('drawend', event => {
      const ring = (event.feature.getGeometry() as OlPolygon).getCoordinates()[0].map(c => convert.current.fromMap(c));
      latest.current.onDrawEnd?.({ type: 'Polygon', coordinates: [ring] });
    });
    map.addInteraction(draw);
    return () => {
      map.removeInteraction(draw);
    };
  }, [drawKey]);

  return (
    <div
      ref={element}
      className="map-canvas"
      role="application"
      aria-label={view.kind === 'site' ? `Site map of ${site.name}` : `Floor plan of ${floor?.name ?? 'floor'}`}
      onDragOver={event => {
        if (props.onDrop) event.preventDefault();
      }}
      onDrop={event => {
        const map = mapRef.current;
        const data = event.dataTransfer.getData('text/plain');
        if (!map || !data || !props.onDrop) return;
        event.preventDefault();
        props.onDrop(data, convert.current.fromMap(map.getEventCoordinate(event.nativeEvent)));
      }}
    />
  );
}

