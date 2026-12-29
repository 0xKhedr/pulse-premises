'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { pulse, requestJson } from '@/lib/api-client';
import { usePulseEvents } from '@/lib/use-events';
import { useSite } from '@/components/layout/site-context';
import { Icon } from '@/components/layout/icons';
import { Flash, PageHeader, type FlashMessage } from '@/components/ui/resource';

type TabKey = 'overview' | 'energy' | 'environment' | 'occupancy' | 'safety' | 'reports' | 'settings';
type RangeKey = '1h' | '24h' | '7d' | '30d' | 'custom';
type Point = [number, number];

type KpiValue = {
  value: number | string | null;
  unit?: string;
  currency?: string;
  state?: string;
  status?: string | null;
  n?: number;
  generated_kwh?: number;
  unavailable_reason?: string | null;
  comparison?: { available: boolean; previous?: number; diff?: number; pct?: number | null; unit?: string };
};

type TouWindow = { from: string; to: string; rate: number };

type DashboardSettings = {
  thresholds: {
    temperature: { low?: number; warn?: number; crit?: number };
    humidity: { low?: number; warn?: number; crit?: number };
    co2: { warn?: number; crit?: number };
    pm25: { warn?: number; crit?: number };
    approach_fraction?: number;
  };
  tariff: { currency: string; tariff_type: 'flat' | 'time_of_use'; rate_per_kwh: number | null; tou?: TouWindow[] };
  freshness_seconds: number;
  timezone: string;
  zone_capacities?: Record<string, number>;
};

type ScopeOptions = {
  buildings: Array<{ id: string; name: string }>;
  floors: Array<{ id: string; building_id: string; name: string }>;
  zones: Array<{ id: string; floor_id: string | null; name: string }>;
};

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'energy', label: 'Energy' },
  { key: 'environment', label: 'Environment' },
  { key: 'occupancy', label: 'Occupancy' },
  { key: 'safety', label: 'Safety' },
  { key: 'reports', label: 'Reports' },
  { key: 'settings', label: 'Settings' },
];

const RANGES: Array<{ key: RangeKey; label: string }> = [
  { key: '1h', label: 'Last 1h' },
  { key: '24h', label: 'Last 24h' },
  { key: '7d', label: 'Last 7d' },
  { key: '30d', label: 'Last 30d' },
  { key: 'custom', label: 'Custom range' },
];

const METRIC_LABELS: Record<string, string> = {
  temperature: 'Temperature',
  humidity: 'Humidity',
  co2: 'CO₂',
  pm25: 'PM2.5',
  occupancy: 'Occupancy',
  power_w: 'Power (W)',
  lux: 'Light (lux)',
  water_lpm: 'Water (L/min)',
};

/** Sentence-case metric label (design labels are never upper-cased). */
function metricLabel(key: string): string {
  return METRIC_LABELS[key] ?? key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');
}

function statePill(state?: string | null): string {
  const s = (state || '').toLowerCase();
  if (s === 'critical' || s === 'offline') return 'status-pill bad';
  if (s === 'warning' || s === 'approaching' || s === 'stale') return 'status-pill warn';
  if (s === 'normal' || s === 'live' || s === 'optimal') return 'status-pill online';
  return 'status-pill';
}

function formatKpi(k?: KpiValue): string {
  if (!k || k.value == null) return '—';
  const unit = k.unit ? ` ${k.unit}` : k.currency ? ` ${k.currency}` : '';
  return `${k.value}${unit}`;
}

function formatDelta(k?: KpiValue): string {
  if (k?.unavailable_reason) return k.unavailable_reason;
  const cmp = k?.comparison;
  const cmpText = cmp?.available
    ? (() => {
        const sign = (cmp.diff ?? 0) > 0 ? '+' : '';
        return cmp.pct != null ? `${sign}${cmp.pct}% vs prev` : `${sign}${cmp.diff} ${cmp.unit || ''} vs prev`;
      })()
    : '';
  if (k?.state === 'stale') {
    return cmpText ? `Last known · ${cmpText}` : 'Stale — last known reading';
  }
  if (cmpText) return cmpText;
  return k?.state === 'not_configured' ? 'Not configured' : k?.state === 'no_data' ? 'No data' : '';
}

