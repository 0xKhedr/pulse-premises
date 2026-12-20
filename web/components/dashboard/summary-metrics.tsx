import Link from 'next/link';
import { formatCount, plural } from '@/lib/format';
import type { PortfolioSummary } from './types';

type Tone = 'good' | 'warn' | 'bad' | undefined;

export function SummaryMetrics({ data, loading }: { data: PortfolioSummary | null; loading: boolean }) {
  const devices = data?.devices;
  const gateways = data?.gateways;
  const items: Array<{ label: string; value: string; caption: string; href: string; link: string; tone: Tone }> = [
    {
      label: 'Devices online',
      value: formatCount(devices?.online),
      caption: `of ${plural(devices?.total, 'device')}`,
      href: '/device-capabilities-manager',
      link: 'View devices',
      tone: devices && devices.total > 0 && devices.online < devices.total ? 'warn' : undefined,
    },
    {
      label: 'Gateways online',
      value: formatCount(gateways?.stats_available ? gateways.online : null),
      caption: `of ${plural(gateways?.total, 'gateway')}`,
      href: '/gateway-monitor',
      link: 'View gateways',
      tone: gateways && gateways.total > 0 && gateways.online < gateways.total ? 'warn' : undefined,
    },
    {
      label: 'Active alarms',
      value: formatCount(devices?.active_alarms),
      caption: devices?.active_alarms ? 'Awaiting acknowledgement' : 'No open alarms',
      href: '/admin/alarms',
      link: 'Review alarms',
      tone: devices ? (devices.active_alarms > 0 ? 'bad' : 'good') : undefined,
    },
    {
      label: 'Managed buildings',
      value: formatCount(data?.buildings),
      caption: `${plural(data?.sites, 'site')} · ${plural(data?.zones, 'zone')} · ${plural(data?.assets, 'asset')}`,
      href: '/premises',
      link: 'Edit premises',
      tone: undefined,
    },
  ];

  return (
    <section className="summary-grid" aria-label="Portfolio status" aria-busy={loading}>
      {items.map(item => (
        <article className="metric-card" key={item.label} data-tone={item.tone}>
          <p>{item.label}</p>
          <div className="metric-value-row">
            <strong>{item.value}</strong>
          </div>
          <p>{item.caption}</p>
          <Link href={item.href}>{item.link}</Link>
        </article>
      ))}
    </section>
  );
}
