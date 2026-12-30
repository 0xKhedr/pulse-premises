'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import {
  CommandInlineCard,
  CommandLifecycleTimeline,
  CommandLogTable,
  useCommandTracking,
  type TrackedCommand,
} from '@/components/ui/command-tracking';
import { ConnectionBanner, type CommandLifecycleState } from '@/components/ui/pulse-inventory';

type Command = {
  kind: 'interval' | 'sleep' | 'message';
  sequence: number;
  status: string;
  interval_seconds?: number;
  message?: string;
  bridge_device_id: string;
  queued_at?: string | null;
  applied_at?: string | null;
  error?: string | null;
};

type Status = { bridge_device_id?: string; command: Command | null };

function mapBleStatus(cmd: Command): CommandLifecycleState {
  const raw = (cmd.status || '').toLowerCase();
  if (raw === 'applied' || raw === 'confirmed') return 'confirmed';
  if (raw === 'queue_unknown') return 'outcome_unknown';
  if (raw === 'queue_failed' || raw === 'failed' || raw === 'error' || cmd.error) return 'failed';
  if (raw === 'sent' || raw === 'transmitted') return 'transmitted';
  if (raw === 'cancelled') return 'cancelled';
  return 'queued';
}

export default function BleDownlinkPanel({
  deviceId,
  deviceLabel,
  initialKind = 'message',
}: {
  deviceId: string;
  deviceLabel?: string;
  initialKind?: Command['kind'];
}) {
  const { siteId, user } = useSite();
  const { recordCommand, updateCommand, commandsForSite } = useCommandTracking();
  const [kind, setKind] = useState<Command['kind']>(initialKind);
  const [text, setText] = useState('Hello');
  const [seconds, setSeconds] = useState('30');
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const endpoint = siteId ? pulse('applications', siteId, 'ble_sensors', deviceId, 'downlinks') : '';
  const load = useCallback(async () => {
    if (!endpoint) return;
    try {
      setStatus(await requestJson<Status>(endpoint));
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to load BLE command status');
    }
  }, [endpoint]);

  useEffect(() => {
    setStatus(null);
    void load();
  }, [load]);

  const pending = status?.command && status.command.status !== 'applied';
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void load(), 10000);
    return () => clearInterval(timer);
  }, [pending, load]);

  const bytes = new TextEncoder().encode(text).length;
  const valid =
    kind === 'message'
      ? bytes > 0 && bytes <= 29
      : Number.isInteger(Number(seconds)) && Number(seconds) >= 1;

  async function send(event?: FormEvent, retry = false) {
    event?.preventDefault();
    if (!endpoint || !siteId || busy || (!retry && !valid)) return;
    setBusy(true);
    setError('');
    const cmdLabel = kind === 'message' ? `Message: ${text}` : kind === 'sleep' ? `Deep sleep ${seconds} s` : `Sampling interval ${seconds} s`;
    const requestedVal = kind === 'message' ? text : `${seconds} s`;
    try {
      const result = await requestJson<Status>(endpoint, {
        method: 'POST',
        json: retry
          ? { retry: true }
          : kind === 'message'
            ? { kind, message: text }
            : { kind, interval_seconds: Number(seconds) },
      });
      setStatus(result);
      const nextCmd = result.command;
      recordCommand({
        id: nextCmd ? `ble-${deviceId}-${nextCmd.sequence}` : undefined,
        siteId,
        deviceId,
        deviceLabel: deviceLabel || deviceId,
        transport: 'ble',
        commandLabel: cmdLabel,
        requestedValue: requestedVal,
        reportedValue: nextCmd?.status === 'applied' ? requestedVal : 'Awaiting signed ACK',
        actor: user?.name || 'Operator',
        status: nextCmd ? mapBleStatus(nextCmd) : 'queued',
        detail: `Queued via ${result.bridge_device_id || nextCmd?.bridge_device_id || 'BLE bridge'} · waiting for wake window`,
        gatewayOrBridge: result.bridge_device_id || nextCmd?.bridge_device_id || null,
        queuedAt: nextCmd?.queued_at || new Date().toISOString(),
        resolvedAt: nextCmd?.applied_at || null,
        error: nextCmd?.error || null,
      });
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : 'Unable to queue BLE command';
      setError(msg);
      recordCommand({
        siteId,
        deviceId,
        deviceLabel: deviceLabel || deviceId,
        transport: 'ble',
        commandLabel: cmdLabel,
        requestedValue: requestedVal,
        reportedValue: 'Unchanged',
        actor: user?.name || 'Operator',
        status: 'failed',
        detail: msg,
        error: msg,
        resolvedAt: new Date().toISOString(),
      });
    } finally {
      setBusy(false);
    }
  }

  const command = status?.command;
  const trackedFromServer: TrackedCommand | null = useMemo(() => {
    if (!command || !siteId) return null;
    const mapped = mapBleStatus(command);
    const reqVal = command.kind === 'message' ? command.message || '' : `${command.interval_seconds} s`;
    return {
      id: `ble-${deviceId}-${command.sequence}`,
      siteId,
      deviceId,
      deviceLabel: deviceLabel || deviceId,
      transport: 'ble',
      commandLabel: command.kind === 'message' ? 'BLE message' : command.kind === 'sleep' ? 'One-shot deep sleep' : 'Sampling interval',
      requestedValue: reqVal,
      reportedValue: mapped === 'confirmed' ? reqVal : 'Awaiting signed ACK',
      reportedAt: command.applied_at || null,
      actor: user?.name || 'Operator',
      status: mapped,
      detail:
        mapped === 'confirmed'
          ? `Signed sensor acknowledgment via ${command.bridge_device_id}`
          : command.error || `Waiting for bridge ${command.bridge_device_id} uplink & sensor wake window`,
      gatewayOrBridge: command.bridge_device_id,
      requestedAt: command.queued_at || command.applied_at || new Date().toISOString(),
      queuedAt: command.queued_at || command.applied_at || new Date().toISOString(),
      transmittedAt: mapped === 'transmitted' || mapped === 'confirmed' ? command.applied_at || command.queued_at || new Date().toISOString() : null,
      resolvedAt: command.applied_at || null,
      error: command.error || null,
    };
  }, [command, siteId, deviceId, deviceLabel, user?.name]);

  const deviceLog = useMemo(
    () => commandsForSite(siteId).filter(cmd => cmd.deviceId === deviceId).slice(0, 6),
    [commandsForSite, siteId, deviceId],
  );

  // Keep the persistent CommandTrackingProvider log in sync with the authoritative
  // server state from pulse.ble_downlinks so confirmed or superseded commands do
  // not stay stuck on "Queued · awaiting window".
  useEffect(() => {
    if (!trackedFromServer || !siteId) return;
    const existing = commandsForSite(siteId).filter(cmd => cmd.deviceId === deviceId);
    for (const entry of existing) {
      if (entry.id === trackedFromServer.id) {
        if (
          entry.status !== trackedFromServer.status ||
          entry.reportedValue !== trackedFromServer.reportedValue ||
          entry.resolvedAt !== trackedFromServer.resolvedAt ||
          entry.error !== trackedFromServer.error
        ) {
          updateCommand(entry.id, {
            status: trackedFromServer.status,
            reportedValue: trackedFromServer.reportedValue,
            reportedAt: trackedFromServer.reportedAt,
            detail: trackedFromServer.detail,
            transmittedAt: trackedFromServer.transmittedAt,
            resolvedAt: trackedFromServer.resolvedAt,
            error: trackedFromServer.error,
          });
        }
      } else if (entry.status === 'queued' || entry.status === 'requested' || entry.status === 'transmitted') {
        updateCommand(entry.id, {
          status: 'cancelled',
          detail: 'Superseded by a newer command on this BLE sensor',
          resolvedAt: new Date().toISOString(),
        });
      }
    }
  }, [trackedFromServer, siteId, deviceId, commandsForSite, updateCommand]);

  return (
    <section aria-label="BLE sensor downlink" aria-busy={busy} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h2>BLE sensor downlink</h2>
        <p style={{ margin: '4px 0' }}>Send a message or change the sampling interval through this sensor&apos;s assigned intermediate gateway.</p>
        <p className="muted" style={{ margin: 0 }}>
          Delivery waits for a gateway uplink and the sensor&apos;s next wake window. “Confirmed” requires the sensor&apos;s signed acknowledgment.
        </p>
      </div>

      {trackedFromServer && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
          <CommandInlineCard
            command={trackedFromServer}
            onRetry={pending ? () => void send(undefined, true) : undefined}
          />
          <CommandLifecycleTimeline command={trackedFromServer} />
        </div>
      )}

      <form onSubmit={event => void send(event)} style={{ display: 'grid', gap: 12 }}>
        <label className="form-field">
          Command
          <select value={kind} disabled={busy} onChange={event => setKind(event.target.value as Command['kind'])}>
            <option value="message">Message</option>
            <option value="interval">Sampling interval</option>
            <option value="sleep">One-shot deep sleep</option>
          </select>
        </label>
        {kind === 'message' ? (
          <label className="form-field">
            Message
            <textarea value={text} disabled={busy} rows={2} onChange={event => setText(event.target.value)} />
            <span className="muted">{bytes}/29 UTF-8 bytes. The sensor prints the message on Serial.</span>
          </label>
        ) : (
          <label className="form-field">
            {kind === 'sleep' ? 'Deep sleep duration (seconds)' : 'Sampling interval (seconds)'}
            <input
              type="number"
              min={1}
              step={1}
              value={seconds}
              disabled={busy}
              onChange={event => setSeconds(event.target.value)}
            />
          </label>
        )}
        {pending && (
          <p className="muted" style={{ margin: 0 }}>
            A new command replaces the previous pending command. Retry safely resends the same command.
          </p>
        )}
        <div className="button-row">
          <button type="submit" className="primary" disabled={busy || !status || !valid}>
            {busy ? 'Queueing…' : 'Queue BLE downlink'}
          </button>
          {!!pending && (
            <button type="button" disabled={busy} onClick={() => void send(undefined, true)}>
              Retry pending command
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void load()}>
            Refresh status
          </button>
        </div>
      </form>

      {error && <ConnectionBanner tone="err">{error}</ConnectionBanner>}

      {deviceLog.length > 0 && (
        <CommandLogTable commands={deviceLog} scopeLabel={deviceLabel || deviceId} />
      )}

      <p className="muted" style={{ margin: 0 }}>
        Intermediate gateway: <code>{status?.bridge_device_id || command?.bridge_device_id || 'loading'}</code>
      </p>
    </section>
  );
}
