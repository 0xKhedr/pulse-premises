'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from './layout/site-context';
import { Flash, PageHeader, type FlashMessage } from './ui/resource';
import styles from './operations.module.css';

type Plan = { enabled: boolean; day_start: string; night_start: string; day_seconds: number; night_seconds: number };
type Asset = Partial<Plan> & {
  asset_id: string; name: string; phase?: string; restoring?: boolean; error?: string;
  devices: { device_id: string; type: string; name: string; skip: string; status?: string; seconds?: number }[];
};
type Snapshot = { local_time: string; assets: Asset[] };
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const frequency = (s: number) => s === 3600 ? 'Hourly' : s === 60 ? 'Every minute' : 'Every ' + (s % 60 ? s + ' seconds' : s / 60 + ' minutes');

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
    <PageHeader title="Operations" description="Set daily reporting schedules for devices assigned to an asset."
      actions={<Link className="btn secondary" href={'/premises?site=' + encodeURIComponent(siteId)}>Manage assets</Link>} />
    {error && <Flash message={{ tone: 'bad', text: error }} />}
    {!snapshot && !error && <p>Loading assets…</p>}
    {snapshot && !asset && <section className="card"><h2>No assets yet</h2><p>Open Monitor, select the site or a floor, and choose Asset. Assign devices using Placement → Belongs to.</p></section>}
    {snapshot && asset && <div className={styles.layout}>
      <aside className={styles.panel}>
        <h2>Assets</h2>
        {snapshot.assets.map(a => <button type="button" className={styles.asset} key={a.asset_id} aria-pressed={a === asset} onClick={() => setSelected(a.asset_id)}>
          <strong>{a.name || a.asset_id}</strong>
          <small>{a.error ? 'Needs attention' : a.restoring ? 'Restoring' : a.enabled ? 'Scheduled' : 'Off'}</small>
        </button>)}
      </aside>
      <Editor key={asset.asset_id} asset={asset} siteId={siteId} time={snapshot.local_time} reload={load} />
    </div>}
  </>;
}

function Editor({ asset, siteId, time, reload }: { asset: Asset; siteId: string; time: string; reload: () => Promise<void> }) {
  const [plan, setPlan] = useState<Plan>(() => ({
    enabled: !!asset.enabled, day_start: asset.day_start || '06:00', night_start: asset.night_start || '18:00',
    day_seconds: asset.day_seconds || 60, night_seconds: asset.night_seconds || 3600,
  }));
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<FlashMessage>(null);
  const start = minutes(plan.day_start), end = minutes(plan.night_start);
  const count = asset.devices.filter(d => !d.skip).length;
  const validTime = !!plan.day_start && !!plan.night_start && start !== end;
  function edit(patch: Partial<Plan>) { setPlan({ ...plan, ...patch }); setFlash(null); }
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await requestJson(pulse('applications', siteId, 'operations', asset.asset_id), { method: 'PUT', json: plan });
      setFlash({ tone: 'good', text: plan.enabled ? 'Schedule saved. Pulse checks for changes every 30 seconds.' :
        asset.enabled ? 'Schedule disabled. Pulse will request the daytime rate.' : 'Saved with scheduling off.' });
      await reload();
    } catch (err) { setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not save schedule.' }); }
    finally { setBusy(false); }
  }
  return <div className={styles.detail}>
    <form className={styles.panel} onSubmit={save}>
      <div className={styles.row}><h2>{asset.name || asset.asset_id}</h2><span>Cairo · {time}</span></div>
      <label className="form-check">
        <input type="checkbox" checked={plan.enabled} onChange={e => edit({ enabled: e.target.checked })} />
        Enable daily schedule
      </label>
      <div className={styles.track} aria-hidden="true">
        {validTime && (start < end ? [[start,end]] : [[0,end],[start,1440]]).map(([a,b]) =>
          <i key={a} style={{ left: a / 14.4 + '%', width: (b-a) / 14.4 + '%' }} />)}
        <b style={{ left: minutes(time) / 14.4 + '%' }} />
      </div>
      <div className={styles.scale}>{['00:00','06:00','12:00','18:00','24:00'].map(t => <span key={t}>{t}</span>)}</div>
      <div className={styles.periods}>
        {(['day','night'] as const).map(period => {
          const day = period === 'day';
          const seconds = day ? plan.day_seconds : plan.night_seconds;
          return <fieldset key={period}><legend><i className={day ? styles.day : styles.night} />{day ? 'Day' : 'Night'}</legend>
            <label className="form-field">Starts at
              <input required type="time" value={day ? plan.day_start : plan.night_start} onChange={e => edit(day ? { day_start:e.target.value } : { night_start:e.target.value })} />
            </label>
            <label className="form-field">Interval in seconds
              <input required type="number" min={30} max={86400} step={1} value={seconds || ''} onChange={e => edit(day ? {day_seconds:Number(e.target.value)} : {night_seconds:Number(e.target.value)})} />
            </label>
            <small>{seconds >= 30 && seconds <= 86400 ? frequency(seconds) : 'Enter 30–86,400 seconds'}</small>
          </fieldset>;
        })}
      </div>
      {!validTime && <p role="alert">Choose two different start times.</p>}
      <p className="muted">The daytime interval replaces the nighttime setting each morning and when you disable the schedule. Commands arrive at the next radio opportunity, which may take an hour overnight.</p>
      <p className="muted">You can close this tab. Signing out ends the session used for scheduling. Sign in and save again to resume.</p>
      {asset.error && <Flash message={{ tone:'warn', text:asset.error }} />}
      <Flash message={flash} onDismiss={() => setFlash(null)} />
      <div className={styles.row}>
        <button type="submit" className="primary" disabled={busy || !validTime || (plan.enabled && !count)}>{busy ? 'Saving…' : 'Save schedule'}</button>
        <span>{count} eligible {count === 1 ? 'device' : 'devices'}</span>
      </div>
    </form>
    <section className={styles.panel}>
      <div className={styles.row}><h2>Device delivery</h2><button type="button" onClick={() => void reload()}>Refresh</button></div>
      {!asset.devices.length ? <p>Assign devices in Monitor using Placement → Belongs to.</p> :
        <div className="table-wrap"><table><thead><tr><th>Device</th><th>Type</th><th>Last request</th></tr></thead>
          <tbody>{asset.devices.map(d => <tr key={d.device_id}><td>{d.name || d.device_id}</td><td>{d.type}</td>
            <td>{d.skip || (d.status ? d.seconds + ' s · ' + d.status : 'No request')}</td></tr>)}</tbody>
        </table></div>}
      <p className="muted">Shared bridges keep their existing rate. Only devices running compatible interval firmware can apply commands.</p>
    </section>
  </div>;
}
