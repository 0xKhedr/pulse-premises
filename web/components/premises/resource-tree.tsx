'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Icon, type IconName } from '@/components/layout/icons';
import { assetHref, buildingHref, deviceHref } from './data';
import { resolveDeviceState } from './map-helpers';
import { floorStack, type NodeKind, type Premises, type Selection } from './types';

type TreeNode = { kind: NodeKind; id: string; name: string; meta?: ReactNode };

const ICONS: Record<NodeKind, IconName> = { site: 'site', building: 'building', floor: 'layers', zone: 'zone', asset: 'cube', device: 'device', gateway: 'gateway' };
const key = (node: { kind: NodeKind; id: string }) => `${node.kind}:${node.id}`;

/** Children of a node, in tree order. Devices sit in their deepest container. */
function childrenOf(premises: Premises, node: TreeNode): TreeNode[] {
  const id = node.id;
  const devices = (match: (d: Premises['devices'][number]) => boolean) =>
    premises.devices.filter(match).map(device => {
      const state = resolveDeviceState(device);
      return { kind: 'device' as const, id: device.device_id, name: device.label || device.device_id, meta: <span className={`dot ${state}`} title={state} /> };
    });
  const gateways = (match: (g: Premises['gateways'][number]) => boolean) =>
    premises.gateways.filter(match).map(g => ({ kind: 'gateway' as const, id: g.id ?? g.gateway_id, name: g.name || g.gateway_id }));
  const assets = (match: (a: Premises['assets'][number]) => boolean) => premises.assets.filter(match).map(a => ({ kind: 'asset' as const, id: a.id, name: a.name }));
  const zones = (match: (z: Premises['zones'][number]) => boolean) => premises.zones.filter(match).map(z => ({ kind: 'zone' as const, id: z.id, name: z.name }));
  switch (node.kind) {
    case 'site':
      return [
        ...premises.buildings.map(b => ({ kind: 'building' as const, id: b.id, name: b.name })),
        ...zones(z => z.site_id === id),
        ...assets(a => a.site_id === id),
        ...devices(d => !d.floor_id && !d.zone_id && !d.asset_id),
        ...gateways(g => !g.floor_id),
      ];
    case 'building':
      return floorStack(premises, id).map(f => ({ kind: 'floor' as const, id: f.id, name: f.name, meta: f.floor_number != null && f.floor_number !== '' ? <span className="tree-meta">L{f.floor_number}</span> : null }));
    case 'floor':
      return [...zones(z => z.floor_id === id), ...assets(a => a.floor_id === id), ...devices(d => d.floor_id === id && !d.zone_id && !d.asset_id), ...gateways(g => g.floor_id === id)];
    case 'zone':
      return [...assets(a => a.zone_id === id), ...devices(d => d.zone_id === id && !d.asset_id)];
    case 'asset':
      return devices(d => d.asset_id === id);
    default:
      return [];
  }
}

/** Keys of the containers above a selection, so it can be revealed. */
export function ancestorKeys(premises: Premises, selection: Selection): string[] {
  if (!selection) return [];
  const keys: string[] = [`site:${premises.site.id}`];
  let floorId: string | null | undefined; let zoneId: string | null | undefined; let assetId: string | null | undefined;
  if (selection.kind === 'device') {
    const device = premises.devices.find(d => d.device_id === selection.id);
    floorId = device?.floor_id; zoneId = device?.zone_id; assetId = device?.asset_id;
  } else if (selection.kind === 'gateway') floorId = premises.gateways.find(g => g.id === selection.id)?.floor_id;
  else if (selection.kind === 'asset') {
    const asset = premises.assets.find(a => a.id === selection.id);
    zoneId = asset?.zone_id; floorId = asset?.floor_id;
  } else if (selection.kind === 'zone') floorId = premises.zones.find(z => z.id === selection.id)?.floor_id;
  else if (selection.kind === 'floor') floorId = selection.id;
  if (zoneId && !floorId) floorId = premises.zones.find(z => z.id === zoneId)?.floor_id;
  if (assetId) keys.push(`asset:${assetId}`);
  if (zoneId) keys.push(`zone:${zoneId}`);
  if (floorId) {
    keys.push(`floor:${floorId}`);
    const buildingId = premises.floors.find(f => f.id === floorId)?.building_id;
    if (buildingId) keys.push(`building:${buildingId}`);
  }
  if (selection.kind === 'building') keys.push(`building:${selection.id}`);
  return keys;
}

