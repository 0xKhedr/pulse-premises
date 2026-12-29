'use client';

// One OpenLayers map for the Premises editor and Monitor. Draws either the
// site's GPS map (OSM, lon/lat) or one floor plan (static image, pixel
// coordinates with y pointing down in the database). Supports independent layer
// toggles (Blueprint, Regions, Devices & gateways, Coverage) and bottom-right
// Carbon zoom/fit controls without remounting when panels or layers toggle.

import { useCallback, useEffect, useRef } from 'react';
import OlMap from 'ol/Map';
import View from 'ol/View';
import Feature from 'ol/Feature';
import Collection from 'ol/Collection';
import TileLayer from 'ol/layer/Tile';
import ImageLayer from 'ol/layer/Image';
import VectorLayer from 'ol/layer/Vector';
import type BaseLayer from 'ol/layer/Base';
import OSM from 'ol/source/OSM';
import Static from 'ol/source/ImageStatic';
import VectorSource from 'ol/source/Vector';
import Projection from 'ol/proj/Projection';
import { fromLonLat, toLonLat, transformExtent } from 'ol/proj';
import { createEmpty, extend, getCenter, isEmpty, type Extent } from 'ol/extent';
import OlLineString from 'ol/geom/LineString';
import OlPoint from 'ol/geom/Point';
import OlPolygon from 'ol/geom/Polygon';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text } from 'ol/style';
import Draw from 'ol/interaction/Draw';
import Translate from 'ol/interaction/Translate';
import type { FeatureLike } from 'ol/Feature';
import { Icon } from '@/components/layout/icons';
import { useCarbonTheme } from '@/components/layout/theme-context';
import { resolveDeviceState } from './map-helpers';
import type { Building, Coordinate, Floor, MapView, Polygon, PremisesDevice, PremisesGateway, Selection, Site, Zone } from './types';

export type SiteViewState = { latitude: number; longitude: number; zoom: number };

export type MapFocusFilter = 'all' | 'alert' | 'offline' | 'stale' | null;

export type MapLayersState = {
  blueprint: boolean;
  regions: boolean;
  devices: boolean;
  coverage: boolean;
};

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
  /** Independent Carbon 1g layer toggles. */
  layers?: Partial<MapLayersState>;
  /** When set, highlights matching exception nodes and dims healthy ones. */
  focusFilter?: MapFocusFilter;
};

const STATE_COLORS: Record<string, string> = {
  online: '#24a148',
  offline: '#da1e28',
  alert: '#f1c21b',
  stale: '#ff832b',
  never_connected: '#8d8d8d',
};

