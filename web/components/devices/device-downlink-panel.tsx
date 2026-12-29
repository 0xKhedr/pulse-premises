'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { requestJson, tts } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { listTtsDevices } from '@/components/premises/data';
import {
  CommandInlineCard,
  CommandLifecycleTimeline,
  CommandLogTable,
  useCommandTracking,
} from '@/components/ui/command-tracking';
import { ConnectionBanner } from '@/components/ui/pulse-inventory';
import BleDownlinkPanel from './ble-downlink-panel';

type DownlinkTarget = {
  device_id: string;
  label?: string | null;
};

export type DeviceDownlinkPanelProps = {
  selectedDeviceId?: string;
  transport?: string | null;
  /** Optional list of devices for bulk command sending (only LoRaWAN targets are sent; unsupported are listed). */
  bulkDevices?: Array<{ device_id: string; label?: string | null; transport?: string | null }>;
  focusTrigger?: number;
  /** Rendered inside a modal: no card frame or heading. */
  embedded?: boolean;
};

function encodePayload(payload: string, encoding: 'text' | 'hex' | 'base64'): Uint8Array {
  if (encoding === 'text') {
    return new TextEncoder().encode(payload);
  }
  const compact = payload.replace(/\s/g, '');
  if (encoding === 'hex') {
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(compact)) {
      throw new Error('Enter complete hex byte pairs, for example 48 65 6C 6C 6F.');
    }
    const pairs = compact.match(/../g) || [];
    return Uint8Array.from(pairs, pair => parseInt(pair, 16));
  }
  try {
    const decoded = atob(compact);
    return Uint8Array.from(decoded, char => char.charCodeAt(0));
  } catch {
    throw new Error('Enter a valid Base64 payload.');
  }
}

export default function DeviceDownlinkPanel(props: DeviceDownlinkPanelProps) {
  const isBle = props.transport
    ? props.transport.toLowerCase() === 'ble'
    : Boolean(props.selectedDeviceId?.startsWith('ble-'));
  if (!props.bulkDevices?.length && props.selectedDeviceId && isBle) {
    return <BleDownlinkPanel deviceId={props.selectedDeviceId} />;
  }
  return <LorawanDownlinkPanel {...props} />;
}

