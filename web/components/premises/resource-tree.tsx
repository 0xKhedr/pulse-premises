'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Icon, type IconName } from '@/components/layout/icons';
import { assetHref, buildingHref, deviceHref } from './data';
import { resolveDeviceState, type DeviceMapState } from './map-helpers';
import { floorStack, type NodeKind, type Premises, type Selection } from './types';

type TreeNode = {
  kind: NodeKind;
  id: string;
  name: string;
  statusIcon?: 'warn' | 'err' | 'caution' | null;
  statusTitle?: string;
  meta?: ReactNode;
};

const ICONS: Record<NodeKind, IconName> = {
  site: 'site',
  building: 'building',
  floor: 'map',
  zone: 'zone',
  asset: 'cube',
  device: 'device',
  gateway: 'gateway',
};
const key = (node: { kind: NodeKind; id: string }) => `${node.kind}:${node.id}`;

function worstDeviceStatus(devices: Premises['devices']): { icon: 'warn' | 'err' | 'caution' | null; title?: string } {
  let hasWarn = false;
  let hasErr = false;
  let hasCaution = false;
  for (const device of devices) {
    const state: DeviceMapState = resolveDeviceState(device);
    if (state === 'alert') hasWarn = true;
    else if (state === 'offline') hasErr = true;
    else if (state === 'stale') hasCaution = true;
  }
  if (hasWarn) return { icon: 'warn', title: 'Attention required' };
  if (hasErr) return { icon: 'err', title: 'Offline device' };
  if (hasCaution) return { icon: 'caution', title: 'Stale readings' };
  return { icon: null };
}

