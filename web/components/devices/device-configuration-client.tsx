'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { requestJson, tts } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { PageHeader } from '@/components/ui/resource';
import BleDownlinkPanel from './ble-downlink-panel';

// FPort 42: version 1, command 1, then uint32 big-endian interval in seconds.
const SEND_RATE_PORT = 42;

function encodeSendRate(seconds: number): string {
  const bytes = new Uint8Array(6);
  const view = new DataView(bytes.buffer);
  bytes[0] = 1;
  bytes[1] = 1;
  view.setUint32(2, seconds, false);
  return btoa(String.fromCharCode(...bytes));
}

function decodeSendRate(frmPayload?: string): number | null {
  if (!frmPayload) return null;
  try {
    const raw = atob(frmPayload);
    if (raw.length !== 6 || raw.charCodeAt(0) !== 1 || raw.charCodeAt(1) !== 1) return null;
    const bytes = Uint8Array.from(raw, ch => ch.charCodeAt(0));
    return new DataView(bytes.buffer).getUint32(2, false);
  } catch {
    return null;
  }
}

export default function DeviceConfigurationClient({
  deviceId, label, transport, bridge, reportedSeconds,
}: { deviceId: string; label?: string | null; transport?: string | null; bridge?: boolean; reportedSeconds?: number }) {
  const isBle = transport ? transport.toLowerCase() === 'ble' : deviceId.startsWith('ble-');
  return isBle
    ? <BleDownlinkPanel deviceId={deviceId} deviceLabel={label || undefined} initialKind="interval" />
    : <LorawanConfigurationClient deviceId={deviceId} label={label} bridge={bridge} reportedSeconds={reportedSeconds} />;
}

function LorawanConfigurationClient({
  deviceId,
  label,
  bridge,
  reportedSeconds,
}: {
  deviceId: string;
  label?: string | null;
  bridge?: boolean;
  reportedSeconds?: number;
}) {
  const { siteId } = useSite();
  const [interval, setIntervalValue] = useState('30');
  const [canQueue, setCanQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastQueuedText, setLastQueuedText] = useState('Loading the downlink queue…');
  const [message, setMessage] = useState('Loading configuration…');
  const [tone, setTone] = useState<'info' | 'error'>('info');

  const load = useCallback(async () => {
    if (!siteId) return;
    setBusy(true);
    setCanQueue(false);
    setTone('info');
    setMessage('Loading configuration…');
    try {
      const queue = await requestJson<{ downlinks?: Array<{ f_port?: number; frm_payload?: string }> }>(
        tts('as', 'applications', siteId, 'devices', deviceId, 'down'),
      );
      setCanQueue(true);
      const pending = (queue.downlinks ?? [])
        .filter(item => item.f_port === SEND_RATE_PORT)
        .map(item => decodeSendRate(item.frm_payload))
        .filter((value): value is number => value != null);
      const latest = pending.at(-1);
      if (latest != null) {
        setIntervalValue(String(latest));
        setLastQueuedText(`Queued in TTS: ${latest} seconds. Receipt and application are not confirmed.`);
      } else {
        setIntervalValue(String(reportedSeconds ?? (bridge ? 60 : 30)));
        setLastQueuedText('No send-rate change is currently queued in TTS.');
      }
      setMessage('Ready to queue a send-rate change.');
    } catch (err) {
      setTone('error');
      setMessage(err instanceof Error ? err.message : 'Unable to load device configuration.');
    } finally {
      setBusy(false);
    }
  }, [siteId, deviceId, bridge, reportedSeconds]);

  useEffect(() => {
    void load();
  }, [load]);

  const parsedSeconds = Number(interval);
  const isValid = Number.isInteger(parsedSeconds) && parsedSeconds >= 30 && parsedSeconds <= 86400;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!siteId || busy || !canQueue || !isValid) return;
    setBusy(true);
    setTone('info');
    setMessage('Queueing send-rate change in TTS…');
    try {
      await requestJson(tts('as', 'applications', siteId, 'devices', deviceId, 'down', 'push'), {
        method: 'POST',
        json: {
          downlinks: [
            {
              f_port: SEND_RATE_PORT,
              frm_payload: encodeSendRate(parsedSeconds),
              confirmed: true,
              priority: 'NORMAL',
            },
          ],
        },
      });
      setLastQueuedText(`Queued in TTS: ${parsedSeconds} seconds. Receipt and application are not confirmed.`);
      setMessage(
        `${parsedSeconds}-second interval queued. Waiting for a receive window after an uplink at the existing rate. Receipt and application are not confirmed.`,
      );
    } catch (err) {
      setTone('error');
      setMessage(
        err instanceof TypeError || err instanceof SyntaxError
          ? 'The request result is unknown. Check the TTS queue before sending again.'
          : err instanceof Error
            ? err.message
            : 'The configuration request was not accepted.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={label || deviceId}
        description={<>Device ID <code>{deviceId}</code></>}
        actions={
          <Link className="btn secondary" href={`/device-capabilities-manager?device_id=${encodeURIComponent(deviceId)}`}>
            Back to device
          </Link>
        }
      />

      <section
        className="card"
        style={{ maxWidth: 760 }}
        data-device-configuration
        data-device-id={deviceId}
        aria-labelledby="sendRateTitle"
        aria-busy={busy}
      >
        <h2 id="sendRateTitle">Send rate</h2>
        {bridge ? <>
          <p>Set how often the main node forwards its readings. Set each BLE sensor’s sampling interval on its own Configuration tab.</p>
          <p><strong>Last reported interval</strong> {reportedSeconds ? reportedSeconds + ' seconds' : 'Awaiting a report from the bridge'}</p>
        </> : <p>Choose how long the device waits between uplinks. Compatible firmware saves the setting across restarts.</p>}
        <p data-last-queued style={{ padding: 16, background: 'var(--gray-10)', borderRadius: 8 }}>
          {lastQueuedText}
        </p>
        <form onSubmit={submit} data-configuration-form>
          <label htmlFor="sendInterval" style={{ display: 'grid', gap: 8, fontWeight: 600 }}>
            Send interval (seconds)
            <input
              id="sendInterval"
              data-send-interval
              type="number"
              min={30}
              max={86400}
              step={1}
              required
              disabled={busy || !canQueue}
              value={interval}
              onChange={e => setIntervalValue(e.target.value)}
              aria-describedby="intervalHelp"
              style={{ width: 'min(100%, 280px)' }}
            />
          </label>
          <p id="intervalHelp" className="muted">
            30–86,400 seconds (24 hours). Longer intervals also mean a longer wait for future
            configuration changes.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 24 }}>
            <button type="submit" className="primary-button" data-configuration-send disabled={busy || !canQueue || !isValid}>
              Queue send-rate change
            </button>
            <button type="button" className="secondary-button" data-configuration-refresh disabled={busy} onClick={() => void load()}>
              Refresh status
            </button>
          </div>
        </form>
        <p className="provisioning-message" data-configuration-message data-tone={tone} role="status" aria-live="polite">
          {message}
        </p>
        <p className="muted">
          Class A delivery waits for a receive window after the next uplink at the existing send rate. Keep the device powered
          and sending. A queued change still needs device confirmation. Radio duty-cycle limits can extend the interval.
        </p>
      </section>
    </>
  );
}