function LorawanDownlinkPanel({ selectedDeviceId, bulkDevices, focusTrigger, embedded = false }: DeviceDownlinkPanelProps) {
  const { siteId, user } = useSite();
  const { recordCommand, cancelCommand, latestForDevice, commandsForSite } = useCommandTracking();
  const sectionRef = useRef<HTMLElement | null>(null);
  const [targets, setTargets] = useState<DownlinkTarget[]>([]);
  const [targetId, setTargetId] = useState(selectedDeviceId || '');
  const [fPort, setFPort] = useState('1');
  const [encoding, setEncoding] = useState<'text' | 'hex' | 'base64'>('text');
  const [payload, setPayload] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState(
    'Choose a device that has joined the network. Acceptance by TTS queues the downlink but does not confirm execution.',
  );
  const [isError, setIsError] = useState(false);

  const isBulk = Boolean(bulkDevices && bulkDevices.length > 0);
  const bulkSupported = useMemo(
    () => (bulkDevices ?? []).filter(d => (d.transport ? d.transport.toLowerCase() !== 'ble' : !d.device_id.startsWith('ble-'))),
    [bulkDevices],
  );
  const bulkUnsupported = useMemo(
    () => (bulkDevices ?? []).filter(d => (d.transport ? d.transport.toLowerCase() === 'ble' : d.device_id.startsWith('ble-'))),
    [bulkDevices],
  );

  const loadTargets = useCallback(async (preferred?: string) => {
    if (!siteId) {
      setTargets([]);
      return;
    }
    setLoading(true);
    try {
      const devices = await listTtsDevices(siteId, 'name');
      const list = devices.map(d => ({ device_id: d.ids.device_id, label: d.name || d.ids.device_id }));
      setTargets(list);
      if (preferred && list.some(d => d.device_id === preferred)) {
        setTargetId(preferred);
      }
      setIsError(false);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to load downlink targets.');
      setIsError(true);
    } finally {
      setLoading(false);
    }
  }, [siteId]);

  useEffect(() => {
    const initialFromUrl =
      selectedDeviceId || new URLSearchParams(window.location.search).get('device_id') || '';
    void loadTargets(initialFromUrl);
  }, [loadTargets, selectedDeviceId]);

  useEffect(() => {
    if (!focusTrigger || !selectedDeviceId) return;
    if (targets.some(d => d.device_id === selectedDeviceId)) {
      setTargetId(selectedDeviceId);
    } else {
      void loadTargets(selectedDeviceId);
    }
    sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusTrigger, selectedDeviceId, targets, loadTargets]);

  const preview = useMemo(() => {
    if (!payload) {
      return { valid: false, sizeText: '0 / 51 bytes', hex: '' };
    }
    try {
      const raw = encodePayload(payload, encoding);
      const hex = Array.from(raw, byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
      const valid = raw.length >= 1 && raw.length <= 51;
      const sizeText = raw.length > 51 ? `${raw.length} / 51 bytes — shorten the payload` : `${raw.length} / 51 bytes`;
      return { valid, sizeText, hex };
    } catch (err) {
      return {
        valid: false,
        sizeText: err instanceof Error ? err.message : 'Invalid payload',
        hex: '',
      };
    }
  }, [payload, encoding]);

  const parsedPort = Number(fPort);
  const canSend =
    !sending &&
    !loading &&
    (isBulk ? bulkSupported.length > 0 : Boolean(targetId)) &&
    preview.valid &&
    Number.isInteger(parsedPort) &&
    parsedPort >= 1 &&
    parsedPort <= 223;

  const activeCommand = targetId ? latestForDevice(targetId) : null;
  const deviceLog = useMemo(
    () => commandsForSite(siteId).filter(cmd => !targetId || isBulk || cmd.deviceId === targetId).slice(0, 8),
    [commandsForSite, siteId, targetId, isBulk],
  );

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || !siteId) return;
    setSending(true);
    setIsError(false);
    setMessage('Queueing downlink in TTS…');
    const actor = user?.name || 'Operator';
    const recipients = isBulk
      ? bulkSupported.map(d => ({ device_id: d.device_id, label: d.label || d.device_id }))
      : [
          {
            device_id: targetId,
            label: targets.find(t => t.device_id === targetId)?.label || targetId,
          },
        ];

    try {
      const raw = encodePayload(payload, encoding);
      const frmPayload = btoa(String.fromCharCode(...raw));
      const cmdSummary = encoding === 'text' ? payload.trim().slice(0, 32) || `${raw.length} B` : `${raw.length} B (${encoding})`;
      let succeeded = 0;
      let failedCount = 0;

      for (const recipient of recipients) {
        const nowIso = new Date().toISOString();
        try {
          await requestJson(tts('as', 'applications', siteId, 'devices', recipient.device_id, 'down', 'push'), {
            method: 'POST',
            json: {
              downlinks: [
                {
                  f_port: parsedPort,
                  frm_payload: frmPayload,
                  confirmed,
                  priority: 'NORMAL',
                },
              ],
            },
          });
          succeeded += 1;
          recordCommand({
            siteId,
            deviceId: recipient.device_id,
            deviceLabel: recipient.label,
            transport: 'lorawan',
            commandLabel: `FPort ${parsedPort}: ${cmdSummary}`,
            requestedValue: cmdSummary,
            reportedValue: 'No matching report yet',
            actor,
            status: 'queued',
            detail: `Queued in TTS (${raw.length} B, FPort ${parsedPort}) · awaiting Class A receive window`,
            fPort: parsedPort,
            requestedAt: nowIso,
            queuedAt: new Date().toISOString(),
          });
        } catch (err) {
          failedCount += 1;
          const errMsg = err instanceof Error ? err.message : 'Downlink rejected by TTS';
          recordCommand({
            siteId,
            deviceId: recipient.device_id,
            deviceLabel: recipient.label,
            transport: 'lorawan',
            commandLabel: `FPort ${parsedPort}: ${cmdSummary}`,
            requestedValue: cmdSummary,
            reportedValue: 'Unchanged',
            actor,
            status: 'failed',
            detail: errMsg,
            error: errMsg,
            fPort: parsedPort,
            requestedAt: nowIso,
            resolvedAt: new Date().toISOString(),
          });
        }
      }

      if (failedCount > 0 && succeeded === 0) {
        setMessage('The downlink request was rejected by TTS. See the command log below.');
        setIsError(true);
      } else if (isBulk) {
        setMessage(
          `Queued for ${succeeded} of ${recipients.length} LoRaWAN device(s). Waiting for Class A receive windows — receipt is not yet confirmed.`,
        );
        setIsError(failedCount > 0);
      } else {
        setMessage(
          `${raw.length} byte(s) queued for ${recipients[0].label} on port ${parsedPort}. Waiting for a Class A receive window after an uplink. Receipt is not yet confirmed.`,
        );
        setIsError(false);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'The downlink request was not accepted.');
      setIsError(true);
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      ref={sectionRef}
      className={embedded ? 'downlink-panel embedded' : 'card full downlink-panel'}
      id="deviceDownlinks"
      data-downlink-panel
      aria-label="Send downlink"
      aria-busy={sending || loading}
    >
      {!embedded && (
        <>
          <h2>Send downlink</h2>
          <p className="muted">
            Class A: messages wait in TTN until a receive window after the device&apos;s next uplink. Queued does not mean
            received. Leave the node sending uplinks.
          </p>
        </>
      )}

      {isBulk && (
        <div style={{ marginBottom: 16 }}>
          <ConnectionBanner tone={bulkUnsupported.length ? 'warn' : 'info'} title="Bulk command scope.">
            Sending to {bulkSupported.length} LoRaWAN {bulkSupported.length === 1 ? 'device' : 'devices'}.
            {bulkUnsupported.length > 0 && (
              <>
                {' '}
                {bulkUnsupported.length} BLE {bulkUnsupported.length === 1 ? 'device does' : 'devices do'} not support raw LoRaWAN downlinks and will be skipped:{' '}
                {bulkUnsupported.map(d => d.label || d.device_id).join(', ')}.
              </>
            )}
          </ConnectionBanner>
        </div>
      )}

      <form onSubmit={e => void handleSubmit(e)}>
        <div className="form-grid">
          {!isBulk && (
            <label className="form-field">
              Device
              <select
                required
                disabled={sending || loading}
                value={targetId}
                onChange={e => setTargetId(e.target.value)}
              >
                <option value="">
                  {loading
                    ? 'Loading devices…'
                    : targets.length
                      ? 'Choose a device'
                      : 'No joined devices available'}
                </option>
                {targets.map(device => (
                  <option key={device.device_id} value={device.device_id}>
                    {device.label || device.device_id} ({device.device_id})
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="form-field">
            Application port (FPort)
            <input
              type="number"
              min={1}
              max={223}
              step={1}
              required
              disabled={sending}
              value={fPort}
              onChange={e => setFPort(e.target.value)}
            />
          </label>

          <label className="form-field">
            Payload format
            <select
              disabled={sending}
              value={encoding}
              onChange={e => setEncoding(e.target.value as 'text' | 'hex' | 'base64')}
            >
              <option value="text">UTF-8 text</option>
              <option value="hex">Hexadecimal bytes</option>
              <option value="base64">Base64 bytes</option>
            </select>
          </label>

          <label className="downlink-confirmed">
            <input
              type="checkbox"
              disabled={sending}
              checked={confirmed}
              onChange={e => setConfirmed(e.target.checked)}
            />
            Confirmed downlink (ACK in a later uplink)
          </label>
        </div>

        <label className="downlink-payload-label">
          Payload
          <textarea
            rows={3}
            maxLength={4096}
            placeholder="Hello from the portal"
            required
            disabled={sending}
            value={payload}
            onChange={e => setPayload(e.target.value)}
          />
        </label>

        <p className="muted">{preview.sizeText}</p>
        {preview.hex && (
          <pre className="downlink-preview" aria-label="Payload bytes in hexadecimal">
            {preview.hex}
          </pre>
        )}

        <div className="downlink-actions">
          <button type="submit" className="btn" disabled={!canSend}>
            {sending ? 'Queueing…' : 'Queue downlink'}
          </button>
          <button
            type="button"
            className="btn secondary"
            disabled={sending || loading}
            onClick={() => void loadTargets(targetId)}
          >
            Refresh devices
          </button>
        </div>
      </form>

      <div style={{ marginTop: 16 }}>
        <ConnectionBanner tone={isError ? 'err' : 'info'}>
          {message}
        </ConnectionBanner>
      </div>

      {!isBulk && activeCommand && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginTop: 16 }}>
          <CommandInlineCard
            command={activeCommand}
            onCancel={() => cancelCommand(activeCommand.id)}
          />
          <CommandLifecycleTimeline command={activeCommand} />
        </div>
      )}

      {deviceLog.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <CommandLogTable
            commands={deviceLog}
            scopeLabel={isBulk ? 'Site commands' : targets.find(t => t.device_id === targetId)?.label || targetId}
          />
        </div>
      )}
    </section>
  );
}
