import Link from 'next/link';
import { formatCount, plural } from '@/lib/format';
import { Icon } from '@/components/layout/icons';
import type { PortfolioSummary } from './types';

const SEGMENT_COLORS = ['var(--ok)', 'var(--caution)', 'var(--err)', 'var(--neutral)'];
const SEGMENT_LABELS = ['Online', 'Stale', 'Offline', 'Never connected'];

export function ConnectivityPanel({ data }: { data: PortfolioSummary | null }) {
  const devices = data?.devices;
  const percentage = devices?.total ? Math.round((devices.online / devices.total) * 100) : 0;
  const states = [devices?.online, devices?.stale, devices?.offline, devices?.never_connected];

  const hasIssues =
    data &&
    (devices!.active_alarms > 0 ||
      devices!.offline + devices!.stale > 0 ||
      !data.gateways || data.gateways.offline + data.gateways.unknown > 0 ||
      devices!.never_connected > 0);

  return (
    <section className="dashboard-grid">
      <article className="panel">
        <div className="panel-heading">
          <h2>Device connectivity</h2>
          <strong>{data ? `${percentage}% online` : '—'}</strong>
        </div>
        <p>
          {devices?.total
            ? 'Share of enrolled devices reporting on schedule.'
            : data
              ? 'Add a building and enroll a device to start monitoring.'
              : 'Waiting for connection data.'}
        </p>
        <div
          className="connectivity-bar"
          role="img"
          aria-label={data ? `${percentage}% of devices online` : 'Connection data unavailable'}
        >
          {states.map((value, index) => (
            <span
              key={SEGMENT_LABELS[index]}
              style={{
                width: `${devices?.total ? ((value || 0) / devices.total) * 100 : 0}%`,
                background: SEGMENT_COLORS[index],
              }}
            />
          ))}
        </div>
        <ul className="connectivity-legend">
          {SEGMENT_LABELS.map((label, index) => (
            <li key={label}>
              <span>
                <i style={{ background: SEGMENT_COLORS[index] }} aria-hidden="true" />
                {label}
              </span>
              <strong>{formatCount(states[index])}</strong>
            </li>
          ))}
        </ul>
      </article>

      <article className="panel">
        <div className="panel-heading">
          <h2>Needs attention</h2>
        </div>
        {!data ? (
          <p>Actions will appear after your portfolio loads.</p>
        ) : (
          <div className="attention-list">
            {devices!.active_alarms > 0 && (
              <Link className="attention-item" data-tone="bad" href="/admin/alarms">
                {plural(devices!.active_alarms, 'device')} with active alarms
              </Link>
            )}
            {devices!.offline + devices!.stale > 0 && (
              <Link className="attention-item" href="/device-capabilities-manager">
                {plural(devices!.offline + devices!.stale, 'device')} offline or stale
              </Link>
            )}
            {!!data.gateways?.offline && (
              <Link className="attention-item" href="/gateway-monitor">
                {plural(data.gateways.offline, 'gateway')} offline
              </Link>
            )}
            {(!data.gateways || data.gateways.unknown > 0) && (
              <Link className="attention-item" data-tone="neutral" href="/gateway-monitor">
                {data.gateways ? `${plural(data.gateways.unknown, 'gateway')} with unknown connection status` : 'Gateway data unavailable'}
              </Link>
            )}
            {devices!.never_connected > 0 && (
              <Link className="attention-item" data-tone="neutral" href="/device-capabilities-manager">
                {plural(devices!.never_connected, 'device')} never connected
              </Link>
            )}
            {!hasIssues && (
              <p className="attention-ok">
                <Icon name="check" />
                {devices!.total
                  ? 'All clear: no active alarms or connection issues.'
                  : 'Start with your estate, then add gateways and devices.'}
              </p>
            )}
          </div>
        )}
      </article>
    </section>
  );
}
