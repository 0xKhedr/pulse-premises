'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from './layout/site-context';
import { Flash, PageHeader, type FlashMessage } from './ui/resource';
import styles from './operations.module.css';

type NightMode = 'sleep' | 'interval';
type Plan = {
  enabled: boolean;
  day_start: string;
  night_start: string;
  day_seconds: number;
  night_seconds: number;
  night_mode: NightMode;
  device_intervals: Record<string, string>;
};
type AssetDevice = {
  device_id: string;
  type: string;
  name: string;
  skip: string;
  day_seconds?: number | null;
  mode?: string;
  status?: string;
  seconds?: number;
  sleep_until?: string | null;
};
type Asset = {
  asset_id: string;
  name: string;
  enabled?: boolean;
  day_start?: string;
  night_start?: string;
  day_seconds?: number;
  night_seconds?: number;
  night_mode?: NightMode;
  device_intervals?: Record<string, number>;
  sleep_until?: string | null;
  phase?: string;
  restoring?: boolean;
  error?: string;
  devices: AssetDevice[];
};
type Snapshot = { local_time: string; assets: Asset[] };

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const cairoTime = (iso: string) => {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
  } catch {
    return iso;
  }
};
const frequency = (s: number) => {
  if (s === 3600) return 'Hourly';
  if (s === 60) return 'Every minute';
  if (s === 1) return 'Every second';
  if (s % 3600 === 0) return `Every ${s / 3600} hours`;
  if (s % 60 === 0) return `Every ${s / 60} minutes`;
  return `Every ${s} seconds`;
};

function formatDeviceStatus(d: AssetDevice): string {
  if (d.skip) return d.skip;
  if (d.mode === 'waiting_children') return 'Waiting for BLE sensors to sleep';
  if (d.mode === 'awake_early') return 'Awake for morning wakeup window';
  if (d.mode === 'sleep') {
    const until = d.sleep_until ? `until ${cairoTime(d.sleep_until)}` : `${d.seconds} s`;
    return `Deep sleep ${until} · ${d.status || 'queued'}`;
  }
  if (d.status) return `${d.seconds} s · ${d.status}`;
  return 'No request';
}

export default function Operations({ initialAsset }: { initialAsset?: string }) {
  const { siteId } = useSite();
  return siteId ? <SiteOperations key={siteId} siteId={siteId} initialAsset={initialAsset} /> : <p>Select a site to manage reporting schedules.</p>;
}

function SiteOperations({ siteId, initialAsset }: { siteId: string; initialAsset?: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [selected, setSelected] = useState(initialAsset);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setSnapshot(await requestJson<Snapshot>(pulse('applications', siteId, 'operations')));
      setError('');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load schedules.'); }
  }, [siteId]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 30000);
    return () => clearInterval(timer);
  }, [load]);
  const asset = snapshot?.assets.find(a => a.asset_id === selected) ?? snapshot?.assets[0];
  return <>
    <PageHeader title="Operations" description="Set per-sensor daytime sampling intervals and overnight deep sleep schedules per asset."
      actions={<Link className="btn secondary" href={'/premises?site=' + encodeURIComponent(siteId)}>Manage assets</Link>} />
    {error && <Flash message={{ tone: 'bad', text: error }} />}
    {!snapshot && !error && <p>Loading assets…</p>}
    {snapshot && !asset && <section className="card"><h2>No assets yet</h2><p>Open Monitor, select the site or a floor, and choose Asset. Assign devices using Placement → Belongs to.</p></section>}
    {snapshot && asset && <div className={styles.layout}>
      <aside className={styles.panel}>
        <h2>Assets</h2>
        {snapshot.assets.map(a => <button type="button" className={styles.asset} key={a.asset_id} aria-pressed={a === asset} onClick={() => setSelected(a.asset_id)}>
          <strong>{a.name || a.asset_id}</strong>
          <small>{a.error ? 'Needs attention' : a.restoring ? 'Restoring' : a.enabled ? (a.phase === 'night' && a.night_mode === 'sleep' ? 'Sleeping' : 'Scheduled') : 'Off'}</small>
        </button>)}
      </aside>
      <Editor key={asset.asset_id} asset={asset} siteId={siteId} time={snapshot.local_time} reload={load} />
    </div>}
  </>;
}