/** SVG line chart with optional previous-period overlay, threshold lines, and abnormal spike dots. */
function LineChart({
  points,
  previous = [],
  abnormal = [],
  warn,
  crit,
  unit = '',
  color = '#0f62fe',
  height = 170,
}: {
  points: Point[];
  previous?: Point[];
  abnormal?: Point[];
  warn?: number | null;
  crit?: number | null;
  unit?: string;
  color?: string;
  height?: number;
}) {
  if (!points.length) {
    return <div className="empty-state" style={{ minHeight: height }}>No samples in this period.</div>;
  }
  const w = 540;
  const pad = { top: 14, right: 16, bottom: 26, left: 52 };
  const xs = points.map(p => p[0]);
  const ys = [
    ...points.map(p => p[1]),
    ...previous.map(p => p[1]),
    ...(warn != null ? [warn] : []),
    ...(crit != null ? [crit] : []),
  ];
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const sx = (x: number) => pad.left + ((x - minX) / spanX) * (w - pad.left - pad.right);
  const sy = (y: number) => pad.top + (1 - (y - minY) / spanY) * (height - pad.top - pad.bottom);

  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ');
  const area = `${path} L${sx(points[points.length - 1][0]).toFixed(1)},${height - pad.bottom} L${sx(points[0][0]).toFixed(1)},${height - pad.bottom} Z`;

  // Shift previous period timestamps onto current x-axis for direct visual overlay.
  let prevPath = '';
  if (previous.length >= 2) {
    const pMinX = Math.min(...previous.map(p => p[0]));
    const pSpanX = Math.max(...previous.map(p => p[0])) - pMinX || 1;
    prevPath = previous
      .map((p, i) => {
        const mappedX = pad.left + ((p[0] - pMinX) / pSpanX) * (w - pad.left - pad.right);
        return `${i === 0 ? 'M' : 'L'}${mappedX.toFixed(1)},${sy(p[1]).toFixed(1)}`;
      })
      .join(' ');
  }

  const fmtTime = (sec: number) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <svg viewBox={`0 0 ${w} ${height}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label="Time series chart">
      <line x1={pad.left} y1={pad.top} x2={pad.left} y2={height - pad.bottom} stroke="var(--line)" />
      <line x1={pad.left} y1={height - pad.bottom} x2={w - pad.right} y2={height - pad.bottom} stroke="var(--line)" />
      {warn != null && (
        <>
          <line x1={pad.left} y1={sy(warn)} x2={w - pad.right} y2={sy(warn)} stroke="#f59e0b" strokeDasharray="4 4" strokeWidth="1.2" />
          <text x={w - pad.right} y={sy(warn) - 3} textAnchor="end" fontSize="10" fill="#b45309">warn {warn}</text>
        </>
      )}
      {crit != null && (
        <>
          <line x1={pad.left} y1={sy(crit)} x2={w - pad.right} y2={sy(crit)} stroke="#da1e28" strokeDasharray="4 4" strokeWidth="1.2" />
          <text x={w - pad.right} y={sy(crit) - 3} textAnchor="end" fontSize="10" fill="#da1e28">crit {crit}</text>
        </>
      )}
      <text x={pad.left - 6} y={pad.top + 8} textAnchor="end" fontSize="11" fill="var(--muted)">{maxY.toFixed(1)}{unit ? ` ${unit}` : ''}</text>
      <text x={pad.left - 6} y={height - pad.bottom} textAnchor="end" fontSize="11" fill="var(--muted)">{minY.toFixed(1)}</text>
      <text x={pad.left} y={height - 6} textAnchor="start" fontSize="11" fill="var(--muted)">{fmtTime(minX)}</text>
      <text x={w - pad.right} y={height - 6} textAnchor="end" fontSize="11" fill="var(--muted)">{fmtTime(maxX)}</text>
      {prevPath && <path d={prevPath} fill="none" stroke="var(--muted)" strokeWidth="1.4" strokeDasharray="4 4" opacity="0.7" />}
      <path d={area} fill={color} fillOpacity="0.1" />
      <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
      {abnormal.map(([t, v], idx) => (
        <circle key={idx} cx={sx(t)} cy={sy(v)} r="4" fill="#da1e28" stroke="#fff" strokeWidth="1.5">
          <title>{`Abnormal spike: ${v} ${unit}`}</title>
        </circle>
      ))}
    </svg>
  );
}

/** Vertical bar chart for daily kWh or 24-hour occupancy profiles. */
function VerticalBarChart({ items, unit = '', color = '#0f62fe', height = 160 }: { items: Array<[string | number, number]>; unit?: string; color?: string; height?: number }) {
  if (!items.length || items.every(([, v]) => v === 0)) {
    return <div className="empty-state" style={{ minHeight: height }}>No samples in this period.</div>;
  }
  const w = 540;
  const pad = { top: 14, right: 12, bottom: 26, left: 46 };
  const maxV = Math.max(...items.map(([, v]) => v), 1);
  const innerW = w - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const barW = Math.max(4, innerW / items.length - 4);
  const step = Math.max(1, Math.ceil(items.length / 8));

  return (
    <svg viewBox={`0 0 ${w} ${height}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label="Bar chart">
      <line x1={pad.left} y1={pad.top} x2={pad.left} y2={height - pad.bottom} stroke="var(--line)" />
      <line x1={pad.left} y1={height - pad.bottom} x2={w - pad.right} y2={height - pad.bottom} stroke="var(--line)" />
      <text x={pad.left - 6} y={pad.top + 8} textAnchor="end" fontSize="11" fill="var(--muted)">{maxV.toFixed(1)}{unit ? ` ${unit}` : ''}</text>
      <text x={pad.left - 6} y={height - pad.bottom} textAnchor="end" fontSize="11" fill="var(--muted)">0</text>
      {items.map(([label, val], idx) => {
        const x = pad.left + (idx * innerW) / items.length + 2;
        const h = (val / maxV) * innerH;
        const y = height - pad.bottom - h;
        return (
          <g key={String(label)}>
            <rect x={x} y={y} width={barW} height={h} rx="2" fill={color} fillOpacity="0.82">
              <title>{`${label}: ${val} ${unit}`}</title>
            </rect>
            {idx % step === 0 && (
              <text x={x + barW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--muted)">
                {String(label).slice(-5)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Scatter plot with optional linear regression trendline (Occupancy vs Power kW). */
function ScatterChart({
  points,
  regression,
  height = 180,
}: {
  points: Point[];
  regression?: { slope: number; intercept: number; r: number; show: boolean } | null;
  height?: number;
}) {
  if (!points.length) {
    return <div className="empty-state" style={{ minHeight: height }}>Needs overlapping occupancy and power readings.</div>;
  }
  const w = 540;
  const pad = { top: 14, right: 16, bottom: 28, left: 50 };
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const sx = (x: number) => pad.left + ((x - minX) / spanX) * (w - pad.left - pad.right);
  const sy = (y: number) => pad.top + (1 - (y - minY) / spanY) * (height - pad.top - pad.bottom);

  return (
    <div>
      <svg viewBox={`0 0 ${w} ${height}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label="Occupancy vs Power scatter plot">
        <line x1={pad.left} y1={pad.top} x2={pad.left} y2={height - pad.bottom} stroke="var(--line)" />
        <line x1={pad.left} y1={height - pad.bottom} x2={w - pad.right} y2={height - pad.bottom} stroke="var(--line)" />
        <text x={pad.left - 6} y={pad.top + 8} textAnchor="end" fontSize="11" fill="var(--muted)">{maxY.toFixed(2)} kW</text>
        <text x={pad.left - 6} y={height - pad.bottom} textAnchor="end" fontSize="11" fill="var(--muted)">{minY.toFixed(2)}</text>
        <text x={pad.left} y={height - 6} textAnchor="start" fontSize="11" fill="var(--muted)">{minX} people</text>
        <text x={w - pad.right} y={height - 6} textAnchor="end" fontSize="11" fill="var(--muted)">{maxX} people</text>
        {points.map(([x, y], i) => (
          <circle key={i} cx={sx(x)} cy={sy(y)} r="3.5" fill="#8a3ffc" fillOpacity="0.65" />
        ))}
        {regression?.show && (
          <line
            x1={sx(minX)}
            y1={sy(regression.slope * minX + regression.intercept)}
            x2={sx(maxX)}
            y2={sy(regression.slope * maxX + regression.intercept)}
            stroke="#0f62fe"
            strokeWidth="2"
          />
        )}
      </svg>
      {regression && (
        <p className="muted" style={{ margin: '6px 0 0', fontSize: 12 }}>
          Correlation r = <strong>{regression.r}</strong> · slope {regression.slope} kW/person
          {regression.show ? '' : ' (weak correlation; trendline hidden)'}
        </p>
      )}
    </div>
  );
}

/** Lightweight horizontal bar list for top consumers / zones. */
function BarList({ items, unit = '' }: { items: Array<[string, number]>; unit?: string }) {
  if (!items.length) return <div className="empty-state">No data available for this period.</div>;
  const max = Math.max(...items.map(([, v]) => v), 1);
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {items.map(([label, val]) => (
        <div key={label} style={{ display: 'grid', gap: 4 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
            <span>{label}</span>
            <strong>{val}{unit ? ` ${unit}` : ''}</strong>
          </div>
          <div style={{ height: 8, background: 'var(--gray-10)', borderRadius: 4, overflow: 'hidden' }}>
            <div style={{ width: `${Math.max(2, (val / max) * 100)}%`, height: '100%', background: 'var(--blue)' }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function DashboardsClient({ initialTab }: { initialTab?: string }) {
  const { siteId, sites } = useSite();
  const validTab = TABS.some(t => t.key === initialTab) ? (initialTab as TabKey) : 'overview';
  const [tab, setTab] = useState<TabKey>(validTab);
  const [range, setRange] = useState<RangeKey>('24h');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');

  useEffect(() => {
    if (initialTab && TABS.some(t => t.key === initialTab)) {
      setTab(initialTab as TabKey);
    }
  }, [initialTab]);

  // Premises scope filters
  const [scope, setScope] = useState<ScopeOptions>({ buildings: [], floors: [], zones: [] });
  const [buildingId, setBuildingId] = useState('');
  const [floorId, setFloorId] = useState('');
  const [zoneId, setZoneId] = useState('');

  const [sectionData, setSectionData] = useState<{ key: string; payload: Record<string, unknown> } | null>(null);
  const [settings, setSettings] = useState<DashboardSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState<FlashMessage>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const requestSeq = useRef(0);
  const eventTimer = useRef<number | undefined>(undefined);

  // Load building / floor / zone filter options whenever site changes.
  useEffect(() => {
    setBuildingId('');
    setFloorId('');
    setZoneId('');
    if (!siteId) {
      setScope({ buildings: [], floors: [], zones: [] });
      return;
    }
    void Promise.all([
      requestJson<{ buildings?: Array<{ ids: { building_id: string }; name: string }> }>(pulse('applications', siteId, 'buildings')).catch(() => ({ buildings: [] })),
      requestJson<{ floors?: Array<{ ids: { floor_id: string }; building_ids?: { building_id: string }; name: string }> }>(pulse('applications', siteId, 'floors')).catch(() => ({ floors: [] })),
      requestJson<{ zones?: Array<{ ids: { zone_id: string }; floor_ids?: { floor_id: string } | null; name: string }> }>(pulse('applications', siteId, 'zones')).catch(() => ({ zones: [] })),
    ]).then(([b, f, z]) => {
      setScope({
        buildings: (b.buildings ?? []).map(item => ({ id: item.ids.building_id, name: item.name })),
        floors: (f.floors ?? []).map(item => ({ id: item.ids.floor_id, building_id: item.building_ids?.building_id ?? '', name: item.name })),
        zones: (z.zones ?? []).map(item => ({ id: item.ids.zone_id, floor_id: item.floor_ids?.floor_id ?? null, name: item.name })),
      });
    });
  }, [siteId]);

  const queryParams = useMemo(() => {
    const p = new URLSearchParams();
    if (range === 'custom' && customStart && customEnd) {
      p.set('start', new Date(customStart).toISOString());
      p.set('end', new Date(customEnd).toISOString());
    } else {
      p.set('range', range === 'custom' ? '24h' : range);
    }
    if (buildingId) p.set('building_id', buildingId);
    if (floorId) p.set('floor_id', floorId);
    if (zoneId) p.set('zone_id', zoneId);
    return p.toString();
  }, [range, customStart, customEnd, buildingId, floorId, zoneId]);

  const sectionKey = `${siteId ?? ''}:${tab}:${queryParams}`;

  const loadSection = useCallback(async (silent = false) => {
    const seq = ++requestSeq.current;
    if (tab === 'settings') {
      if (!silent) setLoading(true);
      try {
        const resp = await requestJson<{ settings: DashboardSettings }>(pulse('dashboard_settings'));
        if (seq !== requestSeq.current) return;
        setSettings(resp.settings);
        setError('');
      } catch (err) {
        if (seq !== requestSeq.current) return;
        setError(err instanceof Error ? err.message : 'Unable to load dashboard settings.');
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
      return;
    }
    if (tab === 'reports' || !siteId) {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    setError('');
    try {
      const resp = await requestJson<Record<string, unknown>>(`${pulse('applications', siteId, 'dashboards', tab)}?${queryParams}`);
      if (seq !== requestSeq.current) return;
      setSectionData({ key: sectionKey, payload: resp });
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : 'Unable to load dashboard data.');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [siteId, tab, queryParams, sectionKey]);

  useEffect(() => {
    void loadSection();
    return () => {
      window.clearTimeout(eventTimer.current);
    };
  }, [loadSection]);

  usePulseEvents(siteId && tab !== 'settings' && tab !== 'reports' ? [siteId] : [], event => {
    if (!event.name.startsWith('pulse.end_device.') && !event.name.startsWith('pulse.alarm.')) return;
    window.clearTimeout(eventTimer.current);
    eventTimer.current = window.setTimeout(() => void loadSection(true), 600);
  });

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || savingSettings) return;
    setSavingSettings(true);
    setFlash(null);
    try {
      const resp = await requestJson<{ settings: DashboardSettings }>(pulse('dashboard_settings'), {
        method: 'PUT',
        json: { settings },
      });
      setSettings(resp.settings);
      setFlash({ tone: 'good', text: 'Dashboard settings saved.' });
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Unable to save settings.' });
    } finally {
      setSavingSettings(false);
    }
  }

  async function saveZoneCapacity(targetZoneId: string, rawVal: string) {
    if (!siteId) return;
    const cap = rawVal.trim() === '' ? null : Number(rawVal);
    if (cap != null && (!Number.isFinite(cap) || cap < 1)) return;
    try {
      const current = await requestJson<{ settings: DashboardSettings }>(pulse('dashboard_settings'));
      const nextCaps = { ...(current.settings.zone_capacities ?? {}) };
      const key = `${siteId}:${targetZoneId}`;
      if (cap == null) delete nextCaps[key];
      else nextCaps[key] = Math.round(cap);
      await requestJson(pulse('dashboard_settings'), { method: 'PUT', json: { settings: { zone_capacities: nextCaps } } });
      setFlash({ tone: 'good', text: 'Zone capacity updated.' });
      await loadSection();
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not update capacity.' });
    }
  }

  const visibleFloors = useMemo(() => (buildingId ? scope.floors.filter(f => f.building_id === buildingId) : scope.floors), [scope.floors, buildingId]);
  const visibleZones = useMemo(() => {
    if (floorId) return scope.zones.filter(z => z.floor_id === floorId);
    if (buildingId) {
      const floorIds = new Set(visibleFloors.map(f => f.id));
      return scope.zones.filter(z => z.floor_id != null && floorIds.has(z.floor_id));
    }
    return scope.zones;
  }, [scope.zones, floorId, buildingId, visibleFloors]);
  const siteName = useMemo(() => sites.find(s => s.id === siteId)?.name ?? siteId ?? 'No site selected', [sites, siteId]);

  const data = sectionData?.key === sectionKey ? sectionData.payload : null;
  const kpis = (data?.kpis ?? {}) as Record<string, KpiValue>;
  const trends = (data?.trends ?? {}) as Record<string, Point[]>;
  const thresholds = (data?.thresholds ?? {}) as DashboardSettings['thresholds'];
  const overviewMetrics = ['temperature', 'humidity', 'co2', 'pm25', 'occupancy', 'power_w', 'lux', 'water_lpm'] as const;
  const configuredOverviewMetrics = overviewMetrics.filter(
    key => (kpis[key] && kpis[key].state !== 'not_configured') || (trends[key]?.length ?? 0) > 0,
  );
  const displayedOverviewMetrics = configuredOverviewMetrics.length ? configuredOverviewMetrics : overviewMetrics;
  const unconfiguredOverviewMetrics = configuredOverviewMetrics.length
    ? overviewMetrics.filter(key => !configuredOverviewMetrics.includes(key))
    : [];

  return (
    <>
      <PageHeader
        title="Statistics & Dashboards"
        description={`Analytics, energy, environment, occupancy, safety and reports for ${siteName}.`}
        actions={
          <button type="button" onClick={() => void loadSection()} disabled={loading}>
            <Icon name="refresh" />
            Refresh
          </button>
        }
      />

      <div className="tab-bar" role="tablist" aria-label="Dashboard sections">
        {TABS.map(t => (
          <button key={t.key} type="button" className="tab-btn" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      {tab !== 'settings' && siteId && (
        <div className="toolbar" style={{ marginBottom: 16 }}>
          <select aria-label="Filter by building" value={buildingId} onChange={e => { setBuildingId(e.target.value); setFloorId(''); setZoneId(''); }}>
            <option value="">All buildings</option>
            {scope.buildings.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select aria-label="Filter by floor" value={floorId} onChange={e => { setFloorId(e.target.value); setZoneId(''); }}>
            <option value="">All floors</option>
            {visibleFloors.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <select aria-label="Filter by zone" value={zoneId} onChange={e => setZoneId(e.target.value)}>
            <option value="">All zones</option>
            {visibleZones.map(z => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
          <select aria-label="Time range" value={range} onChange={e => setRange(e.target.value as RangeKey)}>
            {RANGES.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
          {range === 'custom' && (
            <>
              <input type="datetime-local" aria-label="Start date" value={customStart} onChange={e => setCustomStart(e.target.value)} />
              <input type="datetime-local" aria-label="End date" value={customEnd} onChange={e => setCustomEnd(e.target.value)} />
            </>
          )}
        </div>
      )}

      <Flash message={flash} onDismiss={() => setFlash(null)} />
      {error && <Flash message={{ tone: 'bad', text: error }} />}

      {!siteId && tab !== 'settings' ? (
        <div className="card"><div className="empty-state">Select or create a site in the sidebar to view analytics.</div></div>
      ) : loading && !data && tab !== 'settings' && tab !== 'reports' ? (
        <div className="card"><div className="empty-state">Loading analytics…</div></div>
      ) : tab === 'overview' && data ? (
        <div style={{ display: 'grid', gap: 24 }}>
          <div>
            <div className="dash-kpi-grid">
              {displayedOverviewMetrics.map(key => {
                const k = kpis[key];
                const badge = k?.status || (k?.state === 'stale' ? 'stale' : null);
                return (
                  <div key={key} className="summary-card">
                    <div className="label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <span>{metricLabel(key)}</span>
                      {badge && <span className={statePill(badge)}>{badge}</span>}
                    </div>
                    <div className="value" style={k?.state === 'stale' ? { color: 'var(--text2)' } : undefined}>
                      {formatKpi(k)}
                    </div>
                    <div className="hint">{formatDelta(k)}</div>
                  </div>
                );
              })}
            </div>
            {unconfiguredOverviewMetrics.length > 0 && (
              <p className="muted" style={{ margin: '10px 0 0', fontSize: 12 }}>
                No sensors reporting: {unconfiguredOverviewMetrics.map(metricLabel).join(', ')}.
              </p>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 24 }}>
            <section className="card">
              <h2>Temperature trend</h2>
              <LineChart points={trends.temperature || []} warn={thresholds?.temperature?.warn} crit={thresholds?.temperature?.crit} unit="°C" color="#0f62fe" />
            </section>
            <section className="card">
              <h2>Humidity trend</h2>
              <LineChart points={trends.humidity || []} warn={thresholds?.humidity?.warn} crit={thresholds?.humidity?.crit} unit="%" color="#009d9a" />
            </section>
            <section className="card">
              <h2>CO₂ trend</h2>
              <LineChart points={trends.co2 || []} warn={thresholds?.co2?.warn} crit={thresholds?.co2?.crit} unit="ppm" color="#8a3ffc" />
            </section>
            <section className="card">
              <h2>Power demand</h2>
              <LineChart points={trends.power_w || []} unit="W" color="#f59e0b" />
            </section>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 24 }}>
            <section className="card">
              <h2>System status</h2>
              <ul className="row-list">
                {((data.systems as Array<{ name: string; state: string; note?: string }>) || []).map(sys => (
                  <li key={sys.name}>
                    <span className="grow">
                      <strong>{sys.name}</strong>
                      {sys.note ? <span className="muted"> · {sys.note}</span> : null}
                    </span>
                    <span className={statePill(sys.state)}>{sys.state.replace('_', ' ')}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section className="card">
              <h2>Top energy zones (kWh)</h2>
              <BarList items={(data.by_zone_kwh as Array<[string, number]>) || []} unit="kWh" />
            </section>
          </div>
        </div>
      ) : tab === 'energy' && data ? (
        <div style={{ display: 'grid', gap: 24 }}>
          <div className="dash-kpi-grid">
            <div className="summary-card"><div className="label">Total energy</div><div className="value">{formatKpi(kpis.energy_kwh)}</div><div className="hint">{formatDelta(kpis.energy_kwh)}</div></div>
            <div className="summary-card"><div className="label">Estimated cost</div><div className="value">{formatKpi(kpis.cost)}</div><div className="hint">{formatDelta(kpis.cost)}</div></div>
            <div className="summary-card"><div className="label">Peak power</div><div className="value">{formatKpi(kpis.peak_power)}</div><div className="hint">{formatDelta(kpis.peak_power)}</div></div>
            <div className="summary-card">
              <div className="label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>Current power</span>
                {kpis.current_power?.state === 'stale' && <span className={statePill('stale')}>stale</span>}
              </div>
              <div className="value" style={kpis.current_power?.state === 'stale' ? { color: 'var(--text2)' } : undefined}>
                {formatKpi(kpis.current_power)}
              </div>
              <div className="hint">{formatDelta(kpis.current_power)}</div>
            </div>
            <div className="summary-card"><div className="label">Renewable share</div><div className="value">{formatKpi(kpis.renewable)}</div><div className="hint">{formatDelta(kpis.renewable)}</div></div>
          </div>
          <section className="card">
            <h2>Power consumption (current vs previous period · red dots = spikes &gt; μ + 2σ)</h2>
            <LineChart
              points={(data.power_series as Point[]) || []}
              previous={(data.previous_power_series as Point[]) || []}
              abnormal={(data.abnormal as Point[]) || []}
              unit="W"
              color="#f59e0b"
              height={210}
            />
          </section>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 24 }}>
            <section className="card">
              <h2>Daily energy (kWh)</h2>
              <VerticalBarChart items={(data.daily_kwh as Array<[string, number]>) || []} unit="kWh" color="#0f62fe" />
            </section>
            <section className="card">
              <h2>Consumption by zone / device</h2>
              <BarList items={(data.by_zone as Array<[string, number]>) || []} unit="kWh" />
            </section>
          </div>
        </div>
      ) : tab === 'environment' && data ? (
        <div style={{ display: 'grid', gap: 24 }}>
          <div className="dash-kpi-grid">
            <div className="summary-card">
              <div className="label">Comfort score</div>
              <div className="value">{(data.comfort as { score: number | null })?.score ?? '—'}</div>
              <div className="hint">{(data.comfort as { label: string })?.label}</div>
            </div>
            <div className="summary-card">
              <div className="label">CO₂ above warning</div>
              <div className="value">{data.minutes_co2_above_warning != null ? `${data.minutes_co2_above_warning} min` : '—'}</div>
              <div className="hint">Threshold: {thresholds?.co2?.warn ?? 1000} ppm</div>
            </div>
            {(['temperature', 'humidity', 'co2', 'pm25', 'lux'] as const).map(m => {
              const k = kpis[m];
              const badge = k?.status || (k?.state === 'stale' ? 'stale' : null);
              return (
                <div key={m} className="summary-card">
                  <div className="label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span>{metricLabel(m)}</span>
                    {badge && <span className={statePill(badge)}>{badge}</span>}
                  </div>
                  <div className="value" style={k?.state === 'stale' ? { color: 'var(--text2)' } : undefined}>
                    {formatKpi(k)}
                  </div>
                  <div className="hint">{formatDelta(k)}</div>
                </div>
              );
            })}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 24 }}>
            <section className="card">
              <h2>Temperature</h2>
              <LineChart points={((data.series as Record<string, Point[]>)?.temperature) || []} warn={thresholds?.temperature?.warn} crit={thresholds?.temperature?.crit} unit="°C" />
            </section>
            <section className="card">
              <h2>Humidity</h2>
              <LineChart points={((data.series as Record<string, Point[]>)?.humidity) || []} warn={thresholds?.humidity?.warn} crit={thresholds?.humidity?.crit} unit="%" color="#009d9a" />
            </section>
            <section className="card">
              <h2>CO₂</h2>
              <LineChart points={((data.series as Record<string, Point[]>)?.co2) || []} warn={thresholds?.co2?.warn} crit={thresholds?.co2?.crit} unit="ppm" color="#8a3ffc" />
            </section>
            <section className="card">
              <h2>PM2.5</h2>
              <LineChart points={((data.series as Record<string, Point[]>)?.pm25) || []} warn={thresholds?.pm25?.warn} crit={thresholds?.pm25?.crit} unit="µg/m³" color="#da1e28" />
            </section>
            <section className="card">
              <h2>Illuminance (Lux)</h2>
              <LineChart points={((data.series as Record<string, Point[]>)?.lux) || []} unit="lux" color="#f59e0b" />
            </section>
          </div>
          <section className="card">
            <h2>Sensor environment readings</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Device</th><th>Location</th><th>Temp (°C)</th><th>Humidity (%)</th><th>CO₂ (ppm)</th><th>PM2.5</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {((data.zones as Array<{ device_id: string; place: string; temperature: number | null; humidity: number | null; co2: number | null; pm25: number | null; status: string }>) || []).map(z => (
                    <tr key={z.device_id}>
                      <td><code>{z.device_id}</code></td>
                      <td>{z.place}</td>
                      <td>{z.temperature ?? '—'}</td>
                      <td>{z.humidity ?? '—'}</td>
                      <td>{z.co2 ?? '—'}</td>
                      <td>{z.pm25 ?? '—'}</td>
                      <td><span className={statePill(z.status)}>{z.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : tab === 'occupancy' && data ? (
        <div style={{ display: 'grid', gap: 24 }}>
          <div className="dash-kpi-grid">
            <div className="summary-card">
              <div className="label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>Current occupancy</span>
                {kpis.current?.state === 'stale' && <span className={statePill('stale')}>stale</span>}
              </div>
              <div className="value" style={kpis.current?.state === 'stale' ? { color: 'var(--text2)' } : undefined}>
                {formatKpi(kpis.current)}
              </div>
              <div className="hint">{formatDelta(kpis.current)}</div>
            </div>
            <div className="summary-card"><div className="label">Peak occupancy</div><div className="value">{formatKpi(kpis.peak)}</div></div>
            <div className="summary-card"><div className="label">Period average</div><div className="value">{formatKpi(kpis.average)}</div></div>
            <div className="summary-card"><div className="label">Utilization</div><div className="value">{formatKpi(kpis.utilization)}</div><div className="hint">{formatDelta(kpis.utilization)}</div></div>
            <div className="summary-card"><div className="label">Peak 2h window</div><div className="value" style={{ fontSize: 16 }}>{formatKpi(kpis.peak_hours)}</div></div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 24 }}>
            <section className="card">
              <h2>Occupancy trend</h2>
              <LineChart points={(data.series as Point[]) || []} unit="people" color="#8a3ffc" />
            </section>
            <section className="card">
              <h2>24-hour hourly profile</h2>
              <VerticalBarChart
                items={((data.hourly_profile as Array<[number, number]>) || []).map(([h, v]) => [`${String(h).padStart(2, '0')}h`, v])}
                unit="people"
                color="#8a3ffc"
              />
            </section>
          </div>
          <section className="card">
            <h2>Occupancy vs Power demand (correlation)</h2>
            <ScatterChart
              points={((data.scatter as { points?: Point[] })?.points) || []}
              regression={(data.scatter as { regression?: { slope: number; intercept: number; r: number; show: boolean } | null })?.regression}
            />
          </section>
          <section className="card">
            <h2>Zone occupancy &amp; capacity</h2>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Location</th><th>Device</th><th>Occupancy</th><th>Capacity (editable)</th><th>Utilization</th></tr></thead>
                <tbody>
                  {((data.by_zone as Array<{ device_id: string; zone_id: string | null; place: string; occupancy: number | null; capacity: number | null; utilization: number | null }>) || []).map(z => (
                    <tr key={z.device_id}>
                      <td>{z.place}</td>
                      <td><code>{z.device_id}</code></td>
                      <td>{z.occupancy ?? '—'}</td>
                      <td>
                        {z.zone_id ? (
                          <input
                            type="number"
                            min={1}
                            max={100000}
                            defaultValue={z.capacity ?? ''}
                            placeholder="Set capacity"
                            style={{ width: 110 }}
                            onBlur={e => void saveZoneCapacity(z.zone_id!, e.target.value)}
                          />
                        ) : (
                          <span className="muted">Place in a zone</span>
                        )}
                      </td>
                      <td>{z.utilization != null ? `${z.utilization}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : tab === 'safety' && data ? (
        <div style={{ display: 'grid', gap: 24 }}>
          <div className="dash-kpi-grid">
            {((data.cards as Array<{ key: string; label: string; state: string; value?: number; total?: number }>) || []).map(card => (
              <div key={card.key} className="summary-card">
                <div className="label">{card.label}</div>
                <div className="value" style={{ fontSize: 16 }}><span className={statePill(card.state)}>{card.state.replace('_', ' ')}</span></div>
                {card.total != null && <div className="hint">{card.value} of {card.total}</div>}
              </div>
            ))}
          </div>
          <section className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h2 style={{ margin: 0 }}>Recent alerts</h2>
              <Link className="btn secondary" href="/admin/alarms">Open alert center</Link>
            </div>
            {((data.recent_alarms as Array<{ id: string; created_at: string; device_id: string; severity: string; alarm_message: string; resolved_at?: string | null }>) || []).length ? (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Time</th><th>Device</th><th>Severity</th><th>Message</th><th>State</th></tr></thead>
                  <tbody>
                    {((data.recent_alarms as Array<{ id: string; created_at: string; device_id: string; severity: string; alarm_message: string; resolved_at?: string | null }>) || []).map(a => (
                      <tr key={a.id}>
                        <td>{new Date(a.created_at).toLocaleString()}</td>
                        <td><code>{a.device_id}</code></td>
                        <td><span className={statePill(a.severity)}>{a.severity || 'info'}</span></td>
                        <td>{a.alarm_message}</td>
                        <td>{a.resolved_at ? 'Resolved' : 'Open'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty-state">No alerts recorded for this site.</div>
            )}
          </section>
        </div>
      ) : tab === 'reports' ? (
        <section className="card">
          <h2>Download analytics reports (PDF &amp; CSV)</h2>
          <p className="muted">Exports use the active site, building/floor/zone filters, and time window selected above.</p>
          <div className="table-wrap" style={{ marginTop: 16 }}>
            <table>
              <thead><tr><th>Report</th><th>PDF</th><th>CSV</th></tr></thead>
              <tbody>
                {(['overview', 'energy', 'environment', 'occupancy', 'safety'] as const).map(kind => (
                  <tr key={kind}>
                    <td style={{ textTransform: 'capitalize', fontWeight: 600 }}>{kind}</td>
                    <td>
                      <a className="btn primary small" href={siteId ? `${pulse('applications', siteId, 'dashboards', kind)}?${queryParams}&format=pdf` : '#'}>
                        <Icon name="download" /> PDF Report
                      </a>
                    </td>
                    <td>
                      <a className="btn secondary small" href={siteId ? `${pulse('applications', siteId, 'dashboards', kind)}?${queryParams}&format=csv` : '#'}>
                        <Icon name="download" /> CSV
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : tab === 'settings' && settings ? (
        <section className="card" style={{ maxWidth: 740 }}>
          <h2>Dashboard thresholds, tariff &amp; timezone</h2>
          <form onSubmit={e => void saveSettings(e)} style={{ display: 'grid', gap: 16 }}>
            <div className="form-grid">
              <label className="form-field">
                Temperature low (°C)
                <input type="number" step="any" value={settings.thresholds.temperature.low ?? 18} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, temperature: { ...settings.thresholds.temperature, low: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                Temperature warn (°C)
                <input type="number" step="any" value={settings.thresholds.temperature.warn ?? 26} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, temperature: { ...settings.thresholds.temperature, warn: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                Temperature critical (°C)
                <input type="number" step="any" value={settings.thresholds.temperature.crit ?? 30} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, temperature: { ...settings.thresholds.temperature, crit: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                Humidity warn (%)
                <input type="number" step="any" value={settings.thresholds.humidity.warn ?? 65} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, humidity: { ...settings.thresholds.humidity, warn: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                CO₂ warn (ppm)
                <input type="number" step="any" value={settings.thresholds.co2.warn ?? 1000} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, co2: { ...settings.thresholds.co2, warn: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                CO₂ critical (ppm)
                <input type="number" step="any" value={settings.thresholds.co2.crit ?? 1500} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, co2: { ...settings.thresholds.co2, crit: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                PM2.5 warn (µg/m³)
                <input type="number" step="any" value={settings.thresholds.pm25.warn ?? 25} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, pm25: { ...settings.thresholds.pm25, warn: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                PM2.5 critical (µg/m³)
                <input type="number" step="any" value={settings.thresholds.pm25.crit ?? 50} onChange={e => setSettings({ ...settings, thresholds: { ...settings.thresholds, pm25: { ...settings.thresholds.pm25, crit: Number(e.target.value) } } })} />
              </label>
              <label className="form-field">
                Tariff type
                <select value={settings.tariff.tariff_type} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, tariff_type: e.target.value as 'flat' | 'time_of_use' } })}>
                  <option value="flat">Flat rate</option>
                  <option value="time_of_use">Time of use (TOU)</option>
                </select>
              </label>
              <label className="form-field">
                Currency (3-letter)
                <input maxLength={3} value={settings.tariff.currency} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, currency: e.target.value.toUpperCase() } })} />
              </label>
              <label className="form-field">
                Default / flat rate (per kWh)
                <input type="number" step="0.001" placeholder="e.g. 0.25" value={settings.tariff.rate_per_kwh ?? ''} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, rate_per_kwh: e.target.value === '' ? null : Number(e.target.value) } })} />
              </label>
              <label className="form-field">
                Freshness window (seconds)
                <input type="number" min={10} max={86400} value={settings.freshness_seconds} onChange={e => setSettings({ ...settings, freshness_seconds: Number(e.target.value) })} />
              </label>
              <label className="form-field">
                Timezone (IANA)
                <input value={settings.timezone} placeholder="e.g. UTC or Africa/Cairo" onChange={e => setSettings({ ...settings, timezone: e.target.value })} />
              </label>
            </div>

            {settings.tariff.tariff_type === 'time_of_use' && (
              <div style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>Time-of-use windows</strong>
                  <button
                    type="button"
                    className="secondary small"
                    onClick={() => setSettings({ ...settings, tariff: { ...settings.tariff, tou: [...(settings.tariff.tou ?? []), { from: '08:00', to: '20:00', rate: 0.3 }] } })}
                  >
                    + Add window
                  </button>
                </div>
                {(settings.tariff.tou ?? []).map((win, idx) => (
                  <div key={idx} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input type="time" value={win.from} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, tou: (settings.tariff.tou ?? []).map((w, i) => (i === idx ? { ...w, from: e.target.value } : w)) } })} />
                    <span>to</span>
                    <input type="time" value={win.to} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, tou: (settings.tariff.tou ?? []).map((w, i) => (i === idx ? { ...w, to: e.target.value } : w)) } })} />
                    <input type="number" step="0.001" style={{ width: 90 }} value={win.rate} onChange={e => setSettings({ ...settings, tariff: { ...settings.tariff, tou: (settings.tariff.tou ?? []).map((w, i) => (i === idx ? { ...w, rate: Number(e.target.value) } : w)) } })} />
                    <span>{settings.tariff.currency}/kWh</span>
                    <button type="button" className="danger small" onClick={() => setSettings({ ...settings, tariff: { ...settings.tariff, tou: (settings.tariff.tou ?? []).filter((_, i) => i !== idx) } })}>
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div>
              <button type="submit" className="primary" disabled={savingSettings}>
                {savingSettings ? 'Saving…' : 'Save settings'}
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </>
  );
}
