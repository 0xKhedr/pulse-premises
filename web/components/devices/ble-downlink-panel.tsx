'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';

type Command = {
  kind: 'interval' | 'message'; sequence: number; status: string; interval_seconds?: number;
  message?: string; bridge_device_id: string; applied_at?: string | null; error?: string | null;
};
type Status = { bridge_device_id?: string; command: Command | null };
export default function BleDownlinkPanel({ deviceId, initialKind = 'message' }: { deviceId: string; initialKind?: Command['kind'] }) {
  const { siteId } = useSite();
  const [kind, setKind] = useState<Command['kind']>(initialKind);
  const [text, setText] = useState('Hello');
  const [seconds, setSeconds] = useState('30');
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = siteId ? pulse('applications', siteId, 'ble_sensors', deviceId, 'downlinks') : '';
  const load = useCallback(async () => {
    if (!endpoint) return;
    try { setStatus(await requestJson<Status>(endpoint)); setError(''); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to load BLE command status'); }
  }, [endpoint]);
  useEffect(() => { setStatus(null); void load(); }, [load]);
  const pending = status?.command && status.command.status !== 'applied';
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void load(), 10000);
    return () => clearInterval(timer);
  }, [pending, load]);
  const bytes = new TextEncoder().encode(text).length;
  const valid = kind === 'message' ? bytes > 0 && bytes <= 29 : Number.isInteger(Number(seconds)) && Number(seconds) >= 30 && Number(seconds) <= 86400;
  async function send(event?: FormEvent, retry = false) {
    event?.preventDefault();
    if (!endpoint || busy || (!retry && !valid)) return;
    setBusy(true); setError('');
    try {
      setStatus(await requestJson<Status>(endpoint, { method: 'POST', json: retry ? { retry: true } : kind === 'message' ? { kind, message: text } : { kind, interval_seconds: Number(seconds) } }));
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to queue BLE command'); }
    finally { setBusy(false); }
  }
  const command = status?.command;
  return (
    <section aria-label="BLE sensor downlink" aria-busy={busy}>
      <h2>BLE sensor downlink</h2>
      <p>Send a message or change the sampling interval through this sensor&apos;s assigned gateway.</p>
      <p className="muted">Requires the updated environmental BLE sensor and gateway firmware. Delivery waits for a gateway uplink and the sensor&apos;s next wake window.</p>
      {command && <div className="pane-note" role="status">
        <strong>{command.status === 'applied' ? 'Applied by sensor' : command.status === 'queued' ? 'Queued — waiting for sensor' : command.status.replaceAll('_', ' ')}</strong>
        <p>{command.kind === 'message' ? `Message: ${command.message}` : `Sampling interval: ${command.interval_seconds} seconds`}</p>
        {command.applied_at && <p>Acknowledged {new Date(command.applied_at).toLocaleString()}</p>}
        {command.error && <p>{command.error}</p>}
      </div>}
      <form onSubmit={event => void send(event)} style={{ display: 'grid', gap: 12 }}>
        <label className="form-field">Command
          <select value={kind} disabled={busy} onChange={event => setKind(event.target.value as Command['kind'])}>
            <option value="message">Message — blink twice</option>
            <option value="interval">Sampling interval</option>
          </select>
        </label>
        {kind === 'message' ? <label className="form-field">Message
          <textarea value={text} disabled={busy} rows={2} onChange={event => setText(event.target.value)} />
          <span className="muted">{bytes}/29 UTF-8 bytes. The sensor prints the message on Serial and blinks twice after receiving it.</span>
        </label> : <label className="form-field">Sampling interval (seconds)
          <input type="number" min={30} max={86400} step={1} value={seconds} disabled={busy} onChange={event => setSeconds(event.target.value)} />
        </label>}
        {pending && <p className="muted">A new command replaces the previous pending command. Retry resends the same command without repeating a completed blink.</p>}
        <div className="button-row">
          <button type="submit" disabled={busy || !status || !valid}>{busy ? 'Queueing…' : 'Queue BLE downlink'}</button>
          {!!pending && <button type="button" disabled={busy} onClick={() => void send(undefined, true)}>Retry pending command</button>}
          <button type="button" disabled={busy} onClick={() => void load()}>Refresh status</button>
        </div>
      </form>
      {error && <p role="alert" className="provisioning-message" data-tone="error">{error}</p>}
      <p className="muted">Gateway: {status?.bridge_device_id || command?.bridge_device_id || 'loading'}. “Applied” requires the sensor&apos;s signed acknowledgment.</p>
    </section>
  );
}