function Editor({ asset, siteId, time, reload }: { asset: Asset; siteId: string; time: string; reload: () => Promise<void> }) {
  const [plan, setPlan] = useState<Plan>(() => ({
    enabled: !!asset.enabled,
    day_start: asset.day_start || '06:00',
    night_start: asset.night_start || '18:00',
    day_seconds: asset.day_seconds || 60,
    night_seconds: asset.night_seconds || 3600,
    night_mode: asset.night_mode || 'sleep',
    device_intervals: Object.fromEntries(
      Object.entries(asset.device_intervals || {}).map(([id, value]) => [id, String(value)]),
    ),
  }));
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<FlashMessage>(null);
  const start = minutes(plan.day_start), end = minutes(plan.night_start);
  const count = asset.devices.filter(d => !d.skip).length;
  const validTime = !!plan.day_start && !!plan.night_start && start !== end;
  const validDay = Number.isInteger(plan.day_seconds) && plan.day_seconds >= 1;
  const validNight = plan.night_mode === 'sleep' || (Number.isInteger(plan.night_seconds) && plan.night_seconds >= 1);
  const validOverrides = asset.devices.every(d => {
    if (d.skip) return true;
    const raw = (plan.device_intervals[d.device_id] ?? '').trim();
    if (!raw) return true;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1;
  });
  const canSave = !busy && validTime && validDay && validNight && validOverrides && (!plan.enabled || count > 0);

  function edit(patch: Partial<Plan>) { setPlan({ ...plan, ...patch }); setFlash(null); }
  function editDeviceInterval(deviceId: string, value: string) {
    setPlan({ ...plan, device_intervals: { ...plan.device_intervals, [deviceId]: value } });
    setFlash(null);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    try {
      const overrides: Record<string, number> = {};
      for (const d of asset.devices) {
        if (d.skip) continue;
        const raw = (plan.device_intervals[d.device_id] ?? '').trim();
        if (raw) overrides[d.device_id] = Number(raw);
      }
      await requestJson(pulse('applications', siteId, 'operations', asset.asset_id), {
        method: 'PUT',
        json: {
          enabled: plan.enabled,
          day_start: plan.day_start,
          night_start: plan.night_start,
          day_seconds: plan.day_seconds,
          night_seconds: plan.night_seconds,
          night_mode: plan.night_mode,
          device_intervals: overrides,
        },
      });
      setFlash({
        tone: 'good',
        text: plan.enabled
          ? 'Schedule saved. Pulse checks for transitions every 30 seconds.'
          : asset.enabled
            ? 'Schedule disabled. Pulse will restore daytime intervals.'
            : 'Saved with scheduling off.',
      });
      await reload();
    } catch (err) { setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not save schedule.' }); }
    finally { setBusy(false); }
  }

  return <form className={styles.detail} onSubmit={save}>
    <section className={styles.panel}>
      <div className={styles.row}><h2>{asset.name || asset.asset_id}</h2><span>Cairo · {time}</span></div>
      <label className="form-check">
        <input type="checkbox" checked={plan.enabled} onChange={e => edit({ enabled: e.target.checked })} />
        Enable daily schedule
      </label>
      <div className={styles.track} aria-hidden="true">
        {validTime && (start < end ? [[start, end]] : [[0, end], [start, 1440]]).map(([a, b]) =>
          <i key={a} style={{ left: a / 14.4 + '%', width: (b - a) / 14.4 + '%' }} />)}
        <b style={{ left: minutes(time) / 14.4 + '%' }} />
      </div>
      <div className={styles.scale}>{['00:00', '06:00', '12:00', '18:00', '24:00'].map(t => <span key={t}>{t}</span>)}</div>
      <div className={styles.periods}>
        <fieldset>
          <legend><i className={styles.day} />Day</legend>
          <label className="form-field">Starts at
            <input required type="time" value={plan.day_start} onChange={e => edit({ day_start: e.target.value })} />
          </label>
          <label className="form-field">Default interval (seconds)
            <input required type="number" min={1} step={1} value={plan.day_seconds || ''} onChange={e => edit({ day_seconds: Number(e.target.value) })} />
          </label>
          <small>{validDay ? `${frequency(plan.day_seconds)} · BLE sensors deep sleep between samples; bridge stays awake` : 'Enter a positive whole number of seconds'}</small>
        </fieldset>
        <fieldset>
          <legend><i className={styles.night} />Night</legend>
          <label className="form-field">Starts at
            <input required type="time" value={plan.night_start} onChange={e => edit({ night_start: e.target.value })} />
          </label>
          <label className="form-field">Night behavior
            <select value={plan.night_mode} onChange={e => edit({ night_mode: e.target.value as NightMode })}>
              <option value="sleep">Full-night deep sleep (all devices)</option>
              <option value="interval">Slow reporting interval</option>
            </select>
          </label>
          {plan.night_mode === 'sleep' ? (
            <small>BLE sensors sleep until {plan.day_start} and auto-resume daytime intervals. The bridge sleeps after sensors confirm and wakes 15 minutes early.</small>
          ) : (
            <>
              <label className="form-field">Interval (seconds)
                <input required type="number" min={1} step={1} value={plan.night_seconds || ''} onChange={e => edit({ night_seconds: Number(e.target.value) })} />
              </label>
              <small>{validNight ? frequency(plan.night_seconds) : 'Enter a positive whole number of seconds'}</small>
            </>
          )}
        </fieldset>
      </div>
      {!validTime && <p role="alert">Choose two different start times.</p>}
      <p className="muted">You can close this tab. Signing out ends the session used for scheduling. Sign in and save again to resume.</p>
      {asset.error && <Flash message={{ tone: 'warn', text: asset.error }} />}
      <Flash message={flash} onDismiss={() => setFlash(null)} />
      <div className={styles.row}>
        <button type="submit" className="primary" disabled={!canSave}>{busy ? 'Saving…' : 'Save schedule'}</button>
        <span>{count} eligible {count === 1 ? 'device' : 'devices'}</span>
      </div>
    </section>

    <section className={styles.panel}>
      <div className={styles.row}><h2>Per-sensor intervals &amp; delivery</h2><button type="button" onClick={() => void reload()}>Refresh</button></div>
      {!asset.devices.length ? <p>Assign devices in Monitor using Placement → Belongs to.</p> :
        <div className="table-wrap"><table><thead><tr><th>Device</th><th>Type</th><th>Daytime interval (s)</th><th>Status</th></tr></thead>
          <tbody>{asset.devices.map(d => {
            const raw = plan.device_intervals[d.device_id] ?? '';
            const roleLabel = d.type === 'Bridge' ? 'Bridge · send rate' : d.type === 'BLE' ? 'BLE · sampling' : 'LoRaWAN';
            return <tr key={d.device_id}>
              <td>{d.name || d.device_id}</td>
              <td>{roleLabel}</td>
              <td>
                {d.skip ? '—' : (
                  <input
                    type="number"
                    min={1}
                    step={1}
                    className={styles.intervalInput}
                    placeholder={`${plan.day_seconds}`}
                    aria-label={`Daytime interval in seconds for ${d.name || d.device_id}`}
                    value={raw}
                    onChange={e => editDeviceInterval(d.device_id, e.target.value)}
                  />
                )}
              </td>
              <td>{formatDeviceStatus(d)}</td>
            </tr>;
          })}</tbody>
        </table></div>}
      <p className="muted">Leave a device&apos;s interval blank to use the asset default ({plan.day_seconds} s). Shared bridges keep their existing rate.</p>
    </section>
  </form>;
}
