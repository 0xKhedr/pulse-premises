'use client';

// A building: resource tree | floor stack | the selected floor's plan.

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/layout/icons';
import PremisesMap from './map';
import ResourceTree, { pageHref } from './resource-tree';
import { resolveDeviceState } from './map-helpers';
import { usePremises } from './use-premises';
import { floorStack, type Selection } from './types';

export default function BuildingClient({ siteId, buildingId, initialFloorId, initialZoneId }: { siteId: string; buildingId: string; initialFloorId?: string; initialZoneId?: string }) {
  const router = useRouter();
  const { premises, error } = usePremises(siteId, { live: true });
  const [chosenFloor, setChosenFloor] = useState<string | undefined>(initialFloorId);
  const [selection, setSelection] = useState<Selection>(initialZoneId ? { kind: 'zone', id: initialZoneId } : null);

  if (!premises) return <div className="canvas-empty">{error || 'Loading building…'}</div>;
  const building = premises.buildings.find(b => b.id === buildingId);
  if (!building) return <div className="canvas-empty">This building no longer exists.</div>;
  const floors = floorStack(premises, building.id);
  // Default to the ground floor (or the lowest one above ground).
  const floorId = chosenFloor && floors.some(f => f.id === chosenFloor) ? chosenFloor : ([...floors].reverse().find(f => (Number.parseFloat(f.floor_number ?? '') || 0) >= 0) ?? floors.at(-1))?.id;
  const floor = floors.find(f => f.id === floorId) ?? null;
  const onFloor = <T extends { floor_id?: string | null }>(items: T[]) => items.filter(item => item.floor_id === floorId);

  return (
    <div className="app-frame" style={{ gridTemplateColumns: '280px 240px minmax(0, 1fr)' }}>
      <section className="pane" aria-label="Resources">
        <div className="pane-toolbar">
          <h2>Resources</h2>
        </div>
        <div className="pane-body">
          <ResourceTree premises={premises} selection={floor ? { kind: 'floor', id: floor.id } : { kind: 'building', id: building.id }} linkTo={node => pageHref(premises, node)} />
        </div>
      </section>

      <section className="pane" aria-label="Floors">
        <div className="pane-toolbar">
          <h2>
            <Icon name="building" /> {building.name}
          </h2>
          <Link className="icon-button" href={`/premises?site=${premises.site.id}&select=building:${building.id}`} title="Edit in Premises" aria-label="Edit in Premises">
            <Icon name="pencil" />
          </Link>
        </div>
        <div className="pane-body">
          {floors.length ? (
            <div className="floor-stack" role="listbox" aria-label="Floors">
              {floors.map(f => {
                const devices = premises.devices.filter(d => d.floor_id === f.id);
                const alerts = devices.filter(d => ['alert', 'offline'].includes(resolveDeviceState(d))).length;
                return (
                  <button
                    key={f.id}
                    type="button"
                    role="option"
                    aria-selected={f.id === floorId}
                    className="floor-stack-item"
                    aria-current={f.id === floorId}
                    onClick={() => {
                      setChosenFloor(f.id);
                      setSelection(null);
                    }}
                  >
                    <span className="floor-level">{f.floor_number || '—'}</span>
                    <span>{f.name}</span>
                    <span className="tree-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {alerts ? <span className="dot alert" /> : null}
                      {devices.length}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="muted" style={{ padding: 14 }}>
              No floors yet. <Link href={`/premises?site=${premises.site.id}&select=building:${building.id}`}>Add one in Premises</Link>.
            </p>
          )}
          {floor && (
            <>
              <div className="tree-heading">Zones on {floor.name}</div>
              <ul className="row-list">
                {onFloor(premises.zones).map(zone => (
                  <li key={zone.id}>
                    <Icon name="zone" />
                    <button type="button" className="ghost grow" style={{ justifyContent: 'flex-start', minHeight: 28, padding: 0 }} onClick={() => setSelection({ kind: 'zone', id: zone.id })}>
                      {zone.name}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>

      <section className="pane" aria-label="Floor plan">
        <div className="pane-toolbar">
          <h2>{floor ? `${floor.name}${floor.floor_number ? ` · level ${floor.floor_number}` : ''}` : building.name}</h2>
          <span className="tree-meta">Click a device to open it</span>
        </div>
        <div className="canvas-pane" style={{ flex: 1 }}>
          {!floor ? (
            <div className="canvas-empty">Choose a floor.</div>
          ) : !floor.image_path ? (
            <div className="canvas-empty">
              <strong>{floor.name} has no floor plan</strong>
              <Link href={`/premises?site=${premises.site.id}&select=floor:${floor.id}`}>Upload one in Premises</Link>
            </div>
          ) : (
            <PremisesMap
              key={`floor-${floor.id}`}
              view={{ kind: 'floor', floorId: floor.id }}
              site={premises.site}
              floor={floor}
              zones={onFloor(premises.zones)}
              devices={onFloor(premises.devices)}
              gateways={onFloor(premises.gateways)}
              selection={selection}
              onSelect={next => {
                if (next?.kind === 'device') router.push(pageHref(premises, next));
                else setSelection(next);
              }}
            />
          )}
        </div>
      </section>
    </div>
  );
}
