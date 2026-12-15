'use client';

// Live view of one site on OpenLayers: floor stacks | map | live inspector.

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import { assetHref, buildingHref, deviceHref } from './data';
import PremisesMap from './map';
import { resolveDeviceState, STATUS_COLORS, STATUS_LABELS, type DeviceMapState } from './map-helpers';
import { Readings, age } from './readings';
import { usePremises } from './use-premises';
import { assetFloorId, floorStack, mapOf, type MapView, type Premises, type PremisesDevice, type Selection } from './types';

export default function MonitorClient() {
  const { siteId, loaded, sites } = useSite();
  const { premises, error } = usePremises(siteId, { live: true });
  const [view, setView] = useState<MapView>({ kind: 'site' });
  const [selection, setSelection] = useState<Selection>(null);

  const states = useMemo(() => new Map((premises?.devices ?? []).map(d => [d.device_id, resolveDeviceState(d)])), [premises]);

  if (loaded && !sites.length) {
    return (
      <div className="app-frame two-pane">
        <section className="pane" />
        <section className="pane canvas-pane">
          <div className="canvas-empty">
            <strong>No sites to monitor yet</strong>
            <Link href="/premises?new_site=1">Create a site in Premises</Link>
          </div>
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

  const floor = view.kind === 'floor' ? premises.floors.find(f => f.id === view.floorId) ?? null : null;
  const here = (item: { floor_id?: string | null }) => (view.kind === 'floor' ? item.floor_id === view.floorId : !item.floor_id);
  const count = (match: (d: PremisesDevice) => boolean, state: DeviceMapState) => premises.devices.filter(d => match(d) && states.get(d.device_id) === state).length;
  const attention = premises.devices.filter(d => ['alert', 'offline'].includes(states.get(d.device_id) ?? ''));

  function select(next: Selection) {
    setSelection(next);
    if (!next || !premises) return;
    if (next.kind === 'device') setView(mapOf(premises.devices.find(d => d.device_id === next.id) ?? {}));
  }

  const badges = (match: (d: PremisesDevice) => boolean) => (
    <span style={{ display: 'inline-flex', gap: 6 }}>
      {(['alert', 'offline'] as const).map(state => {
        const n = count(match, state);
        return n ? (
          <span key={state} className="tree-meta" title={STATUS_LABELS[state]} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span className={`dot ${state}`} />
            {n}
          </span>
        ) : null;
      })}
    </span>
  );

  return (
    <div className="app-frame">
      <section className="pane" aria-label="Site">
        <div className="pane-toolbar">
          <h2>{premises.site.name}</h2>
        </div>
        <div className="pane-body">
          <div className="floor-stack">
            <button type="button" className="floor-stack-item" aria-current={view.kind === 'site'} onClick={() => setView({ kind: 'site' })}>
              <Icon name="site" />
              <span>Site map</span>
              {badges(d => !d.floor_id)}
            </button>
          </div>
          {premises.buildings.map(building => {
            const floors = floorStack(premises, building.id);
            return (
              <div key={building.id}>
                <div className="tree-heading" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Icon name="building" />
                  <Link href={buildingHref(premises.site.id, building.id)} style={{ color: 'inherit' }}>
                    {building.name}
                  </Link>
                </div>
                {floors.length ? (
                  <div className="floor-stack" style={{ paddingTop: 4 }}>
                    {floors.map(f => (
                      <button key={f.id} type="button" className="floor-stack-item" aria-current={view.kind === 'floor' && view.floorId === f.id} onClick={() => setView({ kind: 'floor', floorId: f.id })}>
                        <span className="floor-level">{f.floor_number || '—'}</span>
                        <span>{f.name}</span>
                        {badges(d => d.floor_id === f.id)}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="muted" style={{ margin: 0, padding: '0 14px 12px', fontSize: '0.8125rem' }}>No floors yet.</p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="pane" aria-label="Live map">
        <div className="pane-toolbar">
          <h2>
            {view.kind === 'site' ? `${premises.site.name} · site map` : `${premises.buildings.find(b => b.id === floor?.building_id)?.name ?? ''} · ${floor?.name ?? ''}`}
          </h2>
          <span className="tree-meta">Live · updates as readings arrive</span>
        </div>
        <div className="canvas-pane" style={{ flex: 1 }}>
          {view.kind === 'floor' && !floor?.image_path ? (
            <div className="canvas-empty">
              <strong>{floor?.name} has no floor plan</strong>
              <Link href={`/premises?site=${premises.site.id}&select=floor:${floor?.id}`}>Upload one in Premises</Link>
            </div>
          ) : (
            <PremisesMap
              key={view.kind === 'site' ? `site-${premises.site.id}` : `floor-${view.floorId}`}
              view={view}
              site={premises.site}
              floor={floor}
              buildings={premises.buildings}
              zones={premises.zones.filter(here)}
              devices={premises.devices.filter(here)}
              gateways={premises.gateways.filter(here)}
              selection={selection}
              onSelect={next => {
                // Clicking a building footprint opens its lowest floor above ground.
                if (next?.kind === 'building') {
                  const floors = floorStack(premises, next.id);
                  const ground = [...floors].reverse().find(f => (Number.parseFloat(f.floor_number ?? '') || 0) >= 0) ?? floors.at(-1);
                  if (ground) setView({ kind: 'floor', floorId: ground.id });
                  setSelection(null);
                  return;
                }
                select(next);
              }}
            />
          )}
        </div>
        <div className="map-legend">
          {(['online', 'alert', 'offline', 'stale'] as const).map(state => (
            <span key={state}>
              <span className="dot" style={{ background: STATUS_COLORS[state].bg }} /> {STATUS_LABELS[state]}
            </span>
          ))}
          <span>
            <Icon name="gateway" /> Gateway
          </span>
        </div>
      </section>

      <aside className="pane" aria-label="Details">
        <MonitorInspector premises={premises} selection={selection} onSelect={select} attention={attention} />
      </aside>
    </div>
  );
}

function MonitorInspector({ premises, selection, onSelect, attention }: { premises: Premises; selection: Selection; onSelect: (s: Selection) => void; attention: PremisesDevice[] }) {
  const deviceRows = (devices: PremisesDevice[]) => (
    <ul className="row-list">
      {devices.map(device => {
        const state = resolveDeviceState(device);
        return (
          <li key={device.device_id}>
            <span className={`dot ${state}`} />
            <button type="button" className="ghost grow" style={{ justifyContent: 'flex-start', minHeight: 28, padding: 0 }} onClick={() => onSelect({ kind: 'device', id: device.device_id })}>
              {device.label || device.device_id}
            </button>
            <span className="tree-meta">{device.alarm_active ? device.alarm_message : STATUS_LABELS[state]}</span>
          </li>
        );
      })}
    </ul>
  );

  if (selection?.kind === 'device') {
    const device = premises.devices.find(d => d.device_id === selection.id);
    if (device) {
      const state = resolveDeviceState(device);
      const asset = premises.assets.find(a => a.id === device.asset_id);
      const zone = premises.zones.find(z => z.id === device.zone_id);
      return (
        <>
          <div className="pane-toolbar">
            <h2>{device.label || device.device_id}</h2>
            <Link className="icon-button" href={deviceHref(premises.site.id, device.device_id)} title="Open device page" aria-label="Open device page">
              <Icon name="arrow" />
            </Link>
          </div>
          <div className="pane-body">
            {device.alarm_active ? <div className="pane-note bad">{device.alarm_message || 'Alarm active'}</div> : null}
            <div className="pane-section">
              <dl className="prop-list">
                <dt>State</dt>
                <dd>
                  <span className={`dot ${state}`} /> {STATUS_LABELS[state]}
                </dd>
                <dt>Last seen</dt>
                <dd>{age(device.last_seen_at)}</dd>
                {zone && (
                  <>
                    <dt>Zone</dt>
                    <dd>{zone.name}</dd>
                  </>
                )}
                {asset && (
                  <>
                    <dt>Asset</dt>
                    <dd>
                      <Link href={assetHref(premises.site.id, asset.id)}>{asset.name}</Link>
                    </dd>
                  </>
                )}
                {device.role === 'ble_tracker' && (
                  <>
                    <dt>Indoor tracking</dt>
                    <dd>
                      {device.tracking?.bridge_count
                        ? `${device.tracking.bridge_count} bridge(s) · ${device.tracking.confidence.replace('_', ' ')}`
                        : 'Waiting for placed bridges'}
                    </dd>
                  </>
                )}
              </dl>
              {device.role === 'ble_tracker' && device.tracking?.bridges?.length ? (
                <ul className="row-list" style={{ marginTop: 8 }}>
                  {device.tracking.bridges.map(b => (
                    <li key={b.bridge_device_id}>
                      <span className="grow">{b.bridge_device_id}</span>
                      <span className="tree-meta">{b.rssi} dBm</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="tree-heading">Latest readings</div>
            <Readings device={device} />
          </div>
        </>
      );
    }
  }
  if (selection?.kind === 'zone' || selection?.kind === 'asset') {
    const isZone = selection.kind === 'zone';
    const item = isZone ? premises.zones.find(z => z.id === selection.id) : premises.assets.find(a => a.id === selection.id);
    if (item) {
      const devices = premises.devices.filter(d => (isZone ? d.zone_id === item.id : d.asset_id === item.id));
      return (
        <>
          <div className="pane-toolbar">
            <h2>
              <span className="muted" style={{ fontWeight: 400 }}>{isZone ? 'Zone' : 'Asset'} · </span>
              {item.name}
            </h2>
            {!isZone && (
              <Link className="icon-button" href={assetHref(premises.site.id, item.id)} title="Open asset" aria-label="Open asset">
                <Icon name="arrow" />
              </Link>
            )}
          </div>
          <div className="pane-body">
            {isZone && <div className="tree-heading">Assets</div>}
            {isZone && (
              <ul className="row-list">
                {premises.assets.filter(a => a.zone_id === item.id).map(a => (
                  <li key={a.id}>
                    <Icon name="cube" />
                    <Link className="grow" href={assetHref(premises.site.id, a.id)}>
                      {a.name}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            <div className="tree-heading">Devices ({devices.length})</div>
            {deviceRows(devices)}
          </div>
        </>
      );
    }
  }
  const total = premises.devices.length;
  const online = premises.devices.filter(d => resolveDeviceState(d) === 'online').length;
  return (
    <>
      <div className="pane-toolbar">
        <h2>Site status</h2>
      </div>
      <div className="pane-body">
        <div className="reading-grid">
          <div className="reading">
            <span>Devices online</span>
            <strong>
              {online} / {total}
            </strong>
          </div>
          <div className="reading">
            <span>Need attention</span>
            <strong>{attention.length}</strong>
          </div>
        </div>
        <div className="tree-heading">Needs attention</div>
        {attention.length ? deviceRows(attention) : <p className="muted" style={{ margin: 0, padding: '4px 14px' }}>All devices are healthy.</p>}
        <div className="tree-heading">Assets</div>
        <ul className="row-list">
          {premises.assets.map(asset => (
            <li key={asset.id}>
              <Icon name="cube" />
              <Link className="grow" href={assetHref(premises.site.id, asset.id)}>
                {asset.name}
              </Link>
              <span className="tree-meta">{assetFloorId(premises, asset) ? 'indoor' : 'outdoor'}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
