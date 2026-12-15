'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { gatewayStats, listSiteDevices, type TtsGateway } from '@/components/premises/data';
import { resolveDeviceState } from '@/components/premises/map-helpers';
import type { PortfolioSummary } from './types';
import { SummaryMetrics } from './summary-metrics';
import { ConnectivityPanel } from './connectivity-panel';
import { ManagementTools } from './management-tools';
import { Icon } from '@/components/layout/icons';

export default function Dashboard() {
  const { sites, loaded: sitesLoaded } = useSite();
  const [data, setData] = useState<PortfolioSummary | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [expired, setExpired] = useState(false);
  const [updated, setUpdated] = useState<Date | null>(null);
  const pending = useRef<AbortController | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const [siteResults, gatewaysResp] = await Promise.all([
        Promise.all(
          sites.map(async site => {
            const [buildings, floors, zones, assets, devices] = await Promise.all([
              requestJson<{ buildings?: unknown[] }>(pulse('applications', site.id, 'buildings')).catch(() => ({ buildings: [] })),
              requestJson<{ floors?: unknown[] }>(pulse('applications', site.id, 'floors')).catch(() => ({ floors: [] })),
              requestJson<{ zones?: unknown[] }>(pulse('applications', site.id, 'zones')).catch(() => ({ zones: [] })),
              requestJson<{ assets?: unknown[] }>(pulse('applications', site.id, 'assets')).catch(() => ({ assets: [] })),
              listSiteDevices(site.id, 'dashboard').catch(() => []),
            ]);
            return {
              buildings: buildings.buildings?.length ?? 0,
              floors: floors.floors?.length ?? 0,
              zones: zones.zones?.length ?? 0,
              assets: assets.assets?.length ?? 0,
              devices,
            };
          }),
        ),
        requestJson<{ gateways?: TtsGateway[] }>(`${tts('gateways')}?field_mask=name&limit=1000`).catch(() => ({ gateways: [] })),
      ]);

      const gateways = gatewaysResp.gateways ?? [];
      const stats = await gatewayStats(gateways.map(g => g.ids.gateway_id));

      const summary: PortfolioSummary = {
        sites: sites.length,
        buildings: 0,
        floors: 0,
        zones: 0,
        assets: 0,
        devices: { total: 0, online: 0, stale: 0, offline: 0, never_connected: 0, active_alarms: 0 },
        gateways: { total: gateways.length, online: 0, offline: 0, errors: 0 },
      };

      for (const site of siteResults) {
        summary.buildings += site.buildings;
        summary.floors += site.floors;
        summary.zones += site.zones;
        summary.assets += site.assets;
        for (const device of site.devices) {
          summary.devices.total += 1;
          if (device.alarm_active) summary.devices.active_alarms += 1;
          const state = resolveDeviceState(device);
          if (state === 'online' || state === 'alert') summary.devices.online += 1;
          else if (state === 'stale') summary.devices.stale += 1;
          else if (state === 'offline') summary.devices.offline += 1;
          else summary.devices.never_connected += 1;
        }
      }

      for (const gw of gateways) {
        const s = stats[gw.ids.gateway_id];
        if (s?.connected_at && !s.disconnected_at) summary.gateways.online += 1;
        else summary.gateways.offline += 1;
      }

      if (controller.signal.aborted || signal?.aborted) return;
      setData(summary);
      setUpdated(new Date());
      setError('');
      setExpired(false);
    } catch (err) {
      if (!controller.signal.aborted && !signal?.aborted) {
        setError(err instanceof Error ? err.message : 'Unable to load the portfolio.');
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (!signal?.aborted) setLoading(false);
      }
    }
  }, [sites]);

  useEffect(() => {
    if (!sitesLoaded) return;
    const controller = new AbortController();
    const refresh = () => {
      if (!document.hidden) void load(controller.signal);
    };
    refresh();
    const timer = setInterval(refresh, 30000);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [sitesLoaded, load]);

  return (
    <>
      <section className="page-heading">
        <div>
          <h1>Operations overview</h1>
          <p>Live status across your buildings, devices and gateways.</p>
        </div>
        <div className="heading-actions">
          <button className="secondary-button" disabled={loading || expired} onClick={() => void load()}>
            <Icon name="refresh" />
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <Link className="primary-button" href="/premises">
            <Icon name="map" />
            Edit premises
          </Link>
        </div>
      </section>

      <p className="status-line" role="status" data-state={updated ? 'live' : 'pending'}>
        {updated ? `Last updated ${updated.toLocaleTimeString()} · refreshes every 30 s` : 'Connecting to your portfolio…'}
      </p>
      {error && (
        <p className="summary-notice" role="alert">
          {error} {data && 'Showing the last successful snapshot.'}{' '}
          {expired && <a href="/login?next=%2Fadmin">Sign in again</a>}
        </p>
      )}

      <SummaryMetrics data={data} loading={loading} />
      <ConnectivityPanel data={data} />
      <ManagementTools />

      <footer className="page-footer">
        <span>Smart Building · Operations console</span>
      </footer>
    </>
  );
}
