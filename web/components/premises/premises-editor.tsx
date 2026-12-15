'use client';

// The one premises interface: site map, buildings, floors, floor plans, zones,
// assets, and device and gateway placement, as tree | map | inspector panes.

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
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
import PremisesMap, { type SiteViewState } from './map';
import ResourceTree from './resource-tree';
import { resolveDeviceState, STATUS_LABELS } from './map-helpers';
import { usePremises } from './use-premises';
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

const NOUN: Record<NodeKind, string> = { site: 'site', building: 'building', floor: 'floor', zone: 'zone', asset: 'asset', device: 'device', gateway: 'gateway' };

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
  const { premises, error, reload } = usePremises(siteId);
  const [selection, setSelection] = useState<Selection>(() => parseSelection(initialSelect));
  const [view, setView] = useState<MapView>({ kind: 'site' });
  const [draw, setDraw] = useState<{ kind: 'building' | 'zone'; id: string } | null>(null);
  const [creating, setCreating] = useState<Creating>(newSite ? { kind: 'site', parent: {} } : null);
  const [notice, setNotice] = useState<Notice>(null);
  const siteView = useRef<SiteViewState | null>(null);

  useEffect(() => {
    if (newSite) setCreating({ kind: 'site', parent: {} });
  }, [newSite]);

  // A new site starts on its map with nothing selected.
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedSiteId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDraw(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function select(next: Selection) {
    setSelection(next);
    setCreating(null);
    setDraw(null);
    if (premises && next && next.kind !== 'site' && next.kind !== 'building') setView(viewFor(premises, next));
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
  const building = floor ? premises?.buildings.find(b => b.id === floor.building_id) ?? null : null;

  // What is drawn on the current map.
  const onMap = useMemo(() => {
    if (!premises) return { zones: [], devices: [], gateways: [] };
    const here = (item: { floor_id?: string | null }) => (view.kind === 'floor' ? item.floor_id === view.floorId : !item.floor_id);
    return { zones: premises.zones.filter(here), devices: premises.devices.filter(here), gateways: premises.gateways.filter(here) };
  }, [premises, view]);

  /** Where a device dropped at a point belongs: its asset if on this map, else the zone under it, else the floor or site. */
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
      void run(() => placeGateway(premises.site.id, id, view.kind === 'floor' ? view.floorId : null, { x, y }));
      return;
    }
    const device = [...premises.devices, ...premises.unplaced_devices].find(d => d.device_id === id);
    if (!device) return;
    void run(() => placeDevice(premises.site.id, device, locationAt(device, coordinate), view.kind === 'floor', { x, y })).then(ok => {
      if (ok) setSelection({ kind: 'device', id });
    });
  }

  async function saveDrawing(polygon: Polygon) {
    if (!draw || !premises) return;
    const target = draw;
    setDraw(null);
    await run(
      () => updateEntity(premises.site.id, target.kind, target.id, target.kind === 'building' ? { footprint: polygon } : { geometry: polygon }),
      target.kind === 'building' ? 'Footprint saved' : 'Zone shape saved',
    );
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
      if (creating.kind === 'floor') setView({ kind: 'floor', floorId: createdId });
      // A new zone is drawn straight away.
      if (creating.kind === 'zone') setDraw({ kind: 'zone', id: createdId });
      if (creating.kind === 'building') setDraw({ kind: 'building', id: createdId });
      setNotice(creating.kind === 'zone' || creating.kind === 'building' ? { tone: 'info', text: `Now draw the ${creating.kind === 'zone' ? 'zone' : 'footprint'} on the map.` } : null);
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
    if (!window.confirm(`Delete ${NOUN[kind]} “${name}”?\n\n${consequence[kind] ?? ''}`)) return;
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
        <section className="pane" />
        <section className="pane canvas-pane">
          <div className="canvas-empty">
            <strong>No sites yet</strong>
            <span>A site is one TTN application: its buildings, floors, zones, assets and devices.</span>
            <div>
              <button type="button" className="primary" onClick={() => setCreating({ kind: 'site', parent: {} })}>
                <Icon name="plus" /> New site
              </button>
            </div>
          </div>
        </section>
      </div>
    );
  }
  if (creating?.kind === 'site' && (!premises || !sites.length || newSite)) {
    return (
      <div className="app-frame two-pane">
        <section className="pane" />
        <section className="pane">
          <div className="pane-toolbar">
            <h2>New site</h2>
          </div>
          <CreateForm creating={creating} onSubmit={create} onCancel={sites.length ? () => router.push('/premises') : undefined} />
        </section>
      </div>
    );
  }
  if (!premises) {
    return (
      <div className="app-frame two-pane">
        <section className="pane" />
        <section className="pane canvas-pane">
          <div className="canvas-empty">{error || 'Loading site…'}</div>
        </section>
      </div>
    );
  }

  const unplacedDevices = [...premises.unplaced_devices, ...premises.devices.filter(d => d.x == null || d.y == null)];
  const unplacedGateways = [...premises.unplaced_gateways, ...premises.gateways.filter(g => g.x == null || g.y == null)];
  const mapKey = view.kind === 'site' ? `site-${premises.site.id}` : `floor-${view.floorId}-${floor?.image_path ?? ''}`;

  return (
    <div className="app-frame">
      {/* Resource tree */}
      <section className="pane" aria-label="Resources">
        <div className="pane-toolbar">
          <h2>Resources</h2>
          <button type="button" className="icon-button" title="Add building" aria-label="Add building" onClick={() => setCreating({ kind: 'building', parent: { site_id: premises.site.id } })}>
            <Icon name="plus" />
          </button>
        </div>
        <div className="pane-body">
          <ResourceTree premises={premises} selection={selection ?? { kind: 'site', id: premises.site.id }} onSelect={select} />
        </div>
      </section>

      {/* Map */}
      <section className="pane" aria-label="Map">
        <div className="pane-toolbar">
          {view.kind === 'floor' ? (
            <>
              <button type="button" className="ghost" onClick={() => setView({ kind: 'site' })}>
                <Icon name="site" /> {premises.site.name}
              </button>
              <Icon name="chevron" />
              {building && (
                <select
                  aria-label="Floor"
                  value={view.floorId}
                  onChange={event => {
                    const id = event.target.value;
                    setView({ kind: 'floor', floorId: id });
                    setSelection({ kind: 'floor', id });
                  }}
                  style={{ minHeight: 28 }}
                >
                  {floorStack(premises, building.id).map(f => (
                    <option key={f.id} value={f.id}>
                      {building.name} · {f.name}
                    </option>
                  ))}
                </select>
              )}
            </>
          ) : (
            <h2>
              <Icon name="site" /> {premises.site.name} · site map
            </h2>
          )}
          <span className="spacer" />
          {draw ? (
            <button type="button" onClick={() => setDraw(null)}>
              Cancel drawing
            </button>
          ) : (
            <span className="muted" style={{ fontSize: '0.75rem' }}>
              Drag devices and gateways to move them
            </span>
          )}
        </div>
        {draw && <div className="pane-note">Click to add corners; double-click to finish. Esc cancels.</div>}
        {notice && (
          <div className={`pane-note ${notice.tone === 'info' ? '' : notice.tone}`} role={notice.tone === 'bad' ? 'alert' : 'status'} style={{ display: 'flex', alignItems: 'center' }}>
            <span style={{ flex: 1 }}>{notice.text}</span>
            <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setNotice(null)}>
              <Icon name="close" />
            </button>
          </div>
        )}
        <div className="canvas-pane" style={{ flex: 1 }}>
          {view.kind === 'floor' && !floor?.image_path ? (
            <div className="canvas-empty">
              <strong>{floor?.name ?? 'This floor'} has no floor plan yet</strong>
              <span>Upload a JPEG, PNG or WebP image to place zones and devices on it.</span>
              {floor && <FloorPlanUpload siteId={premises.site.id} floorId={floor.id} onUploaded={() => void reload()} onError={text => setNotice({ tone: 'bad', text })} />}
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
              onSelect={next => (draw ? undefined : select(next))}
              editable={!draw}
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

      {/* Inspector */}
      <aside className="pane" aria-label="Inspector">
        {creating ? (
          <>
            <div className="pane-toolbar">
              <h2>New {creating.kind}</h2>
            </div>
            <CreateForm creating={creating} premises={premises} onSubmit={create} onCancel={() => setCreating(null)} />
          </>
        ) : (
          <Inspector
            premises={premises}
            selection={selection ?? { kind: 'site', id: premises.site.id }}
            view={view}
            siteView={siteView}
            onCreate={(kind, parent) => setCreating({ kind, parent })}
            onDraw={(kind, id, mapView) => {
              setView(mapView);
              setDraw({ kind, id });
            }}
            onOpenFloor={id => {
              setView({ kind: 'floor', floorId: id });
              setSelection({ kind: 'floor', id });
            }}
            onSelect={select}
            run={run}
            onDelete={remove}
            onSiteChanged={() => void reloadSites()}
          />
        )}
        <div className="pane-body" style={{ flex: 'none', maxHeight: '40%', borderTop: '1px solid var(--line)' }}>
          <div className="tree-heading">Not on the map · drag to place</div>
          {unplacedDevices.length + unplacedGateways.length === 0 ? (
            <p className="muted" style={{ margin: 0, padding: '4px 14px 12px', fontSize: '0.8125rem' }}>
              Every device and gateway has a position.
            </p>
          ) : (
            <ul className="row-list">
              {unplacedDevices.map(device => (
                <li key={device.device_id} draggable onDragStart={event => event.dataTransfer.setData('text/plain', `device:${device.device_id}`)}>
                  <span className={`dot ${resolveDeviceState(device)}`} />
                  <Icon name="device" />
                  <span className="grow">{device.label || device.device_id}</span>
                  <span className="tree-meta">{device.site_id ? 'no position' : 'new'}</span>
                </li>
              ))}
              {unplacedGateways.map(gateway => (
                <li key={`g${gateway.id}`} draggable onDragStart={event => event.dataTransfer.setData('text/plain', `gateway:${gateway.id}`)}>
                  <Icon name="gateway" />
                  <span className="grow">{gateway.name || gateway.gateway_id}</span>
                  <span className="tree-meta">gateway</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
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
    const list = { site_id: [premises.site], building_id: premises.buildings, floor_id: premises.floors, zone_id: premises.zones }[key as string] as Array<{ id: string; name: string }> | undefined;
    return list?.find(item => item.id === id)?.name ?? null;
  })();
  return (
    <form className="stack-form pane-section" onSubmit={onSubmit}>
      {parentName && <p className="muted" style={{ margin: 0 }}>In {parentName}</p>}
      <label>
        Name
        <input name="name" required autoFocus maxLength={80} placeholder={creating.kind === 'floor' ? 'e.g. Ground floor' : undefined} />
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
          <input name="application_id" required placeholder="e.g. north-campus" pattern="[a-z0-9](?:-?[a-z0-9])+" />
          <span className="hint">The site is the TTS application with this ID.</span>
        </label>
      )}
      <div className="action-row">
        <button type="submit">Create {creating.kind}</button>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function FloorPlanUpload({ siteId, floorId, onUploaded, onError }: { siteId: string; floorId: string; onUploaded: () => void; onError: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <label className="btn secondary" style={{ cursor: busy ? 'progress' : 'pointer' }}>
      <Icon name="upload" /> {busy ? 'Uploading…' : 'Upload floor plan'}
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

/** A form that saves its fields via a callback; remounted per record via key. */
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
        <button type="submit">Save</button>
      </div>
    </form>
  );
}

function Inspector({
  premises,
  selection,
  view,
  siteView,
  onCreate,
  onDraw,
  onOpenFloor,
  onSelect,
  run,
  onDelete,
  onSiteChanged,
}: {
  premises: Premises;
  selection: NonNullable<Selection>;
  view: MapView;
  siteView: React.RefObject<SiteViewState | null>;
  onCreate: (kind: NonNullable<Creating>['kind'], parent: Record<string, string>) => void;
  onDraw: (kind: 'building' | 'zone', id: string, view: MapView) => void;
  onOpenFloor: (id: string) => void;
  onSelect: (selection: Selection) => void;
  run: (action: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onDelete: (kind: NodeKind, id: string, name: string) => void;
  onSiteChanged: () => void;
}) {
  const id = selection.id;
  const siteId = premises.site.id;
  const header = (kind: NodeKind, name: string, extra?: ReactNode) => (
    <div className="pane-toolbar">
      <h2>
        <span className="muted" style={{ fontWeight: 400, textTransform: 'capitalize' }}>{NOUN[kind]} · </span>
        {name}
      </h2>
      {extra}
    </div>
  );
  const deleteButton = (kind: NodeKind, name: string) => (
    <button type="button" className="icon-button" title={`Delete ${NOUN[kind]}`} aria-label={`Delete ${NOUN[kind]}`} onClick={() => onDelete(kind, id, name)}>
      <Icon name="trash" />
    </button>
  );
  const deviceList = (devices: PremisesDevice[]) =>
    devices.length ? (
      <ul className="row-list" style={{ margin: '0 -14px' }}>
        {devices.map(device => (
          <li key={device.device_id}>
            <span className={`dot ${resolveDeviceState(device)}`} />
            <button type="button" className="ghost grow" style={{ justifyContent: 'flex-start', minHeight: 28, padding: 0 }} onClick={() => onSelect({ kind: 'device', id: device.device_id })}>
              {device.label || device.device_id}
            </button>
          </li>
        ))}
      </ul>
    ) : (
      <p className="muted" style={{ margin: 0 }}>None yet. Drag one from the list below onto the map.</p>
    );

  switch (selection.kind) {
    case 'site': {
      const site = premises.site;
      return (
        <div className="pane-body">
          {header('site', site.name, deleteButton('site', site.name))}
          <Section title="Details">
            <dl className="prop-list" style={{ marginBottom: 10 }}>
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
          <Section title="Location">
            {site.mapBounds && <p className="muted">Map locked to {site.attributes?.['pulse-map-label'] || 'this campus'}. Pan and zoom within the campus.</p>}
            <p>{site.latitude != null && site.longitude != null ? `${site.latitude.toFixed(5)}, ${site.longitude.toFixed(5)} · zoom ${site.zoom ?? '—'}` : 'Not set. Pan and zoom the map to the site, then save the view.'}</p>
            <button
              type="button"
              disabled={view.kind !== 'site' || !!site.mapBounds}
              onClick={() => {
                const state = siteView.current;
                if (state) void run(() => saveSiteView(site, state), 'Site location saved');
              }}
            >
              <Icon name="pin" /> Use current map view
            </button>
          </Section>
          <Section title="Add">
            <div className="action-row">
              <button type="button" onClick={() => onCreate('building', { site_id: site.id })}>
                <Icon name="building" /> Building
              </button>
              <button type="button" onClick={() => onCreate('zone', { site_id: site.id })}>
                <Icon name="zone" /> Outdoor zone
              </button>
              <button type="button" onClick={() => onCreate('asset', { site_id: site.id })}>
                <Icon name="cube" /> Asset
              </button>
            </div>
          </Section>
        </div>
      );
    }
    case 'building': {
      const building = premises.buildings.find(b => b.id === id);
      if (!building) return null;
      const floors = floorStack(premises, building.id);
      return (
        <div className="pane-body">
          {header('building', building.name, <>
            <Link className="icon-button" href={buildingHref(siteId, building.id)} title="Open building" aria-label="Open building"><Icon name="arrow" /></Link>
            {deleteButton('building', building.name)}
          </>)}
          <Section title="Details">
            <RecordForm key={`b-${building.id}`} onSave={values => updateEntity(siteId, 'building', building.id, { name: values.name })} run={run} fields={[{ name: 'name', label: 'Name', value: building.name }]} />
          </Section>
          <Section title="Footprint">
            <p>{building.footprint ? 'Drawn on the site map.' : 'Not drawn yet.'}</p>
            <button type="button" onClick={() => onDraw('building', building.id, { kind: 'site' })}>
              <Icon name="pencil" /> {building.footprint ? 'Redraw footprint' : 'Draw footprint'}
            </button>
          </Section>
          <Section title={`Floors (${floors.length})`}>
            {floors.length > 0 && (
              <div className="floor-stack" style={{ padding: '0 0 10px' }}>
                {floors.map(f => (
                  <button key={f.id} type="button" className="floor-stack-item" onClick={() => onOpenFloor(f.id)}>
                    <span className="floor-level">{f.floor_number || '—'}</span>
                    <span>{f.name}</span>
                    <span className="tree-meta">{premises.devices.filter(d => d.floor_id === f.id).length} devices</span>
                  </button>
                ))}
              </div>
            )}
            <button type="button" onClick={() => onCreate('floor', { building_id: building.id })}>
              <Icon name="plus" /> Add floor
            </button>
          </Section>
        </div>
      );
    }
    case 'floor': {
      const floor = premises.floors.find(f => f.id === id);
      if (!floor) return null;
      return (
        <div className="pane-body">
          {header('floor', floor.name, deleteButton('floor', floor.name))}
          <Section title="Details">
            <RecordForm
              key={`f-${floor.id}`}
              onSave={values => updateEntity(siteId, 'floor', floor.id, { name: values.name, floor_number: values.floor_number || null })}
              run={run}
              fields={[{ name: 'name', label: 'Name', value: floor.name }, { name: 'floor_number', label: 'Level', value: floor.floor_number, hint: '0 = ground, negative = below ground' }]}
            />
          </Section>
          <Section title="Floor plan">
            <p>{floor.image_path ? `${floor.image_width} × ${floor.image_height} px` : 'No floor plan yet.'}</p>
            <div className="action-row">
              {view.kind !== 'floor' || view.floorId !== floor.id ? (
                <button type="button" onClick={() => onOpenFloor(floor.id)}>
                  <Icon name="layers" /> Show on map
                </button>
              ) : null}
              <FloorPlanUpload siteId={siteId} floorId={floor.id} onUploaded={() => void run(async () => {})} onError={() => undefined} />
            </div>
          </Section>
          <Section title="Add">
            <div className="action-row">
              <button type="button" onClick={() => onCreate('zone', { floor_id: floor.id })}>
                <Icon name="zone" /> Zone
              </button>
              <button type="button" onClick={() => onCreate('asset', { floor_id: floor.id })}>
                <Icon name="cube" /> Asset
              </button>
            </div>
          </Section>
          <Section title="Devices on this floor">{deviceList(premises.devices.filter(d => d.floor_id === floor.id))}</Section>
        </div>
      );
    }
    case 'zone': {
      const zone = premises.zones.find(z => z.id === id);
      if (!zone) return null;
      return (
        <div className="pane-body">
          {header('zone', zone.name, deleteButton('zone', zone.name))}
          <Section title="Details">
            <RecordForm key={`z-${zone.id}`} onSave={values => updateEntity(siteId, 'zone', zone.id, { name: values.name })} run={run} fields={[{ name: 'name', label: 'Name', value: zone.name }]} />
          </Section>
          <Section title="Shape">
            <p>{zone.geometry ? `Drawn on the ${zone.floor_id ? 'floor plan' : 'site map'}.` : 'Not drawn yet.'}</p>
            <button type="button" onClick={() => onDraw('zone', zone.id, mapOf(zone))}>
              <Icon name="pencil" /> {zone.geometry ? 'Redraw zone' : 'Draw zone'}
            </button>
          </Section>
          <Section title="Add">
            <button type="button" onClick={() => onCreate('asset', { zone_id: zone.id })}>
              <Icon name="cube" /> Asset in this zone
            </button>
          </Section>
          <Section title="Devices in this zone">{deviceList(premises.devices.filter(d => d.zone_id === zone.id))}</Section>
        </div>
      );
    }
    case 'asset': {
      const asset = premises.assets.find(a => a.id === id);
      if (!asset) return null;
      const current = asset.zone_id ? `zone_id:${asset.zone_id}` : asset.floor_id ? `floor_id:${asset.floor_id}` : `site_id:${asset.site_id}`;
      return (
        <div className="pane-body">
          {header('asset', asset.name, <>
            <Link className="icon-button" href={assetHref(siteId, asset.id)} title="Open asset" aria-label="Open asset"><Icon name="arrow" /></Link>
            {deleteButton('asset', asset.name)}
          </>)}
          <Section title="Details">
            <RecordForm key={`a-${asset.id}`} onSave={values => updateEntity(siteId, 'asset', asset.id, { name: values.name })} run={run} fields={[{ name: 'name', label: 'Name', value: asset.name }]} />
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
                const fields = key === 'zone_id' ? { zone_id: value, floor_id: null } : key === 'floor_id' ? { floor_id: value, zone_id: null } : { floor_id: null, zone_id: null };
                void run(() => updateEntity(siteId, 'asset', asset.id, fields), 'Asset moved');
              }}
            >
              <LocationOptions premises={premises} />
            </select>
          </Section>
          <Section title="Devices">{deviceList(premises.devices.filter(d => d.asset_id === asset.id))}</Section>
        </div>
      );
    }
    case 'device': {
      const device = premises.devices.find(d => d.device_id === id);
      if (!device) return null;
      const state = resolveDeviceState(device);
      const current = device.asset_id ? `asset_id:${device.asset_id}` : device.zone_id ? `zone_id:${device.zone_id}` : device.floor_id ? `floor_id:${device.floor_id}` : `site_id:${device.site_id}`;
      const name = device.label || device.device_id;
      return (
        <div className="pane-body">
          {header('device', name, <Link className="icon-button" href={deviceHref(siteId, device.device_id)} title="Open device page" aria-label="Open device page"><Icon name="arrow" /></Link>)}
          <Section title="Status">
            <dl className="prop-list">
              <dt>State</dt>
              <dd>
                <span className={`dot ${state}`} /> {STATUS_LABELS[state]}
              </dd>
              <dt>Device ID</dt>
              <dd>{device.device_id}</dd>
              <dt>Profile</dt>
              <dd>{device.profile_name || '—'}</dd>
            </dl>
          </Section>
          <Section title="Belongs to">
            <select
              aria-label="Device location"
              value={current}
              style={{ width: '100%' }}
              onChange={event => {
                const index = event.target.value.indexOf(':');
                const key = event.target.value.slice(0, index);
                const value = event.target.value.slice(index + 1);
                const target: Place = key === 'asset_id' ? { asset_id: value } : key === 'zone_id' ? { zone_id: value } : key === 'floor_id' ? { floor_id: value } : {};
                const targetFloor = key === 'floor_id' ? value : key === 'zone_id' ? premises.zones.find(z => z.id === value)?.floor_id : key === 'asset_id' ? assetFloorId(premises, premises.assets.find(a => a.id === value)!) : null;
                const keep = (targetFloor ?? null) === (device.floor_id ?? null);
                const point = keep && device.x != null && device.y != null ? { x: device.x, y: device.y } : null;
                void run(() => placeDevice(siteId, device, target, !!targetFloor, point), keep ? 'Device moved' : 'Device moved; drag it onto its new map');
              }}
            >
              <LocationOptions premises={premises} withAssets />
            </select>
          </Section>
          <Section title="Position">
            <div className="action-row">
              <button
                type="button"
                disabled={device.x == null}
                onClick={() => {
                  const target: Place = device.asset_id ? { asset_id: device.asset_id } : device.zone_id ? { zone_id: device.zone_id } : device.floor_id ? { floor_id: device.floor_id } : {};
                  void run(() => placeDevice(siteId, device, target, !!device.floor_id, null), 'Removed from the map');
                }}
              >
                Remove pin
              </button>
              <button type="button" className="danger" onClick={() => void run(() => unplaceDevice(siteId, device.device_id), 'Device unassigned from the site')}>
                Unassign from site
              </button>
            </div>
          </Section>
        </div>
      );
    }
    case 'gateway': {
      const gateway = premises.gateways.find(g => g.id === id);
      if (!gateway) return null;
      return (
        <div className="pane-body">
          {header('gateway', gateway.name || gateway.gateway_id)}
          <Section title="Status">
            <dl className="prop-list">
              <dt>Gateway ID</dt>
              <dd>{gateway.gateway_id}</dd>
              <dt>Status</dt>
              <dd>{gateway.status || 'unknown'}</dd>
              <dt>Last seen</dt>
              <dd>{gateway.last_seen || '—'}</dd>
            </dl>
          </Section>
          <Section title="Position">
            <button type="button" className="danger" onClick={() => void run(() => unplaceGateway(siteId, gateway.gateway_id), 'Gateway unassigned from the site')}>
              Unassign from site
            </button>
          </Section>
        </div>
      );
    }
  }
}

/** Every container on the site, as <option>s valued "key:id". */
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
