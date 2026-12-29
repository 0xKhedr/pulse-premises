'use client';

// Spatial workspace 1g (Tree · Map · Inspector) built on IBM Carbon.
// Fixed 280px left hierarchy + search + layers panel, center OpenLayers map
// with 48px Carbon tool/breadcrumb/live bar and bottom-right zoom stack, and
// 360px Carbon right inspector with Overview / Manage / Technical tabs.

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Checkbox } from '@carbon/react';
import { requestJson, tts } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import {
  assetHref,
  buildingHref,
  createEntity,
  createSite,
  deleteEntity,
  deviceHref,
  placeDevice,
  placeGateway,
  renameSite,
  saveSiteView,
  unplaceDevice,
  unplaceGateway,
  updateEntity,
  uploadFloorPlan,
  type EntityKind,
  type Place,
} from './data';
import PremisesMap, { type MapFocusFilter, type MapLayersState, type SiteViewState } from './map';
import ResourceTree from './resource-tree';
import { resolveDeviceState, STATUS_LABELS } from './map-helpers';
import { Readings } from './readings';
import { usePremises } from './use-premises';
import {
  ConditionCell,
  SignalStrip,
  TechnologyTag,
  evaluateResourceStatus,
  resolveTechnology,
} from '@/components/ui/pulse-inventory';
import { CommandInlineCard, CommandLifecycleTimeline, useCommandTracking } from '@/components/ui/command-tracking';
import {
  assetFloorId,
  floorStack,
  mapOf,
  pointInPolygon,
  type Coordinate,
  type MapView,
  type NodeKind,
  type Polygon,
  type Premises,
  type PremisesDevice,
  type Selection,
} from './types';

type Creating = { kind: 'site' | EntityKind; parent: Record<string, string> } | null;
type Notice = { tone: 'good' | 'bad' | 'info'; text: string } | null;
type ToolMode = 'inspect' | 'focus' | 'position' | 'draw';
type FocusFilter = Exclude<MapFocusFilter, null>;
type InspectorTab = 'overview' | 'events' | 'edit' | 'technical';

const MODE_LABELS: Record<ToolMode, string> = {
  inspect: 'Inspect',
  focus: 'Focus',
  position: 'Position',
  draw: 'Draw',
};

// No chip pressed = 'all': Focus highlights every alert, offline and stale node.
const FOCUS_OPTIONS: Array<{ value: Exclude<FocusFilter, 'all'>; label: string }> = [
  { value: 'alert', label: 'Alerts' },
  { value: 'offline', label: 'Offline' },
  { value: 'stale', label: 'Stale' },
];

function sameView(a: MapView, b: MapView): boolean {
  return a.kind === b.kind && (a.kind === 'site' || (b.kind === 'floor' && a.floorId === b.floorId));
}

function formatUpdatedAtTime(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

function formatTimeAgo(date: Date, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - date.getTime()) / 1000));
  if (seconds < 5) return 'Just now';
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

const NOUN: Record<NodeKind, string> = {
  site: 'Site',
  building: 'Building',
  floor: 'Floor',
  zone: 'Zone',
  asset: 'Asset',
  device: 'End device',
  gateway: 'Gateway',
};

function parseSelection(value?: string): Selection {
  const index = (value ?? '').indexOf(':');
  if (index <= 0) return null;
  const kind = value!.slice(0, index);
  const id = value!.slice(index + 1);
  return kind && id ? { kind: kind as NodeKind, id } : null;
}