function makeStyleFor(isDark: boolean) {
  const interactive = isDark ? '#4589ff' : '#0f62fe';
  const regionStroke = isDark ? '#a56eff' : '#6929c4';
  const labelFill = isDark ? '#f4f4f4' : '#161616';
  const labelStroke = isDark ? 'rgba(22,22,22,0.92)' : 'rgba(255,255,255,0.95)';
  const pinBorder = isDark ? '#161616' : '#ffffff';

  const makeLabel = (text: string, offsetY = 0) =>
    new Text({
      text,
      offsetY,
      font: '600 12px "IBM Plex Sans", system-ui, sans-serif',
      fill: new Fill({ color: labelFill }),
      stroke: new Stroke({ color: labelStroke, width: 3 }),
      overflow: true,
    });

  return function styleFor(feature: FeatureLike): Style | Style[] {
    const kind = feature.get('kind');
    const selected = !!feature.get('selected');
    const name = String(feature.get('name') ?? '');

    if (kind === 'coverage-link') {
      return new Style({
        stroke: new Stroke({
          color: isDark ? 'rgba(69,137,255,0.55)' : 'rgba(15,98,254,0.45)',
          width: 1.5,
          lineDash: [5, 5],
        }),
      });
    }

    if (kind === 'building' || kind === 'zone') {
      const strokeColor = kind === 'building' ? interactive : regionStroke;
      const fillColor =
        kind === 'building'
          ? isDark
            ? `rgba(69,137,255,${selected ? 0.24 : 0.1})`
            : `rgba(15,98,254,${selected ? 0.2 : 0.08})`
          : isDark
            ? `rgba(165,110,255,${selected ? 0.24 : 0.1})`
            : `rgba(105,41,196,${selected ? 0.18 : 0.07})`;
      return new Style({
        fill: new Fill({ color: fillColor }),
        stroke: new Stroke({ color: strokeColor, width: selected ? 2.5 : 1.5, lineDash: kind === 'zone' ? [6, 4] : undefined }),
        text: makeLabel(name),
      });
    }

    if (kind === 'gateway') {
      const dimmed = !!feature.get('dimmed') && !selected;
      const focused = !!feature.get('focused');
      return new Style({
        image: new RegularShape({
          points: 4,
          radius: selected ? 10 : dimmed ? 7 : 8,
          angle: Math.PI / 4,
          fill: new Fill({
            color: dimmed
              ? isDark
                ? 'rgba(141,141,141,0.24)'
                : 'rgba(141,141,141,0.28)'
              : feature.get('online')
                ? isDark
                  ? '#e0e0e0'
                  : '#262626'
                : '#8d8d8d',
          }),
          stroke: new Stroke({
            color: selected
              ? interactive
              : dimmed
                ? isDark
                  ? 'rgba(22,22,22,0.35)'
                  : 'rgba(255,255,255,0.45)'
                : pinBorder,
            width: 2,
          }),
        }),
        text: dimmed ? undefined : selected || focused || !feature.get('online') ? makeLabel(name, -18) : undefined,
        zIndex: selected ? 12 : dimmed ? 1 : focused ? 8 : 4,
      });
    }

    const state = String(feature.get('state') ?? 'never_connected');
    const dimmed = !!feature.get('dimmed') && !selected;
    const focused = !!feature.get('focused');
    const showLabel = !dimmed && (selected || focused || state === 'alert' || state === 'offline');
    const dot = new Style({
      image: new CircleStyle({
        radius: selected ? 9 : dimmed ? 6 : focused ? 8 : 7,
        fill: new Fill({
          color: dimmed
            ? isDark
              ? 'rgba(141,141,141,0.24)'
              : 'rgba(141,141,141,0.28)'
            : (STATE_COLORS[state] ?? '#8d8d8d'),
        }),
        stroke: new Stroke({
          color: selected
            ? interactive
            : dimmed
              ? isDark
                ? 'rgba(22,22,22,0.35)'
                : 'rgba(255,255,255,0.45)'
              : pinBorder,
          width: selected ? 3 : 2,
        }),
      }),
      text: showLabel ? makeLabel(name, -18) : undefined,
      zIndex: selected ? 14 : dimmed ? 1 : focused ? 10 : state === 'alert' || state === 'offline' ? 6 : 2,
    });

    if (feature.get('tracker') && !dimmed) {
      const bridges = Number(feature.get('bridges') ?? 0);
      const haloRadius = bridges >= 4 ? 12 : bridges === 3 ? 16 : bridges === 2 ? 23 : 32;
      const halo = new Style({
        image: new CircleStyle({
          radius: haloRadius,
          fill: new Fill({ color: isDark ? 'rgba(69,137,255,0.18)' : 'rgba(15,98,254,0.14)' }),
          stroke: new Stroke({ color: interactive, width: 1.5, lineDash: [4, 3] }),
        }),
        zIndex: 1,
      });
      return [halo, dot];
    }

    return dot;
  };
}