/** Children of a node, in tree order. Devices sit in their deepest container. */
function childrenOf(premises: Premises, node: TreeNode): TreeNode[] {
  const id = node.id;
  const devices = (match: (d: Premises['devices'][number]) => boolean) =>
    premises.devices.filter(match).map(device => {
      const state = resolveDeviceState(device);
      const statusIcon: TreeNode['statusIcon'] =
        state === 'alert' ? 'warn' : state === 'offline' ? 'err' : state === 'stale' ? 'caution' : null;
      return {
        kind: 'device' as const,
        id: device.device_id,
        name: device.label || device.device_id,
        statusIcon,
        statusTitle: state === 'alert' ? (device.alarm_message || 'Alert') : state,
      };
    });
  const gateways = (match: (g: Premises['gateways'][number]) => boolean) =>
    premises.gateways.filter(match).map(g => ({
      kind: 'gateway' as const,
      id: g.id ?? g.gateway_id,
      name: g.name || g.gateway_id,
      statusIcon: g.status === 'offline' ? ('err' as const) : null,
      statusTitle: g.status || undefined,
    }));
  const assets = (match: (a: Premises['assets'][number]) => boolean) =>
    premises.assets.filter(match).map(a => {
      const summary = worstDeviceStatus(premises.devices.filter(d => d.asset_id === a.id));
      return { kind: 'asset' as const, id: a.id, name: a.name, statusIcon: summary.icon, statusTitle: summary.title };
    });
  const zones = (match: (z: Premises['zones'][number]) => boolean) =>
    premises.zones.filter(match).map(z => {
      const summary = worstDeviceStatus(premises.devices.filter(d => d.zone_id === z.id));
      return { kind: 'zone' as const, id: z.id, name: z.name, statusIcon: summary.icon, statusTitle: summary.title };
    });

  switch (node.kind) {
    case 'site':
      return [
        ...premises.buildings.map(b => {
          const floorIds = new Set(premises.floors.filter(f => f.building_id === b.id).map(f => f.id));
          const summary = worstDeviceStatus(premises.devices.filter(d => d.floor_id && floorIds.has(d.floor_id)));
          return { kind: 'building' as const, id: b.id, name: b.name, statusIcon: summary.icon, statusTitle: summary.title };
        }),
        ...zones(z => z.site_id === id),
        ...assets(a => a.site_id === id),
        ...devices(d => !d.floor_id && !d.zone_id && !d.asset_id),
        ...gateways(g => !g.floor_id),
      ];
    case 'building':
      return floorStack(premises, id).map(f => {
        const summary = worstDeviceStatus(premises.devices.filter(d => d.floor_id === f.id));
        return {
          kind: 'floor' as const,
          id: f.id,
          name: f.name,
          statusIcon: summary.icon,
          statusTitle: summary.title,
        };
      });
    case 'floor':
      return [
        ...zones(z => z.floor_id === id),
        ...assets(a => a.floor_id === id && !a.zone_id),
        ...devices(d => d.floor_id === id && !d.zone_id && !d.asset_id),
        ...gateways(g => g.floor_id === id),
      ];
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
  let floorId: string | null | undefined;
  let zoneId: string | null | undefined;
  let assetId: string | null | undefined;
  if (selection.kind === 'device') {
    const device = premises.devices.find(d => d.device_id === selection.id);
    floorId = device?.floor_id;
    zoneId = device?.zone_id;
    assetId = device?.asset_id;
  } else if (selection.kind === 'gateway') {
    floorId = premises.gateways.find(g => g.id === selection.id)?.floor_id;
  } else if (selection.kind === 'asset') {
    const asset = premises.assets.find(a => a.id === selection.id);
    zoneId = asset?.zone_id;
    floorId = asset?.floor_id;
  } else if (selection.kind === 'zone') {
    floorId = premises.zones.find(z => z.id === selection.id)?.floor_id;
  } else if (selection.kind === 'floor') {
    floorId = selection.id;
  }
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

function StatusGlyph({ status, title }: { status?: 'warn' | 'err' | 'caution' | null; title?: string }) {
  if (!status) return null;
  if (status === 'warn') {
    return (
      <span className="tree-status-icon warn" title={title}>
        <Icon name="warning" size={16} />
      </span>
    );
  }
  if (status === 'err') {
    return (
      <span className="tree-status-icon err" title={title}>
        <Icon name="signalOff" size={16} />
      </span>
    );
  }
  return (
    <span className="tree-status-icon caution" title={title}>
      <Icon name="time" size={16} />
    </span>
  );
}

/**
 * The site's resource tree in Carbon 1g style.
 * Supports optional live search filtering (`query`) and rolls up exceptions quietly.
 */
export default function ResourceTree({
  premises,
  selection,
  onSelect,
  linkTo,
  query = '',
}: {
  premises: Premises;
  selection: Selection;
  onSelect?: (selection: Selection) => void;
  linkTo?: (node: { kind: NodeKind; id: string }) => string;
  query?: string;
}) {
  const [open, setOpen] = useState<Set<string>>(() => {
    const initial = new Set(ancestorKeys(premises, selection).concat(`site:${premises.site.id}`));
    // Open the first building by default so floors are immediately visible like 1g.
    if (premises.buildings[0]) initial.add(`building:${premises.buildings[0].id}`);
    return initial;
  });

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

  const trimmed = query.trim().toLowerCase();

  function matchesSubtree(node: TreeNode): boolean {
    if (!trimmed) return true;
    if (node.name.toLowerCase().includes(trimmed) || node.id.toLowerCase().includes(trimmed)) return true;
    return childrenOf(premises, node).some(child => matchesSubtree(child));
  }

  function render(node: TreeNode, depth: number): ReactNode {
    if (trimmed && !matchesSubtree(node)) return null;
    const nodeKey = key(node);
    const allChildren = childrenOf(premises, node);
    const visibleChildren = trimmed ? allChildren.filter(matchesSubtree) : allChildren;
    const expanded = trimmed ? true : open.has(nodeKey);
    const selected = !!selection && key(selection) === nodeKey;
    const isLeaf = allChildren.length === 0;

    const content = (
      <>
        {allChildren.length ? (
          <span
            className="tree-twisty"
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              toggle(nodeKey);
            }}
            aria-hidden="true"
          >
            <Icon name={expanded ? 'caretDown' : 'caretRight'} size={16} />
          </span>
        ) : (
          <span className="tree-twisty" aria-hidden="true" />
        )}
        <Icon name={ICONS[node.kind]} size={16} />
        <span className="tree-label">{node.name}</span>
        {node.meta}
        <StatusGlyph status={node.statusIcon} title={node.statusTitle} />
      </>
    );

    const style = { '--depth': depth } as React.CSSProperties;
    return (
      <li key={nodeKey} role="treeitem" aria-expanded={allChildren.length ? expanded : undefined} aria-selected={selected}>
        {linkTo ? (
          <Link
            className="tree-row"
            href={linkTo(node)}
            style={style}
            data-leaf={isLeaf ? 'true' : undefined}
            aria-selected={selected}
            aria-current={selected ? 'page' : undefined}
          >
            {content}
          </Link>
        ) : (
          <button
            type="button"
            className="tree-row"
            style={style}
            data-leaf={isLeaf ? 'true' : undefined}
            aria-selected={selected}
            onClick={() => {
              onSelect?.({ kind: node.kind, id: node.id });
              if (allChildren.length && !expanded) toggle(nodeKey);
            }}
          >
            {content}
          </button>
        )}
        {expanded && visibleChildren.length > 0 && <ul role="group">{visibleChildren.map(child => render(child, depth + 1))}</ul>}
      </li>
    );
  }

  return (
    <ul className="tree" role="tree" aria-label={`Resources of ${premises.site.name}`}>
      {render({ kind: 'site', id: premises.site.id, name: premises.site.name }, 0)}
    </ul>
  );
}