/** Link targets for the navigator on building, asset and device pages. */
export function pageHref(premises: Premises, node: { kind: NodeKind; id: string }): string {
  const siteId = premises.site.id;
  switch (node.kind) {
    case 'site':
      return `/premises?site=${encodeURIComponent(siteId)}`;
    case 'building':
      return buildingHref(siteId, node.id);
    case 'floor': {
      const floor = premises.floors.find(f => f.id === node.id);
      return floor ? `${buildingHref(siteId, floor.building_id)}?floor=${encodeURIComponent(node.id)}` : `/premises?site=${encodeURIComponent(siteId)}`;
    }
    case 'zone': {
      const zone = premises.zones.find(z => z.id === node.id);
      const floor = premises.floors.find(f => f.id === zone?.floor_id);
      return floor
        ? `${buildingHref(siteId, floor.building_id)}?floor=${encodeURIComponent(floor.id)}&zone=${encodeURIComponent(node.id)}`
        : `/premises?site=${encodeURIComponent(siteId)}&select=zone:${encodeURIComponent(node.id)}`;
    }
    case 'asset':
      return assetHref(siteId, node.id);
    case 'device':
      return deviceHref(siteId, node.id);
    case 'gateway':
      return `/premises?site=${encodeURIComponent(siteId)}&select=gateway:${encodeURIComponent(node.id)}`;
  }
}

/**
 * The site's resource tree. In the editor rows select in place (onSelect);
 * on building, asset and device pages rows are links (linkTo).
 */
export default function ResourceTree({
  premises,
  selection,
  onSelect,
  linkTo,
}: {
  premises: Premises;
  selection: Selection;
  onSelect?: (selection: Selection) => void;
  linkTo?: (node: { kind: NodeKind; id: string }) => string;
}) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(ancestorKeys(premises, selection).concat(`site:${premises.site.id}`)));
  // Reveal the selection when it changes (e.g. picked on the map).
  const revealKey = selection ? key(selection) : '';
  useEffect(() => {
    if (!revealKey) return;
    setOpen(previous => new Set([...previous, ...ancestorKeys(premises, selection)]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealKey]);

  const toggle = (nodeKey: string) =>
    setOpen(previous => {
      const next = new Set(previous);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });

  function render(node: TreeNode, depth: number): ReactNode {
    const nodeKey = key(node);
    const children = childrenOf(premises, node);
    const expanded = open.has(nodeKey);
    const selected = !!selection && key(selection) === nodeKey;
    const content = (
      <>
        {children.length ? (
          <span
            className={`tree-twisty${expanded ? ' open' : ''}`}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              toggle(nodeKey);
            }}
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        ) : (
          <span className="tree-twisty" aria-hidden="true" />
        )}
        <Icon name={ICONS[node.kind]} />
        <span className="tree-label">{node.name}</span>
        {node.meta}
      </>
    );
    const style = { '--depth': depth } as React.CSSProperties;
    return (
      <li key={nodeKey} role="treeitem" aria-expanded={children.length ? expanded : undefined} aria-selected={selected}>
        {linkTo ? (
          <Link className="tree-row" href={linkTo(node)} style={style} aria-selected={selected} aria-current={selected ? 'page' : undefined}>
            {content}
          </Link>
        ) : (
          <button
            type="button"
            className="tree-row"
            style={style}
            aria-selected={selected}
            onClick={() => {
              onSelect?.({ kind: node.kind, id: node.id });
              if (children.length && !expanded) toggle(nodeKey);
            }}
          >
            {content}
          </button>
        )}
        {expanded && children.length > 0 && <ul role="group">{children.map(child => render(child, depth + 1))}</ul>}
      </li>
    );
  }

  return (
    <ul className="tree" role="tree" aria-label={`Resources of ${premises.site.name}`}>
      {render({ kind: 'site', id: premises.site.id, name: premises.site.name }, 0)}
    </ul>
  );
}