export default function PremisesMap(props: PremisesMapProps) {
  const { view, site, floor } = props;
  const { theme } = useCarbonTheme();
  const isDark = theme === 'g100';
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<OlMap | null>(null);
  const baseLayerRef = useRef<BaseLayer | null>(null);
  const shapesLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const coverageLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const pointsLayerRef = useRef<VectorLayer<VectorSource> | null>(null);

  const shapes = useRef(new VectorSource());
  const coverage = useRef(new VectorSource());
  const points = useRef(new VectorSource());
  const framed = useRef(false);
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

  const fitView = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    map.updateSize();
    const olView = map.getView();
    if (view.kind === 'floor' && floor?.image_width && floor.image_height) {
      olView.fit([0, 0, floor.image_width, floor.image_height], { padding: [24, 24, 24, 24], duration: 180 });
      return;
    }
    const extent = createEmpty();
    for (const feature of [...shapes.current.getFeatures(), ...points.current.getFeatures()]) {
      const g = feature.getGeometry();
      if (g) extend(extent, g.getExtent());
    }
    if (!isEmpty(extent)) {
      olView.fit(extent, { padding: [48, 48, 48, 48], maxZoom: 18, duration: 180 });
    } else if (site.longitude != null && site.latitude != null) {
      olView.animate({ center: fromLonLat([site.longitude, site.latitude]), zoom: site.zoom ?? 17, duration: 180 });
    }
  }, [view.kind, floor?.image_width, floor?.image_height, site.latitude, site.longitude, site.zoom]);

  const stepZoom = useCallback((delta: number) => {
    const map = mapRef.current;
    if (!map) return;
    const olView = map.getView();
    const current = olView.getZoom();
    if (current != null) olView.animate({ zoom: current + delta, duration: 150 });
  }, []);

  // Build the map once for this view (parent remounts via key when view changes).
  useEffect(() => {
    if (!element.current) return;
    let base: BaseLayer;
    let olView: View;
    if (view.kind === 'floor' && floor?.image_path && floor.image_width && floor.image_height) {
      const extent: Extent = [0, 0, floor.image_width, floor.image_height];
      const projection = new Projection({ code: `floor-${floor.id}`, units: 'pixels', extent });
      base = new ImageLayer({ source: new Static({ url: floor.image_path, imageExtent: extent, projection }) });
      olView = new View({
        projection,
        center: getCenter(extent),
        zoom: 1,
        maxZoom: 6,
        extent: [-extent[2], -extent[3], extent[2] * 2, extent[3] * 2],
      });
    } else {
      base = new TileLayer({ source: new OSM() });
      const located = site.longitude != null && site.latitude != null;
      olView = new View({
        center: fromLonLat(located ? [site.longitude!, site.latitude!] : [10, 30]),
        zoom: located ? (site.zoom ?? 17) : 2,
        maxZoom: 21,
        ...(site.mapBounds
          ? {
              extent: transformExtent(site.mapBounds, 'EPSG:4326', 'EPSG:3857'),
              minZoom: 16,
              smoothExtentConstraint: false,
              multiWorld: false,
            }
          : {}),
      });
    }

    const styleFn = makeStyleFor(isDark);
    const shapesLayer = new VectorLayer({ source: shapes.current, style: styleFn });
    const coverageLayer = new VectorLayer({ source: coverage.current, style: styleFn, visible: !!latest.current.layers?.coverage });
    const pointsLayer = new VectorLayer({ source: points.current, style: styleFn });

    baseLayerRef.current = base;
    shapesLayerRef.current = shapesLayer;
    coverageLayerRef.current = coverageLayer;
    pointsLayerRef.current = pointsLayer;

    const map = new OlMap({
      target: element.current,
      layers: [base, shapesLayer, coverageLayer, pointsLayer],
      view: olView,
    });
    mapRef.current = map;

    let initialFitted = false;
    const handleResize = () => {
      map.updateSize();
      const size = map.getSize();
      if (!initialFitted && view.kind === 'floor' && floor?.image_width && floor.image_height && size?.[0] && size[1]) {
        olView.fit([0, 0, floor.image_width, floor.image_height], { padding: [24, 24, 24, 24] });
        initialFitted = true;
      }
    };
    handleResize();
    const resize = new ResizeObserver(handleResize);
    resize.observe(element.current);

    map.on('singleclick', event => {
      const hit = map.forEachFeatureAtPixel(
        event.pixel,
        feature => (feature.get('kind') === 'coverage-link' ? undefined : feature),
        { hitTolerance: 4 },
      );
      latest.current.onSelect(hit ? { kind: hit.get('kind'), id: hit.get('id') } : null);
    });
    map.on('pointermove', event => {
      if (event.dragging) return;
      const target = map.getTargetElement();
      if (target) {
        const hit = map.forEachFeatureAtPixel(
          event.pixel,
          feature => (feature.get('kind') === 'coverage-link' ? undefined : feature),
          { hitTolerance: 4 },
        );
        target.style.cursor = hit ? 'pointer' : '';
      }
    });
    map.on('moveend', () => {
      if (view.kind !== 'site') return;
      const [longitude, latitude] = toLonLat(olView.getCenter()!);
      latest.current.onSiteViewChange?.({
        latitude: Number(latitude.toFixed(7)),
        longitude: Number(longitude.toFixed(7)),
        zoom: Number((olView.getZoom() ?? 17).toFixed(2)),
      });
    });

    return () => {
      resize.disconnect();
      map.setTarget(undefined);
      mapRef.current = null;
      baseLayerRef.current = null;
      shapesLayerRef.current = null;
      coverageLayerRef.current = null;
      pointsLayerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-style vector layers when theme switches between White and Gray 100.
  useEffect(() => {
    const styleFn = makeStyleFor(isDark);
    shapesLayerRef.current?.setStyle(styleFn);
    coverageLayerRef.current?.setStyle(styleFn);
    pointsLayerRef.current?.setStyle(styleFn);
  }, [isDark]);

  // Toggle independent layer visibility without unmounting the map.
  const showBlueprint = props.layers?.blueprint !== false;
  const showRegions = props.layers?.regions !== false;
  const showDevices = props.layers?.devices !== false;
  const showCoverage = !!props.layers?.coverage;
  useEffect(() => {
    baseLayerRef.current?.setVisible(showBlueprint);
    shapesLayerRef.current?.setVisible(showRegions);
    pointsLayerRef.current?.setVisible(showDevices);
    coverageLayerRef.current?.setVisible(showCoverage);
  }, [showBlueprint, showRegions, showDevices, showCoverage]);

  // Keep features in step with the data.
  const { buildings = [], zones, devices, gateways, selection, focusFilter = null } = props;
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
    const placedGateways = gateways.filter(g => g.x != null && g.y != null && g.id != null);
    const placedDevices = devices.filter(d => d.x != null && d.y != null);
    points.current.addFeatures([
      ...placedGateways.map(g => {
        const online = g.status === 'online';
        const matchesFocus = !focusFilter
          ? false
          : (focusFilter === 'all' || focusFilter === 'offline') && !online;
        return point('gateway', g.id!, g.name || g.gateway_id, g.x!, g.y!, {
          online,
          focused: !!focusFilter && matchesFocus,
          dimmed: !!focusFilter && !matchesFocus,
        });
      }),
      ...placedDevices.map(d => {
        const state = resolveDeviceState(d);
        const matchesFocus = !focusFilter
          ? false
          : focusFilter === 'all'
            ? state === 'alert' || state === 'offline' || state === 'stale'
            : state === focusFilter;
        return point('device', d.device_id, d.label || d.device_id, d.x!, d.y!, {
          state,
          tracker: d.role === 'ble_tracker',
          bridges: d.tracking?.bridge_count ?? 0,
          focused: !!focusFilter && matchesFocus,
          dimmed: !!focusFilter && !matchesFocus,
        });
      }),
    ]);

    // Build coverage links: BLE tracker -> placed bridges, and placed devices -> nearest placed gateway.
    coverage.current.clear();
    const devicePos = new Map(placedDevices.map(d => [d.device_id, toMap([d.x!, d.y!])]));
    const gwPositions = placedGateways.map(g => ({ id: g.gateway_id, pos: toMap([g.x!, g.y!]) }));
    const linkFeatures: Feature<OlLineString>[] = [];
    for (const d of placedDevices) {
      const start = devicePos.get(d.device_id);
      if (!start) continue;
      if (d.tracking?.bridges?.length) {
        for (const b of d.tracking.bridges) {
          const target = devicePos.get(b.bridge_device_id);
          if (target) {
            const line = new Feature(new OlLineString([start, target]));
            line.setProperties({ kind: 'coverage-link' });
            linkFeatures.push(line);
          }
        }
      } else if (gwPositions.length) {
        let nearest = gwPositions[0];
        let bestDist = Infinity;
        for (const gw of gwPositions) {
          const dist = Math.hypot(gw.pos[0] - start[0], gw.pos[1] - start[1]);
          if (dist < bestDist) {
            bestDist = dist;
            nearest = gw;
          }
        }
        const line = new Feature(new OlLineString([start, nearest.pos]));
        line.setProperties({ kind: 'coverage-link' });
        linkFeatures.push(line);
      }
    }
    coverage.current.addFeatures(linkFeatures);

    const map = mapRef.current;
    if (map && !framed.current && view.kind === 'site' && (site.latitude == null || site.longitude == null)) {
      const extent = createEmpty();
      for (const feature of [...shapes.current.getFeatures(), ...points.current.getFeatures()]) {
        extend(extent, feature.getGeometry()!.getExtent());
      }
      if (!isEmpty(extent)) {
        map.getView().fit(extent, { padding: [48, 48, 48, 48], maxZoom: 18 });
        framed.current = true;
      }
    }
  }, [view.kind, site.latitude, site.longitude, buildings, zones, devices, gateways, selection, focusFilter]);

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
    <>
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
      {/* 1g Bottom-right floating Carbon zoom & fit stack */}
      <div className="map-zoom-stack" role="group" aria-label="Map zoom controls">
        <button type="button" className="map-zoom-btn" title="Zoom in" aria-label="Zoom in" onClick={() => stepZoom(1)}>
          <Icon name="plus" size={20} />
        </button>
        <button type="button" className="map-zoom-btn" title="Zoom out" aria-label="Zoom out" onClick={() => stepZoom(-1)}>
          <Icon name="minus" size={20} />
        </button>
        <button type="button" className="map-zoom-btn" title="Center to fit" aria-label="Center to fit" onClick={fitView}>
          <Icon name="fit" size={20} />
        </button>
      </div>
    </>
  );
}
