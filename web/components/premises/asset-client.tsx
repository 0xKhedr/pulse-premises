'use client';

// An asset: resource tree | its devices with live readings.

import Link from 'next/link';
import { Icon } from '@/components/layout/icons';
import { deviceHref } from './data';
import ResourceTree, { pageHref } from './resource-tree';
import { resolveDeviceState, STATUS_LABELS } from './map-helpers';
import { Readings, age } from './readings';
import { usePremises } from './use-premises';
import type { Premises } from './types';

/** "Site › Building › Floor › Zone" for an asset. */
function placeOf(premises: Premises, asset: Premises['assets'][number]): string {
  const zone = premises.zones.find(z => z.id === asset.zone_id);
  const floor = premises.floors.find(f => f.id === (asset.floor_id ?? zone?.floor_id));
  const building = premises.buildings.find(b => b.id === floor?.building_id);
  return [premises.site.name, building?.name, floor?.name, zone?.name].filter(Boolean).join(' › ');
}

export default function AssetClient({ siteId, assetId }: { siteId: string; assetId: string }) {
  const { premises, error } = usePremises(siteId, { live: true });
  if (!premises) return <div className="canvas-empty">{error || 'Loading asset…'}</div>;
  const asset = premises.assets.find(a => a.id === assetId);
  if (!asset) return <div className="canvas-empty">This asset no longer exists.</div>;
  const devices = premises.devices.filter(d => d.asset_id === asset.id);

  return (
    <div className="app-frame two-pane">
      <section className="pane" aria-label="Resources">
        <div className="pane-toolbar">
          <h2>Resources</h2>
        </div>
        <div className="pane-body">
          <ResourceTree premises={premises} selection={{ kind: 'asset', id: asset.id }} linkTo={node => pageHref(premises, node)} />
        </div>
      </section>

      <section className="pane" aria-label="Asset">
        <div className="pane-toolbar">
          <h2>
            <Icon name="cube" /> {asset.name}
          </h2>
          <span className="tree-meta">{placeOf(premises, asset)}</span>
          <Link className="btn secondary" href={'/operations?site=' + encodeURIComponent(siteId) + '&asset=' + encodeURIComponent(assetId)}>
            <Icon name="time" /> Schedule
          </Link>
          <Link className="btn secondary" href={`/premises?site=${encodeURIComponent(premises.site.id)}&select=asset:${encodeURIComponent(asset.id)}`}>
            <Icon name="pencil" /> Edit
          </Link>
        </div>
        <div className="pane-body">
          {devices.length === 0 ? (
            <div className="canvas-empty" style={{ position: 'static', paddingTop: 64 }}>
              <strong>No devices on this asset</strong>
              <span>Assign devices to it from Premises or a device page.</span>
            </div>
          ) : (
            devices.map(device => {
              const state = resolveDeviceState(device);
              return (
                <section key={device.device_id} style={{ borderBottom: '1px solid var(--line)' }}>
                  <div className="pane-toolbar" style={{ background: 'var(--surface)' }}>
                    <span className={`dot ${state}`} title={STATUS_LABELS[state]} />
                    <h2>
                      <Link href={deviceHref(siteId, device.device_id)} style={{ color: 'inherit' }}>
                        {device.label || device.device_id}
                      </Link>
                    </h2>
                    <span className="tree-meta">
                      {STATUS_LABELS[state]} · {age(device.last_seen_at)}
                    </span>
                  </div>
                  {device.alarm_active ? <div className="pane-note bad">{device.alarm_message || 'Alert active'}</div> : null}
                  <Readings device={device} compact />
                </section>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
