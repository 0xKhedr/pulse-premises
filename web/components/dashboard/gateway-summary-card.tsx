import Link from 'next/link';
import { formatCount, formatTimestamp } from '@/lib/format';
import type { PortfolioSummary } from './types';

export function GatewaySummaryCard({ data, loading }: { data: PortfolioSummary | null; loading: boolean }) {
  const gateways = data?.gateways;
  const items = gateways?.items.slice(0, 5) ?? [];
  return (
    <section className="panel gateway-summary" aria-labelledby="gateway-summary-title" aria-busy={loading}>
      <div className="panel-heading">
        <h2 id="gateway-summary-title">Gateways summary</h2>
        <Link href="/gateway-monitor">View all gateways</Link>
      </div>
      {!data ? <p>Loading gateway information…</p> : !gateways ? (
        <p role="status">Gateway information is unavailable. Try refreshing or open the gateway monitor.</p>
      ) : gateways.total === 0 ? (
        <p>No gateways registered yet. Open the gateway monitor to review connections and register a gateway.</p>
      ) : (
        <>
          <dl className="gateway-summary-counts">
            <div><dt>Registered</dt><dd>{formatCount(gateways.total)}</dd></div>
            <div data-state="online"><dt>Online</dt><dd>{formatCount(gateways.online)}</dd></div>
            <div data-state="offline"><dt>Offline</dt><dd>{formatCount(gateways.offline)}</dd></div>
            <div><dt>Unknown status</dt><dd>{formatCount(gateways.unknown)}</dd></div>
          </dl>
          {!gateways.stats_available && <p role="status">Connection statistics are unavailable. Gateway status and traffic could not be verified.</p>}
          <div className="gateway-summary-details">
            <div>
              <dl className="gateway-summary-traffic">
                <div><dt>Uplinks</dt><dd>{formatCount(gateways.uplinks)}</dd></div>
                <div><dt>Downlinks</dt><dd>{formatCount(gateways.downlinks)}</dd></div>
                <div><dt>Latest uplink</dt><dd>{gateways.last_uplink ? <time dateTime={gateways.last_uplink}>{formatTimestamp(gateways.last_uplink)}</time> : 'Unavailable'}</dd></div>
              </dl>
              <p className="muted">Traffic totals are reported by the gateway server for current connections.</p>
            </div>
            <div>
              <p className="gateway-summary-caption">{gateways.total > items.length ? `Showing ${items.length} of ${formatCount(gateways.total)} gateways` : 'Gateway connections'} · Offline first</p>
              <div className="table-wrap">
                <table aria-label="Gateway connection summary">
                  <thead><tr><th scope="col">Gateway</th><th scope="col">Status</th><th scope="col">Last activity</th></tr></thead>
                  <tbody>{items.map(gateway => (
                    <tr key={gateway.id}>
                      <td><strong>{gateway.name}</strong>{gateway.name !== gateway.id && <small>{gateway.id}</small>}</td>
                      <td><span className={`status-pill ${gateway.status}`}>{gateway.status === 'online' ? 'Online' : gateway.status === 'offline' ? 'Offline' : 'Unknown'}</span></td>
                      <td>{gateway.last_seen ? <time dateTime={gateway.last_seen}>{formatTimestamp(gateway.last_seen)}</time> : 'Unavailable'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