export default function PremisesEditor({ initialSelect, newSite = false }: { initialSelect?: string; newSite?: boolean }) {
  const router = useRouter();
  const { user, siteId, sites, loaded, reloadSites } = useSite();
  const { premises, error, updatedAt, reload } = usePremises(siteId, { live: true });
  const [selection, setSelection] = useState<Selection>(() => parseSelection(initialSelect));
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('overview');
  const [view, setView] = useState<MapView>({ kind: 'site' });
  const [tool, setTool] = useState<ToolMode>('inspect');
  const [unplacedOpen, setUnplacedOpen] = useState(false);
  const [focusFilter, setFocusFilter] = useState<FocusFilter>('all');
  const [draw, setDraw] = useState<{ kind: 'building' | 'zone'; id: string } | null>(null);
  const [creating, setCreating] = useState<Creating>(newSite ? { kind: 'site', parent: {} } : null);
  const [notice, setNotice] = useState<Notice>(null);
  const [treeQuery, setTreeQuery] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [layers, setLayers] = useState<MapLayersState>({
    blueprint: true,
    regions: true,
    devices: true,
    coverage: false,
  });
  const siteView = useRef<SiteViewState | null>(null);

  useEffect(() => {
    if (!updatedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [updatedAt]);

  useEffect(() => {
    if (newSite) {
      setCreating({ kind: 'site', parent: {} });
      setInspectorOpen(true);
    }
  }, [newSite]);

  const loadedSiteId = premises?.site.id;
  const firstLoad = useRef(true);
  useEffect(() => {
    if (!premises) return;
    if (firstLoad.current && selection) {
      firstLoad.current = false;
      setView(viewFor(premises, selection));
      return;
    }
    firstLoad.current = false;
    setSelection(null);
    setView({ kind: 'site' });
    setDraw(null);
    setTool('inspect');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedSiteId]);

  useEffect(() => {
    if (tool !== 'position') setUnplacedOpen(false);
  }, [tool]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDraw(null);
        setTool('inspect');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function select(next: Selection) {
    setSelection(next);
    setCreating(null);
    setDraw(null);
    if (next) {
      setInspectorOpen(true);
      setInspectorTab('overview');
    }
    if (premises && next) {
      const nextView = viewFor(premises, next);
      setView(current => (sameView(current, nextView) ? current : nextView));
    }
  }

  async function run(action: () => Promise<unknown>, success?: string) {
    try {
      await action();
      await reload();
      if (success) setNotice({ tone: 'good', text: success });
      return true;
    } catch (err) {
      setNotice({ tone: 'bad', text: err instanceof Error ? err.message : 'Something went wrong' });
      return false;
    }
  }

  const floor = view.kind === 'floor' ? premises?.floors.find(f => f.id === view.floorId) ?? null : null;

  const onMap = useMemo(() => {
    if (!premises) return { zones: [], devices: [], gateways: [] };
    const here = (item: { floor_id?: string | null }) => (view.kind === 'floor' ? item.floor_id === view.floorId : !item.floor_id);
    return {
      zones: premises.zones.filter(here),
      devices: premises.devices.filter(here),
      gateways: premises.gateways.filter(here),
    };
  }, [premises, view]);

  const focusCounts = useMemo(() => {
    let alert = 0;
    let offline = 0;
    let stale = 0;
    for (const d of onMap.devices) {
      if (d.x == null || d.y == null) continue;
      const state = resolveDeviceState(d);
      if (state === 'alert') alert += 1;
      else if (state === 'offline') offline += 1;
      else if (state === 'stale') stale += 1;
    }
    for (const g of onMap.gateways) {
      if (g.x == null || g.y == null) continue;
      if (g.status !== 'online') offline += 1;
    }
    return { alert, offline, stale };
  }, [onMap]);

  function locationAt(device: PremisesDevice | undefined, coordinate: Coordinate): Place {
    if (!premises) return {};
    const viewFloor = view.kind === 'floor' ? view.floorId : null;
    const asset = device?.asset_id ? premises.assets.find(a => a.id === device.asset_id) : undefined;
    if (asset && assetFloorId(premises, asset) === viewFloor) return { asset_id: asset.id };
    const zone = onMap.zones.find(z => pointInPolygon(coordinate, z.geometry));
    if (zone) return { zone_id: zone.id };
    return viewFloor ? { floor_id: viewFloor } : {};
  }

  function place(kind: 'device' | 'gateway', id: string, coordinate: Coordinate) {
    if (!premises) return;
    const [x, y] = coordinate;
    if (kind === 'gateway') {
      void run(() => placeGateway(premises.site.id, id, view.kind === 'floor' ? view.floorId : null, { x, y }), 'Gateway position saved');
      return;
    }
    const device = [...premises.devices, ...premises.unplaced_devices].find(d => d.device_id === id);
    if (!device) return;
    void run(
      () => placeDevice(premises.site.id, device, locationAt(device, coordinate), view.kind === 'floor', { x, y }),
      'Device position saved',
    ).then(ok => {
      if (ok) {
        setSelection({ kind: 'device', id });
        setInspectorOpen(true);
      }
    });
  }

  async function saveDrawing(polygon: Polygon) {
    if (!draw || !premises) return;
    const target = draw;
    setDraw(null);
    setTool('inspect');
    await run(
      () => updateEntity(premises.site.id, target.kind, target.id, target.kind === 'building' ? { footprint: polygon } : { geometry: polygon }),
      target.kind === 'building' ? 'Footprint saved' : 'Zone shape saved',
    );
  }

  function startDrawNewZone() {
    if (!premises) return;
    setDraw(null);
    setTool('draw');
    setInspectorOpen(true);
    setCreating(
      view.kind === 'floor'
        ? { kind: 'zone', parent: { floor_id: view.floorId } }
        : { kind: 'zone', parent: { site_id: premises.site.id } },
    );
  }

  function startDrawNewBuilding() {
    if (!premises) return;
    setDraw(null);
    setTool('draw');
    setView({ kind: 'site' });
    setInspectorOpen(true);
    setCreating({ kind: 'building', parent: { site_id: premises.site.id } });
  }

  function startRedrawSelected() {
    if (!premises) return;
    setCreating(null);
    setTool('draw');
    if (selection?.kind === 'zone') {
      const zone = premises.zones.find(z => z.id === selection.id);
      if (zone) {
        const nextView = mapOf(zone);
        setView(current => (sameView(current, nextView) ? current : nextView));
        setDraw({ kind: 'zone', id: zone.id });
        return;
      }
    }
    if (selection?.kind === 'building') {
      setView({ kind: 'site' });
      setDraw({ kind: 'building', id: selection.id });
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!creating) return;
    const form = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    try {
      if (creating.kind === 'site') {
        if (!user) throw new Error('Sign in to create a site');
        const applicationId = form.application_id.trim();
        await createSite(user.id, applicationId, form.name.trim());
        setCreating(null);
        await reloadSites();
        router.push(`/premises?site=${encodeURIComponent(applicationId)}`);
        return;
      }
      if (!premises) return;
      const { site_id: _ignored, ...parentFields } = creating.parent;
      const createdId = await createEntity(premises.site.id, creating.kind, { ...form, ...parentFields });
      setCreating(null);
      await reload();
      const next = { kind: creating.kind, id: createdId } as Selection;
      setSelection(next);
      setInspectorOpen(true);
      if (creating.kind === 'floor') setView({ kind: 'floor', floorId: createdId });
      if (creating.kind === 'zone') {
        setTool('draw');
        setDraw({ kind: 'zone', id: createdId });
      }
      if (creating.kind === 'building') {
        setTool('draw');
        setDraw({ kind: 'building', id: createdId });
      }
      setNotice(
        creating.kind === 'zone' || creating.kind === 'building'
          ? { tone: 'info', text: `Click on the map to draw the ${creating.kind === 'zone' ? 'zone' : 'footprint'}. Double-click to finish.` }
          : null,
      );
    } catch (err) {
      setNotice({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not create it' });
    }
  }

  async function remove(kind: NodeKind, id: string, name: string) {
    const consequence: Partial<Record<NodeKind, string>> = {
      site: 'Deletes the TTS application and its buildings, floors, zones and assets.',
      building: 'Its floors, zones and assets are deleted. Devices and gateways are kept and become unplaced.',
      floor: 'Its zones and assets are deleted. Devices and gateways are kept and become unplaced.',
      zone: 'Its assets are deleted. Devices stay on the map.',
      asset: 'Its devices stay where they are.',
    };
    if (!window.confirm(`Delete ${NOUN[kind].toLowerCase()} “${name}”?\n\n${consequence[kind] ?? ''}`)) return;
    if (kind === 'site') {
      const ok = await run(() => requestJson(tts('applications', id), { method: 'DELETE' }), `Deleted ${name}`);
      if (!ok) return;
      await reloadSites();
      router.push('/premises');
      return;
    }
    if (!premises || kind === 'device' || kind === 'gateway') return;
    const ok = await run(() => deleteEntity(premises.site.id, kind, id), `Deleted ${name}`);
    if (!ok) return;
    setSelection(null);
    if (kind === 'floor' || kind === 'building') setView({ kind: 'site' });
  }

  // ───────── Empty states ─────────
  if (loaded && !sites.length && !creating) {
    return (
      <div className="app-frame two-pane">
        <section className="pane">
          <div className="spatial-pane-titlebar">
            <h2>Premises Monitor</h2>
          </div>
        </section>
        <section className="pane map-pane canvas-pane">
          <div className="canvas-empty">
            <Icon name="map" size={32} />
            <strong>No sites yet</strong>
            <span>A site is one TTS application: its buildings, floors, zones, assets and devices.</span>
            <button type="button" className="primary" onClick={() => setCreating({ kind: 'site', parent: {} })}>
              New site <Icon name="plus" size={16} />
            </button>
          </div>
        </section>
      </div>
    );
  }
  if (creating?.kind === 'site' && (!premises || !sites.length || newSite)) {
    return (
      <div className="app-frame two-pane">
        <section className="pane">
          <div className="spatial-pane-titlebar">
            <h2>Premises Monitor</h2>
          </div>
        </section>
        <section className="pane" style={{ background: 'var(--bg)' }}>
          <div className="pane-toolbar">
            <h2>New site</h2>
          </div>
          <div style={{ maxWidth: 480 }}>
            <CreateForm creating={creating} onSubmit={create} onCancel={sites.length ? () => router.push('/premises') : undefined} />
          </div>
        </section>
      </div>
    );
  }
  if (!premises) {
    return (
      <div className="app-frame two-pane">
        <section className="pane">
          <div className="spatial-pane-titlebar">
            <h2>Premises Monitor</h2>
          </div>
        </section>
        <section className="pane map-pane canvas-pane">
          <div className="canvas-empty">{error || 'Loading site…'}</div>
        </section>
      </div>
    );
  }

  const unplacedDevices = [...premises.unplaced_devices, ...premises.devices.filter(d => d.x == null || d.y == null)];
  const unplacedGateways = [...premises.unplaced_gateways, ...premises.gateways.filter(g => g.x == null || g.y == null)];
  const unplacedCount = unplacedDevices.length + unplacedGateways.length;
  const mapKey = view.kind === 'site' ? `site-${premises.site.id}` : `floor-${view.floorId}-${floor?.image_path ?? ''}`;
  const regionCount = view.kind === 'site' ? premises.buildings.filter(b => b.footprint).length + onMap.zones.length : onMap.zones.length;
  const deviceAndGatewayCount =
    onMap.devices.filter(d => d.x != null && d.y != null).length +
    onMap.gateways.filter(g => g.x != null && g.y != null).length;

  const activeSelection = selection ?? { kind: 'site' as const, id: premises.site.id };
  const showInspector = inspectorOpen || !!creating;
  const canRedrawSelected = selection?.kind === 'zone' || selection?.kind === 'building';
  const formattedUpdatedAt = updatedAt ? formatUpdatedAtTime(updatedAt) : null;
  const updatedTimeAgo = updatedAt ? formatTimeAgo(updatedAt, nowMs) : null;

  return (
    <div className={`app-frame${showInspector ? '' : ' two-pane'}`}>
      {/* 1g Left 280px Pane: Premises Monitor header, Search, Tree, Layers */}
      <section className="pane" aria-label="Premises hierarchy">
        <div className="spatial-pane-titlebar">
          <h2>Premises Monitor</h2>
        </div>

        <div className="spatial-pane-search">
          <div className="spatial-search-box">
            <Icon name="search" size={16} />
            <input
              type="search"
              placeholder="Find a place or device"
              aria-label="Find a place or device"
              value={treeQuery}
              onChange={event => setTreeQuery(event.target.value)}
            />
            {treeQuery && (
              <button type="button" className="icon-button" aria-label="Clear filter" onClick={() => setTreeQuery('')}>
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
        </div>

        <div className="pane-body">
          <ResourceTree
            premises={premises}
            selection={activeSelection}
            onSelect={select}
            query={treeQuery}
          />
        </div>

        {/* 1g Layers panel with Carbon Checkboxes */}
        <div className="spatial-layers-panel" aria-label="Map layers">
          <span className="spatial-layers-heading">Layers</span>
          <Checkbox
            id="premises-layer-blueprint"
            labelText={view.kind === 'floor' ? 'Blueprint' : 'Map'}
            checked={layers.blueprint}
            onChange={(_e, { checked }) => setLayers(prev => ({ ...prev, blueprint: checked }))}
          />
          <Checkbox
            id="premises-layer-regions"
            labelText={
              <span className="spatial-layer-label">
                <span>Zones</span>
                <span className="spatial-layer-count">{regionCount}</span>
              </span>
            }
            checked={layers.regions}
            onChange={(_e, { checked }) => setLayers(prev => ({ ...prev, regions: checked }))}
          />
          <Checkbox
            id="premises-layer-devices"
            labelText={
              <span className="spatial-layer-label">
                <span>Nodes</span>
                <span className="spatial-layer-count">{deviceAndGatewayCount}</span>
              </span>
            }
            checked={layers.devices}
            onChange={(_e, { checked }) => setLayers(prev => ({ ...prev, devices: checked }))}
          />
          <div data-muted={!layers.coverage ? 'true' : undefined}>
            <Checkbox
              id="premises-layer-coverage"
              labelText="Gateway coverage"
              checked={layers.coverage}
              onChange={(_e, { checked }) => setLayers(prev => ({ ...prev, coverage: checked }))}
            />
          </div>
        </div>
      </section>

      {/* 1g Center Map Pane: 48px mode/controls/live bar + OpenLayers canvas + zoom stack */}
      <section className="pane map-pane" aria-label="Map workspace">
        <div className="pane-toolbar">
          <div className="spatial-tool-strip" role="toolbar" aria-label="Monitor modes">
            <button
              type="button"
              className="spatial-tool-btn"
              title="Inspect — view live status and readings"
              aria-label="Inspect mode"
              aria-pressed={tool === 'inspect' && !draw}
              onClick={() => {
                setDraw(null);
                setTool('inspect');
              }}
            >
              <Icon name="cursor" size={20} />
            </button>
            <button
              type="button"
              className="spatial-tool-btn"
              title="Focus — filter alerts, offline, and stale nodes"
              aria-label="Focus mode"
              aria-pressed={tool === 'focus' && !draw}
              onClick={() => {
                setDraw(null);
                setTool(prev => (prev === 'focus' ? 'inspect' : 'focus'));
              }}
            >
              <Icon name="filter" size={20} />
            </button>
            <button
              type="button"
              className="spatial-tool-btn"
              title="Position — place and move nodes on the map"
              aria-label="Position mode"
              aria-pressed={tool === 'position' && !draw}
              onClick={() => {
                setDraw(null);
                setTool(prev => {
                  const next = prev === 'position' ? 'inspect' : 'position';
                  if (next === 'position') setInspectorOpen(true);
                  return next;
                });
              }}
            >
              <Icon name="move" size={20} />
            </button>
            <button
              type="button"
              className="spatial-tool-btn"
              title="Draw — create or redraw zones and building footprints"
              aria-label="Draw mode"
              aria-pressed={tool === 'draw' || !!draw}
              onClick={() => {
                if (draw) {
                  setDraw(null);
                  setTool('inspect');
                  return;
                }
                setTool(prev => (prev === 'draw' ? 'inspect' : 'draw'));
              }}
            >
              <Icon name="draw" size={20} />
            </button>
          </div>

          <span className="divider" aria-hidden="true" />

          <span className="spatial-mode-label" aria-live="polite">{MODE_LABELS[tool]}</span>

          {/* Mode-specific actions sit centered in the space between the mode label and the live status */}
          <div className="spatial-mode-region">
            {tool === 'focus' && !draw && (
              <div className="spatial-mode-controls" role="group" aria-label="Focus filter">
                {FOCUS_OPTIONS.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    className="spatial-mode-chip"
                    aria-pressed={focusFilter === option.value}
                    onClick={() => setFocusFilter(prev => (prev === option.value ? 'all' : option.value))}
                  >
                    <span>{option.label}</span>
                    <span className="spatial-chip-count">{focusCounts[option.value]}</span>
                  </button>
                ))}
              </div>
            )}

            {tool === 'position' && !draw && (
              <div className="spatial-mode-controls">
                <span className="spatial-mode-meta">
                  {unplacedCount > 0 ? `${unplacedCount} unplaced` : 'All nodes placed'}
                </span>
                <button
                  type="button"
                  className="spatial-mode-btn"
                  onClick={() => setTool('inspect')}
                >
                  <Icon name="check" size={16} />
                  Done
                </button>
              </div>
            )}

            {(tool === 'draw' || draw) && (
              <div className="spatial-mode-controls">
                {draw ? (
                  <>
                    <span className="spatial-mode-meta">
                      {draw.kind === 'building' ? 'Drawing footprint' : 'Drawing zone'}
                    </span>
                    <button
                      type="button"
                      className="spatial-mode-btn"
                      onClick={() => {
                        setDraw(null);
                        setTool('inspect');
                      }}
                    >
                      <Icon name="close" size={16} />
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="spatial-mode-btn" onClick={startDrawNewZone}>
                      <Icon name="plus" size={16} />
                      New zone
                    </button>
                    {view.kind === 'site' && (
                      <button type="button" className="spatial-mode-btn" onClick={startDrawNewBuilding}>
                        <Icon name="building" size={16} />
                        New building
                      </button>
                    )}
                    {canRedrawSelected && (
                      <button type="button" className="spatial-mode-btn" onClick={startRedrawSelected}>
                        <Icon name="pencil" size={16} />
                        Redraw selected
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          <div className="spatial-live-group" role="status">
            <span className="spatial-live-badge">
              <span className="spatial-live-dot" aria-hidden="true" />
              Live
            </span>
            {formattedUpdatedAt && updatedTimeAgo && (
              <>
                <span className="spatial-live-sep" aria-hidden="true" />
                <span
                  className="spatial-updated-stamp"
                  tabIndex={0}
                  data-tooltip={updatedTimeAgo}
                  aria-label={`Updated at ${formattedUpdatedAt}, ${updatedTimeAgo}`}
                >
                  Updated at {formattedUpdatedAt}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Notes float over the top of the map so showing/hiding them never resizes the canvas */}
        <div className="map-pane-notes">
          {draw && (
            <div className="pane-note">
              Click to add polygon vertices; double-click to finish. Press Esc to cancel.
            </div>
          )}
          {tool === 'position' && !draw && (
            <div className="pane-note">
              Position mode active — drag nodes on the map to relocate, or drag unplaced nodes from the inspector.
            </div>
          )}
          {notice && (
            <div
              className={`pane-note ${notice.tone === 'info' ? '' : notice.tone}`}
              role={notice.tone === 'bad' ? 'alert' : 'status'}
              style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            >
              <span style={{ flex: 1 }}>{notice.text}</span>
              <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setNotice(null)}>
                <Icon name="close" size={16} />
              </button>
            </div>
          )}
        </div>

        <div className="canvas-pane" style={{ flex: 1 }}>
          {view.kind === 'floor' && !floor?.image_path ? (
            <div className="canvas-empty">
              <Icon name="map" size={32} />
              <strong>{floor?.name ?? 'This floor'} has no blueprint yet</strong>
              <span>Upload a JPEG, PNG or WebP floor plan to place zones and devices on it.</span>
              {floor && (
                <FloorPlanUpload
                  siteId={premises.site.id}
                  floorId={floor.id}
                  onUploaded={() => void reload()}
                  onError={text => setNotice({ tone: 'bad', text })}
                />
              )}
            </div>
          ) : (
            <PremisesMap
              key={mapKey}
              view={view}
              site={premises.site}
              floor={floor}
              buildings={premises.buildings}
              zones={onMap.zones}
              devices={onMap.devices}
              gateways={onMap.gateways}
              selection={selection}
              layers={layers}
              focusFilter={tool === 'focus' && !draw ? focusFilter : null}
              onSelect={next => (draw ? undefined : select(next))}
              editable={tool === 'position' && !draw}
              draw={draw}
              onDrawEnd={polygon => void saveDrawing(polygon)}
              onMove={place}
              onDrop={(data, coordinate) => {
                const [kind, ...rest] = data.split(':');
                if (kind === 'device' || kind === 'gateway') place(kind, rest.join(':'), coordinate);
              }}
              onSiteViewChange={state => {
                siteView.current = state;
              }}
            />
          )}
        </div>
      </section>

      {/* 1g Right 360px Carbon Inspector Pane */}
      {showInspector && (
        <aside className="pane" aria-label="Inspector">
          {creating ? (
            <>
              <div className="inspector-header" style={{ paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
                <div className="inspector-eyebrow-row">
                  <span className="inspector-eyebrow">Create resource</span>
                  <button type="button" className="icon-button" aria-label="Close" onClick={() => setCreating(null)}>
                    <Icon name="close" size={20} />
                  </button>
                </div>
                <h2 className="inspector-title">New {creating.kind}</h2>
              </div>
              <div className="pane-body">
                <CreateForm creating={creating} premises={premises} onSubmit={create} onCancel={() => setCreating(null)} />
              </div>
            </>
          ) : (
            <Inspector
              premises={premises}
              selection={activeSelection}
              tab={inspectorTab}
              onTabChange={setInspectorTab}
              view={view}
              siteView={siteView}
              onClose={() => setInspectorOpen(false)}
              onRelocate={() => {
                setTool('position');
                setNotice({ tone: 'info', text: 'Drag the selected marker on the map to relocate it.' });
              }}
              onCreate={(kind, parent) => setCreating({ kind, parent })}
              onDraw={(kind, id, mapView) => {
                setView(mapView);
                setTool('draw');
                setDraw({ kind, id });
              }}
              onOpenFloor={id => {
                setView({ kind: 'floor', floorId: id });
                setSelection({ kind: 'floor', id });
              }}
              onSelect={select}
              run={run}
              onNotice={setNotice}
              onDelete={remove}
              onSiteChanged={() => void reloadSites()}
            />
          )}

          {/* Unplaced items tray (shown only in Position mode, retracted by default) */}
          {tool === 'position' && (
            <div className="spatial-unplaced-tray">
              <button
                type="button"
                className="spatial-unplaced-toggle"
                aria-expanded={unplacedOpen}
                onClick={() => setUnplacedOpen(prev => !prev)}
              >
                <span className="spatial-unplaced-title">
                  Not on the map · drag to place ({unplacedCount})
                </span>
                <Icon name={unplacedOpen ? 'chevronDown' : 'chevron'} size={16} />
              </button>
              {unplacedOpen && (
                <div className="spatial-unplaced-body">
                  {unplacedCount === 0 ? (
                    <p className="muted" style={{ margin: 0, padding: '12px 16px', fontSize: 13 }}>
                      Every device and gateway has a position.
                    </p>
                  ) : (
                    <ul className="row-list">
                      {unplacedDevices.map(device => (
                        <li
                          key={device.device_id}
                          draggable
                          onDragStart={event => event.dataTransfer.setData('text/plain', `device:${device.device_id}`)}
                        >
                          <span className={`dot ${resolveDeviceState(device)}`} />
                          <Icon name="device" size={16} />
                          <span className="grow">{device.label || device.device_id}</span>
                          <span className="tree-meta">{device.site_id ? 'unplaced' : 'new'}</span>
                        </li>
                      ))}
                      {unplacedGateways.map(gateway => (
                        <li
                          key={`g${gateway.id}`}
                          draggable
                          onDragStart={event => event.dataTransfer.setData('text/plain', `gateway:${gateway.id}`)}
                        >
                          <Icon name="gateway" size={16} />
                          <span className="grow">{gateway.name || gateway.gateway_id}</span>
                          <span className="tree-meta">gateway</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

/** The map that best shows a selection. */
function viewFor(premises: Premises, selection: Selection): MapView {
  if (!selection) return { kind: 'site' };
  const id = selection.id;
  switch (selection.kind) {
    case 'floor':
      return { kind: 'floor', floorId: id };
    case 'zone':
      return mapOf(premises.zones.find(z => z.id === id) ?? {});
    case 'asset': {
      const asset = premises.assets.find(a => a.id === id);
      const floorId = asset ? assetFloorId(premises, asset) : null;
      return floorId ? { kind: 'floor', floorId } : { kind: 'site' };
    }
    case 'device':
      return mapOf(premises.devices.find(d => d.device_id === id) ?? {});
    case 'gateway':
      return mapOf(premises.gateways.find(g => g.id === id) ?? {});
    default:
      return { kind: 'site' };
  }
}

function CreateForm({
  creating,
  premises,
  onSubmit,
  onCancel,
}: {
  creating: NonNullable<Creating>;
  premises?: Premises;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel?: () => void;
}) {
  const parentName = (() => {
    if (!premises) return null;
    const [key, id] = Object.entries(creating.parent)[0] ?? [];
    const list = {
      site_id: [premises.site],
      building_id: premises.buildings,
      floor_id: premises.floors,
      zone_id: premises.zones,
    }[key as string] as Array<{ id: string; name: string }> | undefined;
    return list?.find(item => item.id === id)?.name ?? null;
  })();

  return (
    <form className="stack-form pane-section" onSubmit={onSubmit}>
      {parentName && (
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>
          Inside {parentName}
        </p>
      )}
      <label>
        Name
        <input
          name="name"
          required
          autoFocus
          maxLength={80}
          placeholder={creating.kind === 'floor' ? 'e.g. Ground floor' : creating.kind === 'zone' ? 'e.g. Cold chain zone' : undefined}
        />
      </label>
      {creating.kind === 'floor' && (
        <label>
          Level
          <input name="floor_number" inputMode="decimal" placeholder="0 = ground, -1 = basement" />
        </label>
      )}
      {creating.kind === 'site' && (
        <label>
          TTS application ID
          <input name="application_id" required minLength={3} maxLength={36} placeholder="e.g. north-campus" pattern="[a-z0-9](?:-?[a-z0-9]){2,35}" />
          <span className="hint">The site is the TTS application with this ID.</span>
        </label>
      )}
      <div className="action-row">
        <button type="submit" className="primary">
          Create {creating.kind}
        </button>
        {onCancel && (
          <button type="button" className="secondary" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function FloorPlanUpload({
  siteId,
  floorId,
  onUploaded,
  onError,
}: {
  siteId: string;
  floorId: string;
  onUploaded: () => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <label className="btn secondary" style={{ cursor: busy ? 'progress' : 'pointer' }}>
      <Icon name="upload" size={16} /> {busy ? 'Uploading…' : 'Upload blueprint'}
      <input
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        disabled={busy}
        onChange={async event => {
          const file = event.target.files?.[0];
          if (!file) return;
          setBusy(true);
          try {
            await uploadFloorPlan(siteId, floorId, file);
            onUploaded();
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Upload failed');
          } finally {
            setBusy(false);
            event.target.value = '';
          }
        }}
      />
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pane-section">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

function RecordForm({
  onSave,
  fields,
  run,
  onSaved,
}: {
  onSave: (values: Record<string, string>) => Promise<unknown>;
  fields: Array<{ name: string; label: string; value?: string | number | null; hint?: string; pattern?: string }>;
  run: (action: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onSaved?: () => void;
}) {
  return (
    <form
      className="stack-form"
      onSubmit={async event => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
        if (await run(() => onSave(values), 'Saved')) onSaved?.();
      }}
    >
      {fields.map(field => (
        <label key={field.name}>
          {field.label}
          <input name={field.name} defaultValue={field.value ?? ''} required={field.name === 'name'} pattern={field.pattern} />
          {field.hint && <span className="hint">{field.hint}</span>}
        </label>
      ))}
      <div className="action-row">
        <button type="submit" className="primary">
          Save
        </button>
      </div>
    </form>
  );
}

function Inspector({
  premises,
  selection,
  tab,
  onTabChange,
  view,
  siteView,
  onClose,
  onRelocate,
  onCreate,
  onDraw,
  onOpenFloor,
  onSelect,
  run,
  onNotice,
  onDelete,
  onSiteChanged,
}: {
  premises: Premises;
  selection: NonNullable<Selection>;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  view: MapView;
  siteView: React.RefObject<SiteViewState | null>;
  onClose: () => void;
  onRelocate: () => void;
  onCreate: (kind: NonNullable<Creating>['kind'], parent: Record<string, string>) => void;
  onDraw: (kind: 'building' | 'zone', id: string, view: MapView) => void;
  onOpenFloor: (id: string) => void;
  onSelect: (selection: Selection) => void;
  run: (action: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onNotice: (notice: Notice) => void;
  onDelete: (kind: NodeKind, id: string, name: string) => void;
  onSiteChanged: () => void;
}) {
  const id = selection.id;
  const siteId = premises.site.id;
  const { latestForDevice, cancelCommand } = useCommandTracking();

  const inspectorHeader = (eyebrow: string, title: string, subtitle?: string) => (
    <div className="inspector-header">
      <div className="inspector-eyebrow-row">
        <span className="inspector-eyebrow">{eyebrow}</span>
        <button type="button" className="icon-button" title="Close inspector" aria-label="Close inspector" onClick={onClose}>
          <Icon name="close" size={20} />
        </button>
      </div>
      <h2 className="inspector-title">{title}</h2>
      {subtitle && <span className="inspector-subtitle">{subtitle}</span>}
    </div>
  );

  const deviceList = (devices: PremisesDevice[]) =>
    devices.length ? (
      <ul className="row-list" style={{ margin: '0 -16px' }}>
        {devices.map(device => (
          <li key={device.device_id}>
            <span className={`dot ${resolveDeviceState(device)}`} />
            <button
              type="button"
              className="ghost grow"
              style={{ justifyContent: 'flex-start', minHeight: 28, padding: 0, color: 'var(--text)' }}
              onClick={() => onSelect({ kind: 'device', id: device.device_id })}
            >
              {device.label || device.device_id}
            </button>
          </li>
        ))}
      </ul>
    ) : (
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        None yet. Drag one from the unplaced list onto the map.
      </p>
    );

  switch (selection.kind) {
    case 'device': {
      const device = premises.devices.find(d => d.device_id === id);
      if (!device) return null;
      const current = device.asset_id
        ? `asset_id:${device.asset_id}`
        : device.zone_id
          ? `zone_id:${device.zone_id}`
          : device.floor_id
            ? `floor_id:${device.floor_id}`
            : `site_id:${device.site_id}`;
      const name = device.label || device.device_id;
      const tech = resolveTechnology(device.transport, device.role);
      const transport = tech === 'ble' ? 'BLE' : tech === 'ble_bridge' ? 'Intermediate gateway' : 'LoRaWAN';
      const bridgeLabel = device.tracking?.bridges?.[0]?.bridge_device_id ? ` via ${device.tracking.bridges[0].bridge_device_id}` : '';
      const zone = premises.zones.find(z => z.id === device.zone_id);
      const floorObj = premises.floors.find(f => f.id === device.floor_id);
      const asset = premises.assets.find(a => a.id === device.asset_id);
      const subtitle = [floorObj?.name, zone ? `Zone: ${zone.name}` : null, asset?.name].filter(Boolean).join(' · ') || premises.site.name;
      const activeCmd = latestForDevice(device.device_id);
      const evaluated = evaluateResourceStatus({
        connectionState: device.connection_state || device.status,
        lastSeenAt: device.last_seen_at || device.last_seen,
        staleAfterSeconds: device.stale_after_seconds,
        offlineAfterSeconds: device.offline_after_seconds,
        alarmActive: device.alarm_active,
        alarmMessage: device.alarm_message,
        pendingCommandLabel:
          activeCmd && ['requested', 'queued', 'transmitted'].includes(activeCmd.status)
            ? `${activeCmd.commandLabel} requested · awaiting report`
            : null,
      });

      return (
        <>
          {inspectorHeader(`End device · ${transport}${bridgeLabel}`, name, subtitle)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'events', 'edit', 'technical'] as const).map(t => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                onClick={() => onTabChange(t)}
              >
                {t === 'overview' ? 'Overview' : t === 'events' ? 'Events' : t === 'edit' ? 'Placement' : 'Technical'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab === 'overview' && (
              <div className="inspector-stack">
                <ConditionCell status={evaluated} size={20} />
                <SignalStrip signals={evaluated.signals} />

                {activeCmd && (
                  <CommandInlineCard command={activeCmd} onCancel={() => cancelCommand(activeCmd.id)} />
                )}

                <Readings device={device} />

                <div className="inspector-actions">
                  <Link className="btn primary" href={deviceHref(siteId, device.device_id)}>
                    <span>Open device</span>
                    <Icon name="arrow" size={16} />
                  </Link>
                  <button type="button" className="ghost" onClick={onRelocate}>
                    <Icon name="move" size={16} />
                    <span>Relocate</span>
                  </button>
                </div>
              </div>
            )}

            {tab === 'events' && (
              <div className="pane-section" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {activeCmd && <CommandLifecycleTimeline command={activeCmd} />}
                <div>
                  <h3>Status &amp; alerts</h3>
                  {device.alarm_active ? (
                    <div className="pane-note bad" style={{ marginBottom: 12 }}>
                      {device.alarm_message || 'Alert active'}
                    </div>
                  ) : (
                    <p className="muted">No active alerts on this device.</p>
                  )}
                </div>
                {device.role === 'ble_tracker' && device.tracking?.bridges?.length ? (
                  <div>
                    <h3>Indoor tracking bridges</h3>
                    <ul className="row-list" style={{ margin: '0 -16px' }}>
                      {device.tracking.bridges.map(b => (
                        <li key={b.bridge_device_id}>
                          <span className="grow">{b.bridge_device_id}</span>
                          <span className="tree-meta">{b.rssi} dBm</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}

            {tab === 'edit' && (
              <>
                <Section title="Belongs to">
                  <select
                    aria-label="Device location"
                    value={current}
                    style={{ width: '100%' }}
                    onChange={event => {
                      const index = event.target.value.indexOf(':');
                      const key = event.target.value.slice(0, index);
                      const value = event.target.value.slice(index + 1);
                      const target: Place =
                        key === 'asset_id'
                          ? { asset_id: value }
                          : key === 'zone_id'
                            ? { zone_id: value }
                            : key === 'floor_id'
                              ? { floor_id: value }
                              : {};
                      const targetFloor =
                        key === 'floor_id'
                          ? value
                          : key === 'zone_id'
                            ? premises.zones.find(z => z.id === value)?.floor_id
                            : key === 'asset_id'
                              ? assetFloorId(premises, premises.assets.find(a => a.id === value)!)
                              : null;
                      const keep = (targetFloor ?? null) === (device.floor_id ?? null);
                      const point = keep && device.x != null && device.y != null ? { x: device.x, y: device.y } : null;
                      void run(
                        () => placeDevice(siteId, device, target, !!targetFloor, point),
                        keep ? 'Device moved' : 'Device moved; drag it onto its new map',
                      );
                    }}
                  >
                    <LocationOptions premises={premises} withAssets />
                  </select>
                </Section>
                <Section title="Map position">
                  <div className="action-row">
                    <button
                      type="button"
                      className="secondary"
                      disabled={device.x == null}
                      onClick={() => {
                        const target: Place = device.asset_id
                          ? { asset_id: device.asset_id }
                          : device.zone_id
                            ? { zone_id: device.zone_id }
                            : device.floor_id
                              ? { floor_id: device.floor_id }
                              : {};
                        void run(() => placeDevice(siteId, device, target, !!device.floor_id, null), 'Removed from the map');
                      }}
                    >
                      Remove pin
                    </button>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void run(() => unplaceDevice(siteId, device.device_id), 'Device unassigned from the site')}
                    >
                      Unassign from site
                    </button>
                  </div>
                </Section>
              </>
            )}

            {tab === 'technical' && (
              <Section title="Identifiers & profile">
                <dl className="prop-list">
                  <dt>Device ID</dt>
                  <dd>
                    <code>{device.device_id}</code>
                  </dd>
                  {device.dev_eui && (
                    <>
                      <dt>DevEUI</dt>
                      <dd>
                        <code>{device.dev_eui}</code>
                      </dd>
                    </>
                  )}
                  <dt>Transport</dt>
                  <dd>
                    <TechnologyTag kind={tech} size="sm" />
                  </dd>
                  <dt>Profile</dt>
                  <dd>{device.profile_name || '—'}</dd>
                  <dt>Coordinates</dt>
                  <dd>{device.x != null && device.y != null ? `${device.x}, ${device.y}` : 'Unplaced'}</dd>
                  <dt>Last seen</dt>
                  <dd>{device.last_seen_at ? new Date(device.last_seen_at).toLocaleString() : 'Never'}</dd>
                </dl>
              </Section>
            )}
          </div>
        </>
      );
    }

    case 'site': {
      const site = premises.site;
      const onlineCount = premises.devices.filter(d => resolveDeviceState(d) === 'online').length;
      const attentionDevices = premises.devices.filter(d => ['alert', 'offline'].includes(resolveDeviceState(d)));
      return (
        <>
          {inspectorHeader('Site', site.name)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'edit'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTabChange(t)}>
                {t === 'overview' ? 'Overview' : 'Manage'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab !== 'edit' ? (
              <>
                <div className="inspector-stack">
                  <div className="reading-tile-grid">
                    <div className="reading-tile">
                      <span className="reading-tile-label">Devices online</span>
                      <span className="reading-tile-value">
                        {onlineCount} <span className="reading-tile-unit">/ {premises.devices.length}</span>
                      </span>
                    </div>
                    <div className="reading-tile">
                      <span className="reading-tile-label">Need attention</span>
                      <span className="reading-tile-value">{attentionDevices.length}</span>
                    </div>
                    <div className="reading-tile">
                      <span className="reading-tile-label">Buildings</span>
                      <span className="reading-tile-value">{premises.buildings.length}</span>
                    </div>
                    <div className="reading-tile">
                      <span className="reading-tile-label">Gateways</span>
                      <span className="reading-tile-value">{premises.gateways.length}</span>
                    </div>
                  </div>
                  <div className="action-row">
                    <button type="button" className="primary" onClick={() => onCreate('building', { site_id: site.id })}>
                      <Icon name="building" size={16} /> Building
                    </button>
                    <button type="button" className="secondary" onClick={() => onCreate('zone', { site_id: site.id })}>
                      <Icon name="zone" size={16} /> Outdoor zone
                    </button>
                    <button type="button" className="ghost" onClick={() => onCreate('asset', { site_id: site.id })}>
                      <Icon name="cube" size={16} /> Asset
                    </button>
                  </div>
                </div>
                <Section title={`Needs attention (${attentionDevices.length})`}>
                  {attentionDevices.length ? (
                    <ul className="row-list" style={{ margin: '0 -16px' }}>
                      {attentionDevices.map(device => {
                        const state = resolveDeviceState(device);
                        return (
                          <li key={device.device_id}>
                            <span className={`dot ${state}`} />
                            <button
                              type="button"
                              className="ghost grow"
                              style={{ justifyContent: 'flex-start', minHeight: 28, padding: 0, color: 'var(--text)' }}
                              onClick={() => onSelect({ kind: 'device', id: device.device_id })}
                            >
                              {device.label || device.device_id}
                            </button>
                            <span className="tree-meta">{device.alarm_active ? device.alarm_message : STATUS_LABELS[state]}</span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                      All devices are healthy.
                    </p>
                  )}
                </Section>
              </>
            ) : (
              <>
                <Section title="Details">
                  <dl className="prop-list" style={{ marginBottom: 12 }}>
                    <dt>Application ID</dt>
                    <dd>
                      <code>{site.id}</code>
                    </dd>
                  </dl>
                  <RecordForm
                    key={`site-${site.id}`}
                    onSave={values => renameSite(site.id, values.name.trim())}
                    run={run}
                    onSaved={onSiteChanged}
                    fields={[{ name: 'name', label: 'Name', value: site.name }]}
                  />
                </Section>
                <Section title="Map centre">
                  {site.mapBounds && (
                    <p className="muted">Map locked to {site.attributes?.['pulse-map-label'] || 'this campus'}.</p>
                  )}
                  <p>
                    {site.latitude != null && site.longitude != null
                      ? `${site.latitude.toFixed(5)}, ${site.longitude.toFixed(5)} · zoom ${site.zoom ?? '—'}`
                      : 'Not set. Pan and zoom the map to the site, then save the view.'}
                  </p>
                  <div className="action-row">
                    <button
                      type="button"
                      className="secondary"
                      disabled={view.kind !== 'site' || !!site.mapBounds}
                      onClick={() => {
                        const state = siteView.current;
                        if (state) void run(() => saveSiteView(site, state), 'Site location saved');
                      }}
                    >
                      <Icon name="pin" size={16} /> Use current map view
                    </button>
                    <button type="button" className="danger" onClick={() => onDelete('site', site.id, site.name)}>
                      <Icon name="trash" size={16} /> Delete site
                    </button>
                  </div>
                </Section>
              </>
            )}
          </div>
        </>
      );
    }

    case 'building': {
      const building = premises.buildings.find(b => b.id === id);
      if (!building) return null;
      const floors = floorStack(premises, building.id);
      return (
        <>
          {inspectorHeader('Building', building.name, `${premises.site.name} · ${floors.length} floor(s)`)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'edit'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTabChange(t)}>
                {t === 'overview' ? 'Overview' : 'Manage'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab === 'overview' ? (
              <>
                <Section title={`Floors (${floors.length})`}>
                  {floors.length > 0 && (
                    <div className="floor-stack" style={{ margin: '0 -16px 12px' }}>
                      {floors.map(f => (
                        <button key={f.id} type="button" className="floor-stack-item" onClick={() => onOpenFloor(f.id)}>
                          <span className="floor-level">{f.floor_number || '—'}</span>
                          <span>{f.name}</span>
                          <span className="tree-meta">{premises.devices.filter(d => d.floor_id === f.id).length} devices</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="action-row">
                    <button type="button" className="primary" onClick={() => onCreate('floor', { building_id: building.id })}>
                      <Icon name="plus" size={16} /> Add floor
                    </button>
                    <Link className="btn ghost" href={buildingHref(siteId, building.id)}>
                      <span>Open building</span>
                      <Icon name="arrow" size={16} />
                    </Link>
                  </div>
                </Section>
                <Section title="Footprint">
                  <p>{building.footprint ? 'Drawn on the site map.' : 'Not drawn yet.'}</p>
                  <button type="button" className="secondary" onClick={() => onDraw('building', building.id, { kind: 'site' })}>
                    <Icon name="draw" size={16} /> {building.footprint ? 'Redraw footprint' : 'Draw footprint'}
                  </button>
                </Section>
              </>
            ) : (
              <Section title="Details">
                <RecordForm
                  key={`b-${building.id}`}
                  onSave={values => updateEntity(siteId, 'building', building.id, { name: values.name })}
                  run={run}
                  fields={[{ name: 'name', label: 'Name', value: building.name }]}
                />
                <div style={{ marginTop: 16 }}>
                  <button type="button" className="danger" onClick={() => onDelete('building', building.id, building.name)}>
                    <Icon name="trash" size={16} /> Delete building
                  </button>
                </div>
              </Section>
            )}
          </div>
        </>
      );
    }

    case 'floor': {
      const floor = premises.floors.find(f => f.id === id);
      if (!floor) return null;
      const bldg = premises.buildings.find(b => b.id === floor.building_id);
      const floorDevices = premises.devices.filter(d => d.floor_id === floor.id);
      return (
        <>
          {inspectorHeader('Floor', floor.name, `${bldg?.name ?? premises.site.name} · ${floorDevices.length} devices`)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'edit'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTabChange(t)}>
                {t === 'overview' ? 'Overview' : 'Manage'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab === 'overview' ? (
              <>
                <Section title="Blueprint">
                  <p>{floor.image_path ? `${floor.image_width} × ${floor.image_height} px` : 'No blueprint uploaded yet.'}</p>
                  <div className="action-row">
                    {view.kind !== 'floor' || view.floorId !== floor.id ? (
                      <button type="button" className="primary" onClick={() => onOpenFloor(floor.id)}>
                        <Icon name="map" size={16} /> Open floor map
                      </button>
                    ) : null}
                    <FloorPlanUpload
                      siteId={siteId}
                      floorId={floor.id}
                      onUploaded={() => void run(async () => {}, 'Blueprint uploaded')}
                      onError={text => onNotice({ tone: 'bad', text })}
                    />
                  </div>
                </Section>
                <Section title="Add on floor">
                  <div className="action-row">
                    <button type="button" className="secondary" onClick={() => onCreate('zone', { floor_id: floor.id })}>
                      <Icon name="draw" size={16} /> Zone
                    </button>
                    <button type="button" className="ghost" onClick={() => onCreate('asset', { floor_id: floor.id })}>
                      <Icon name="cube" size={16} /> Asset
                    </button>
                  </div>
                </Section>
                <Section title={`Devices (${floorDevices.length})`}>{deviceList(floorDevices)}</Section>
              </>
            ) : (
              <Section title="Details">
                <RecordForm
                  key={`f-${floor.id}`}
                  onSave={values => updateEntity(siteId, 'floor', floor.id, { name: values.name, floor_number: values.floor_number || null })}
                  run={run}
                  fields={[
                    { name: 'name', label: 'Name', value: floor.name },
                    { name: 'floor_number', label: 'Level', value: floor.floor_number, hint: '0 = ground, negative = below ground' },
                  ]}
                />
                <div style={{ marginTop: 16 }}>
                  <button type="button" className="danger" onClick={() => onDelete('floor', floor.id, floor.name)}>
                    <Icon name="trash" size={16} /> Delete floor
                  </button>
                </div>
              </Section>
            )}
          </div>
        </>
      );
    }

    case 'zone': {
      const zone = premises.zones.find(z => z.id === id);
      if (!zone) return null;
      const zoneAssets = premises.assets.filter(a => a.zone_id === zone.id);
      const zoneDevices = premises.devices.filter(d => d.zone_id === zone.id);
      return (
        <>
          {inspectorHeader('Zone', zone.name, `${zone.floor_id ? 'Indoor zone' : 'Outdoor zone'} · ${zoneDevices.length} devices`)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'edit'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTabChange(t)}>
                {t === 'overview' ? 'Overview' : 'Manage'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab === 'overview' ? (
              <>
                <Section title="Boundary">
                  <p>{zone.geometry ? `Drawn on the ${zone.floor_id ? 'floor plan' : 'site map'}.` : 'Not drawn yet.'}</p>
                  <div className="action-row">
                    <button type="button" className="primary" onClick={() => onDraw('zone', zone.id, mapOf(zone))}>
                      <Icon name="draw" size={16} /> {zone.geometry ? 'Redraw zone' : 'Draw zone'}
                    </button>
                    <button type="button" className="ghost" onClick={() => onCreate('asset', { zone_id: zone.id })}>
                      <Icon name="cube" size={16} /> Add asset
                    </button>
                  </div>
                </Section>
                {zoneAssets.length > 0 && (
                  <Section title={`Assets (${zoneAssets.length})`}>
                    <ul className="row-list" style={{ margin: '0 -16px' }}>
                      {zoneAssets.map(a => (
                        <li key={a.id}>
                          <Icon name="cube" size={16} />
                          <Link className="grow" href={assetHref(siteId, a.id)}>
                            {a.name}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </Section>
                )}
                <Section title={`Devices (${zoneDevices.length})`}>{deviceList(zoneDevices)}</Section>
              </>
            ) : (
              <Section title="Details">
                <RecordForm
                  key={`z-${zone.id}`}
                  onSave={values => updateEntity(siteId, 'zone', zone.id, { name: values.name })}
                  run={run}
                  fields={[{ name: 'name', label: 'Name', value: zone.name }]}
                />
                <div style={{ marginTop: 16 }}>
                  <button type="button" className="danger" onClick={() => onDelete('zone', zone.id, zone.name)}>
                    <Icon name="trash" size={16} /> Delete zone
                  </button>
                </div>
              </Section>
            )}
          </div>
        </>
      );
    }

    case 'asset': {
      const asset = premises.assets.find(a => a.id === id);
      if (!asset) return null;
      const current = asset.zone_id ? `zone_id:${asset.zone_id}` : asset.floor_id ? `floor_id:${asset.floor_id}` : `site_id:${asset.site_id}`;
      const assetDevices = premises.devices.filter(d => d.asset_id === asset.id);
      return (
        <>
          {inspectorHeader('Asset', asset.name, `${assetDevices.length} attached device(s)`)}
          <div className="inspector-tabs" role="tablist">
            {(['overview', 'edit'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTabChange(t)}>
                {t === 'overview' ? 'Overview' : 'Manage'}
              </button>
            ))}
          </div>
          <div className="pane-body">
            {tab === 'overview' ? (
              <>
                <Section title="Actions">
                  <Link className="btn primary" href={assetHref(siteId, asset.id)}>
                    <span>Open asset</span>
                    <Icon name="arrow" size={16} />
                  </Link>
                </Section>
                <Section title={`Devices (${assetDevices.length})`}>{deviceList(assetDevices)}</Section>
              </>
            ) : (
              <>
                <Section title="Details">
                  <RecordForm
                    key={`a-${asset.id}`}
                    onSave={values => updateEntity(siteId, 'asset', asset.id, { name: values.name })}
                    run={run}
                    fields={[{ name: 'name', label: 'Name', value: asset.name }]}
                  />
                </Section>
                <Section title="Location">
                  <select
                    aria-label="Asset location"
                    value={current}
                    style={{ width: '100%' }}
                    onChange={event => {
                      const index = event.target.value.indexOf(':');
                      const key = event.target.value.slice(0, index);
                      const value = event.target.value.slice(index + 1);
                      const fields =
                        key === 'zone_id'
                          ? { zone_id: value, floor_id: null }
                          : key === 'floor_id'
                            ? { floor_id: value, zone_id: null }
                            : { floor_id: null, zone_id: null };
                      void run(() => updateEntity(siteId, 'asset', asset.id, fields), 'Asset moved');
                    }}
                  >
                    <LocationOptions premises={premises} />
                  </select>
                  <div style={{ marginTop: 16 }}>
                    <button type="button" className="danger" onClick={() => onDelete('asset', asset.id, asset.name)}>
                      <Icon name="trash" size={16} /> Delete asset
                    </button>
                  </div>
                </Section>
              </>
            )}
          </div>
        </>
      );
    }

    case 'gateway': {
      const gateway = premises.gateways.find(g => g.id === id);
      if (!gateway) return null;
      return (
        <>
          {inspectorHeader('Gateway · Physical', gateway.name || gateway.gateway_id, gateway.status || 'unknown')}
          <div className="pane-body">
            <Section title="Status">
              <dl className="prop-list">
                <dt>Gateway ID</dt>
                <dd>
                  <code>{gateway.gateway_id}</code>
                </dd>
                <dt>Status</dt>
                <dd>{gateway.status || 'unknown'}</dd>
                <dt>Last seen</dt>
                <dd>{gateway.last_seen ? new Date(gateway.last_seen).toLocaleString() : '—'}</dd>
              </dl>
            </Section>
            <Section title="Position">
              <button
                type="button"
                className="danger"
                onClick={() => void run(() => unplaceGateway(siteId, gateway.gateway_id), 'Gateway unassigned from the site')}
              >
                Unassign from site
              </button>
            </Section>
          </div>
        </>
      );
    }
  }
}

function LocationOptions({ premises, withAssets = false }: { premises: Premises; withAssets?: boolean }) {
  const buildingName = (floorId?: string | null) => {
    const floor = premises.floors.find(f => f.id === floorId);
    return floor ? `${premises.buildings.find(b => b.id === floor.building_id)?.name} · ${floor.name}` : 'Site';
  };
  return (
    <>
      <option value={`site_id:${premises.site.id}`}>Site · {premises.site.name}</option>
      <optgroup label="Floors">
        {premises.floors.map(f => (
          <option key={f.id} value={`floor_id:${f.id}`}>
            {buildingName(f.id)}
          </option>
        ))}
      </optgroup>
      <optgroup label="Zones">
        {premises.zones.map(z => (
          <option key={z.id} value={`zone_id:${z.id}`}>
            {buildingName(z.floor_id)} · {z.name}
          </option>
        ))}
      </optgroup>
      {withAssets && (
        <optgroup label="Assets">
          {premises.assets.map(a => (
            <option key={a.id} value={`asset_id:${a.id}`}>
              {a.name}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}
