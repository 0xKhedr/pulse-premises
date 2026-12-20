import type { TtsGateway } from '../premises/data';

export type GatewayConnectionStats = {
  connected_at?: string;
  disconnected_at?: string;
  last_status_received_at?: string;
  last_uplink_received_at?: string;
  uplink_count?: string | number;
  downlink_count?: string | number;
};

export function summarizeGateways(gateways: TtsGateway[], stats: Record<string, GatewayConnectionStats> | null) {
  const latest = (values: Array<string | undefined>) => values
    .filter((value): value is string => !!value && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  const count = (value?: string | number) => value == null ? null : Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
  const items = gateways.map(gateway => {
    const s = stats?.[gateway.ids.gateway_id];
    const status = !s ? 'unknown' as const : s.connected_at && (!s.disconnected_at || Date.parse(s.connected_at) > Date.parse(s.disconnected_at)) ? 'online' as const : 'offline' as const;
    return {
      id: gateway.ids.gateway_id,
      name: gateway.name || gateway.ids.gateway_id,
      status,
      last_seen: latest([s?.last_status_received_at, s?.last_uplink_received_at, s?.connected_at]),
      last_uplink: latest([s?.last_uplink_received_at]),
      uplinks: count(s?.uplink_count),
      downlinks: count(s?.downlink_count),
    };
  });
  const priority = { offline: 0, unknown: 1, online: 2 };
  items.sort((a, b) => priority[a.status] - priority[b.status] || a.name.localeCompare(b.name));
  // A missing counter is unavailable, rather than evidence of zero traffic.
  const total = (key: 'uplinks' | 'downlinks') => items.some(item => item[key] == null) ? null : items.reduce((sum, item) => sum + item[key]!, 0);
  return {
    total: items.length,
    online: items.filter(item => item.status === 'online').length,
    offline: items.filter(item => item.status === 'offline').length,
    unknown: items.filter(item => item.status === 'unknown').length,
    uplinks: total('uplinks'),
    downlinks: total('downlinks'),
    last_uplink: latest(items.map(item => item.last_uplink ?? undefined)),
    stats_available: stats !== null,
    items,
  };
}

export type GatewaySummary = ReturnType<typeof summarizeGateways>;
