'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import RenameDevice from './rename-device';
import { pulse, requestJson } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import { listSiteDevices, type PulseEndDevice } from '@/components/premises/data';
import { Flash, Modal, PageHeader, type FlashMessage } from '@/components/ui/resource';
import {
  ConditionCell,
  EmptyState,
  FreshnessStamp,
  LoadingState,
  ResourceIdentity,
  SignalStrip,
  WorkflowProgress,
  evaluateResourceStatus,
} from '@/components/ui/pulse-inventory';

type BleBridge = {
  registered?: boolean;
  device_id: string;
  label?: string | null;
  dev_eui?: string | null;
  device_role?: string | null;
  connection_state: string;
};

type BleSensor = {
  device_id: string;
  sensor_id: string;
  label?: string | null;
  bridge_device_id: string;
  role: string;
  tracking_bridge_count: number;
  tracking_confidence: string;
  connection_state: string;
  last_rssi?: number | null;
  last_received_at?: string | null;
  enabled: boolean;
};

type BleState = {
  key_configured: boolean;
  candidates: BleBridge[];
  bridges: BleBridge[];
  sensors: BleSensor[];
};

export default function BleBridgesClient() {
  const { siteId } = useSite();
  const [state, setState] = useState<BleState | null>(null);
  const [flash, setFlash] = useState<FlashMessage>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'bridge' | 'sensor' | null>(null);

  const [selectedCandidate, setSelectedCandidate] = useState('');
  const [selectedBridge, setSelectedBridge] = useState('');
  const [sensorId, setSensorId] = useState('');
  const [sensorLabel, setSensorLabel] = useState('');
  const [sensorTracker, setSensorTracker] = useState(false);

  const load = useCallback(async () => {
    if (!siteId) {
      setState(null);
      return;
    }
    try {
      const [bleData, siteDevices] = await Promise.all([
        requestJson<{ bridges?: PulseEndDevice[]; sensors?: PulseEndDevice[]; key_configured?: boolean }>(
          pulse('applications', siteId, 'ble_bridges'),
        ),
        listSiteDevices(siteId, 'dashboard'),
      ]);
      const byId = new Map(siteDevices.map(d => [d.device_id, d]));
      const bridges: BleBridge[] = (bleData.bridges ?? []).map(b => ({
        device_id: b.ids.device_id,
        label: byId.get(b.ids.device_id)?.label || b.name || b.ids.device_id,
        dev_eui: b.ids.dev_eui ?? byId.get(b.ids.device_id)?.dev_eui ?? null,
        device_role: b.role ?? 'ble_bridge',
        registered: byId.get(b.ids.device_id)?.registered,
        connection_state: b.connection_state ?? 'never_connected',
      }));
      const candidates: BleBridge[] = siteDevices
        .filter(d => d.transport === 'lorawan' && d.role !== 'ble_bridge')
        .map(d => ({
          device_id: d.device_id,
          label: d.label,
          dev_eui: d.dev_eui,
          device_role: d.role,
          connection_state: d.connection_state ?? 'never_connected',
        }));
      const sensors: BleSensor[] = (bleData.sensors ?? []).map(s => ({
        device_id: s.ids.device_id,
        sensor_id: s.ble?.sensor_id ?? s.ids.device_id,
        label: s.name || s.ids.device_id,
        bridge_device_id: s.ble?.bridge_device_ids?.device_id ?? '',
        role: s.role ?? 'sensor',
        tracking_bridge_count: s.tracking?.bridge_count ?? 0,
        tracking_confidence: s.tracking?.confidence ?? 'none',
        connection_state: s.connection_state ?? 'never_connected',
        last_rssi: s.ble?.rssi ?? null,
        last_received_at: s.last_seen_at ?? null,
        enabled: s.ble?.enabled ?? true,
      }));
      setState({ key_configured: Boolean(bleData.key_configured), candidates, bridges, sensors });
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Unable to load BLE bridges.' });
    }
  }, [siteId]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden && !busy) void load();
    }, 30000);
    return () => clearInterval(timer);
  }, [load, busy]);

  async function mutate(action: () => Promise<unknown>, successMessage: string) {
    if (busy) return false;
    setBusy(true);
    try {
      await action();
      setFlash({ tone: 'good', text: successMessage });
      await load();
      return true;
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'The request was rejected.' });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function enableBridge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!siteId || !selectedCandidate) return;
    const ok = await mutate(
      () => requestJson(pulse('applications', siteId, 'ble_bridges', selectedCandidate), { method: 'PUT', json: { enabled: true } }),
      'BLE bridge enabled.',
    );
    if (ok) {
      setSelectedCandidate('');
      setDialog(null);
    }
  }

  async function registerSensor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!siteId || !selectedBridge || !sensorId.trim()) return;
    const payload: Record<string, unknown> = { sensor_id: sensorId.trim(), tracker: sensorTracker };
    if (sensorLabel.trim()) payload.name = sensorLabel.trim();
    const ok = await mutate(
      () => requestJson(pulse('applications', siteId, 'ble_bridges', selectedBridge, 'sensors'), { method: 'POST', json: payload }),
      sensorTracker ? 'Indoor tracker registered.' : 'Sensor registered.',
    );
    if (ok) {
      setSensorId('');
      setSensorLabel('');
      setSensorTracker(false);
      setDialog(null);
    }
  }

  const candidates = (state?.candidates || []).filter(d => d.device_role !== 'ble_bridge');
  const bridges = state?.bridges || [];
  const sensors = state?.sensors || [];

  const bridgeName = (id: string) => {
    const bridge = bridges.find(b => b.device_id === id);
    return bridge ? bridge.label || bridge.device_id : id;
  };

  return (
    <>
      <PageHeader
        title="Intermediate gateways"
        count={state ? bridges.length : null}
        description="LilyGO bridges that relay BLE sensors over LoRaWAN: BLE sensor → bridge → LoRaWAN gateway → Smart Building. Each sensor keeps its own readings, placement and alerts."
        actions={
          <button type="button" disabled={busy} onClick={() => void load()}>
            <Icon name="refresh" />
            Refresh
          </button>
        }
      />

      {state && !state.key_configured && (
        <Flash
          message={{
            tone: 'warn',
            text: "BLE authentication is not configured. Generate the building's BLE credentials with the firmware setup tool and use the same key on the platform server.",
          }}
        />
      )}
      <Flash message={flash} onDismiss={() => setFlash(null)} />

      <section className="pi-inventory" style={{ marginBottom: 24 }}>
        <div className="pi-inventory-header">
          <div>
            <h2>Intermediate gateways</h2>
            <p>Joined LoRaWAN nodes running the BLE gateway firmware.</p>
          </div>
          <div>
            <button type="button" className="primary" disabled={busy || !state} onClick={() => setDialog('bridge')}>
              <Icon name="plus" />
              Enable bridge
            </button>
          </div>
        </div>

        {!state ? (
          <div style={{ padding: 16 }}>
            <LoadingState label="Loading intermediate gateways" lines={3} />
          </div>
        ) : !bridges.length ? (
          <div style={{ padding: 16 }}>
            <EmptyState
              icon="bluetooth"
              title="No intermediate gateways yet"
              description="Enable a joined LilyGO LoRaWAN node as an intermediate gateway to relay BLE sensors."
              action={
                <button type="button" className="primary small" disabled={busy} onClick={() => setDialog('bridge')}>
                  Enable bridge
                </button>
              }
            />
          </div>
        ) : (
          <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
            <table>
              <thead>
                <tr>
                  <th>Bridge</th>
                  <th>Condition</th>
                  <th style={{ width: 112 }}>Signals</th>
                  <th className="num">Linked sensors</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody id="bleBridges">
                {bridges.map(bridge => {
                  const linked = sensors.filter(s => s.bridge_device_id === bridge.device_id).length;
                  const status = evaluateResourceStatus({
                    connectionState: bridge.connection_state,
                    operatingLabel: linked > 0 ? `Relaying ${linked} BLE` : 'Standby',
                  });
                  return (
                    <tr key={bridge.device_id}>
                      <td>
                        <ResourceIdentity
                          name={bridge.label || bridge.device_id}
                          technology="ble_bridge"
                          identifier={bridge.dev_eui ? `eui-${bridge.dev_eui}` : bridge.device_id}
                        />
                      </td>
                      <td>
                        <ConditionCell status={status} />
                      </td>
                      <td>
                        <SignalStrip signals={status.signals} />
                      </td>
                      <td className="num">{linked}</td>
                      <td>
                        <div className="row-actions">
                          {siteId && <RenameDevice siteId={siteId} deviceId={bridge.device_id} label={bridge.label}
                            registered={!!bridge.registered} onSaved={load} />}
                          <button
                            type="button"
                            disabled={busy || linked > 0}
                            title={linked > 0 ? 'Reassign or remove linked sensors first' : undefined}
                            onClick={() =>
                              void mutate(
                                () =>
                                  requestJson(pulse('applications', siteId!, 'ble_bridges', bridge.device_id), {
                                    method: 'PUT',
                                    json: { enabled: false },
                                  }),
                                'Bridge disabled.',
                              )
                            }
                          >
                            Disable bridge
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="pi-inventory">
        <div className="pi-inventory-header">
          <div>
            <h2>BLE sensors</h2>
            <p>
              Identity stays the same when a sensor moves to another intermediate gateway; only the route changes. Place them in{' '}
              <Link href="/premises">Premises</Link>; manage profiles in{' '}
              <Link href="/device-capabilities-manager">End devices</Link>.
            </p>
          </div>
          <div>
            <button type="button" className="primary" disabled={busy || !bridges.length} onClick={() => setDialog('sensor')}>
              <Icon name="plus" />
              Register sensor
            </button>
          </div>
        </div>

        {!state ? (
          <div style={{ padding: 16 }}>
            <LoadingState label="Loading BLE sensors" lines={4} />
          </div>
        ) : !sensors.length ? (
          <div style={{ padding: 16 }}>
            <EmptyState
              icon="bluetooth"
              title="No BLE sensors yet"
              description="Power a configured sensor near an enabled intermediate gateway and wait for its next LoRaWAN uplink."
              action={
                bridges.length > 0 ? (
                  <button type="button" className="primary small" disabled={busy} onClick={() => setDialog('sensor')}>
                    Register sensor
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
            <table>
              <thead>
                <tr>
                  <th>Sensor</th>
                  <th>Condition</th>
                  <th style={{ width: 112 }}>Signals</th>
                  <th>Mode</th>
                  <th>Route via</th>
                  <th className="num">BLE signal</th>
                  <th>Last sample</th>
                  <th>Reception</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody id="bleSensors">
                {sensors.map(sensor => {
                  const isTracker = sensor.role === 'ble_tracker';
                  const status = evaluateResourceStatus({
                    connectionState: sensor.connection_state,
                    lastSeenAt: sensor.last_received_at,
                    operatingLabel: sensor.enabled ? (isTracker ? 'Tracking' : 'Reporting') : 'Paused',
                  });
                  return (
                    <tr key={sensor.device_id}>
                      <td>
                        <ResourceIdentity
                          name={
                            <Link href={`/device-capabilities-manager?device_id=${encodeURIComponent(sensor.device_id)}`}>
                              {sensor.label || sensor.device_id}
                            </Link>
                          }
                          technology="ble"
                          identifier={`ble-${sensor.sensor_id}`}
                          via={isTracker ? 'All bridges (RSSI)' : bridgeName(sensor.bridge_device_id)}
                        />
                      </td>
                      <td>
                        <ConditionCell status={status} />
                      </td>
                      <td>
                        <SignalStrip signals={status.signals} />
                      </td>
                      <td>
                        <label className="ble-toggle">
                          <input
                            type="checkbox"
                            checked={isTracker}
                            disabled={busy}
                            aria-label={`Indoor tracker mode for ${sensor.label || sensor.sensor_id}`}
                            onChange={e =>
                              void mutate(
                                () =>
                                  requestJson(pulse('applications', siteId!, 'ble_sensors', sensor.device_id), {
                                    method: 'PUT',
                                    json: {
                                      bridge_device_ids: { device_id: sensor.bridge_device_id },
                                      enabled: sensor.enabled,
                                      role: e.target.checked ? 'ble_tracker' : 'sensor',
                                    },
                                  }),
                                e.target.checked ? 'Switched to indoor tracker (RSSI).' : 'Switched to fixed BLE sensor.',
                              )
                            }
                          />
                          {isTracker ? 'Indoor tracker' : 'Fixed sensor'}
                        </label>
                        {isTracker && (
                          <span className="cell-sub">
                            {sensor.tracking_bridge_count > 0
                              ? `${sensor.tracking_bridge_count} bridge(s) · ${sensor.tracking_confidence.replace('_', ' ')}`
                              : 'Waiting for placed bridges'}
                          </span>
                        )}
                      </td>
                      <td>
                        {isTracker ? (
                          <span className="muted">All bridges (RSSI)</span>
                        ) : (
                          <select
                            className="ble-route-select"
                            aria-label={`Bridge for ${sensor.label || sensor.sensor_id}`}
                            disabled={busy}
                            value={sensor.bridge_device_id}
                            onChange={e =>
                              void mutate(
                                () =>
                                  requestJson(pulse('applications', siteId!, 'ble_sensors', sensor.device_id), {
                                    method: 'PUT',
                                    json: { bridge_device_ids: { device_id: e.target.value }, enabled: sensor.enabled },
                                  }),
                                `Route changed to ${bridgeName(e.target.value)}.`,
                              )
                            }
                          >
                            {bridges.map(bridge => (
                              <option key={bridge.device_id} value={bridge.device_id}>
                                {bridge.label || bridge.device_id}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td className="num">{sensor.last_rssi == null ? '—' : `${sensor.last_rssi} dBm`}</td>
                      <td>
                        <FreshnessStamp
                          freshness={status.freshness}
                          lastSeenAt={sensor.last_received_at}
                          reason="Waiting for first sample"
                        />
                      </td>
                      <td>
                        <label className="ble-toggle">
                          <input
                            type="checkbox"
                            checked={sensor.enabled}
                            disabled={busy}
                            aria-label={`Enable reception for ${sensor.label || sensor.sensor_id}`}
                            onChange={e =>
                              void mutate(
                                () =>
                                  requestJson(pulse('applications', siteId!, 'ble_sensors', sensor.device_id), {
                                    method: 'PUT',
                                    json: { bridge_device_ids: { device_id: sensor.bridge_device_id }, enabled: e.target.checked },
                                  }),
                                e.target.checked ? 'Reception enabled.' : 'Reception paused.',
                              )
                            }
                          />
                          {sensor.enabled ? 'On' : 'Paused'}
                        </label>
                      </td>
                      <td>
                        <div className="row-actions">
                          {siteId && <RenameDevice siteId={siteId} deviceId={sensor.device_id} label={sensor.label}
                            registered={false} onSaved={load} />}
                          <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  `Remove ${sensor.label || sensor.sensor_id}? Its broadcasts are ignored until you register it again.`,
                                )
                              ) {
                                return;
                              }
                              void mutate(
                                () => requestJson(pulse('applications', siteId!, 'devices', sensor.device_id), { method: 'DELETE' }),
                                'BLE sensor removed.',
                              );
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {dialog === 'bridge' && (
        <Modal
          title="Enable a bridge"
          description="Flash the BLE gateway firmware and approve its LoRaWAN join under Devices → Enrollment, then pick the node here."
          onClose={() => !busy && setDialog(null)}
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button type="submit" form="bridgeForm" className="primary" disabled={busy || !selectedCandidate}>
                Enable as bridge
              </button>
            </>
          }
        >
          <form id="bridgeForm" onSubmit={e => void enableBridge(e)}>
            <label className="form-field">
              LoRaWAN node
              <select required disabled={busy} value={selectedCandidate} onChange={e => setSelectedCandidate(e.target.value)}>
                <option value="">{candidates.length ? 'Select a joined node' : 'No joined nodes available'}</option>
                {candidates.map(device => (
                  <option key={device.device_id} value={device.device_id}>
                    {device.label || device.device_id}
                  </option>
                ))}
              </select>
            </label>
          </form>
        </Modal>
      )}

      {dialog === 'sensor' && (
        <Modal
          wide
          title="Register a BLE sensor"
          description="Optional: name a sensor before installation. Authenticated sensors otherwise register themselves."
          onClose={() => !busy && setDialog(null)}
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button type="submit" form="sensorForm" className="primary" disabled={busy || !selectedBridge}>
                Register sensor
              </button>
            </>
          }
        >
          <WorkflowProgress
            steps={[
              { id: 'gw', label: 'Gateway', status: selectedBridge ? 'complete' : 'current' },
              { id: 'disc', label: 'Discover', status: selectedBridge ? 'complete' : 'upcoming' },
              { id: 'id', label: 'Identify & name', status: selectedBridge ? 'current' : 'upcoming' },
              { id: 'place', label: 'Place', status: 'upcoming' },
              { id: 'prov', label: 'Provision', status: 'upcoming' },
            ]}
          />
          <form id="sensorForm" onSubmit={e => void registerSensor(e)}>
            <label className="form-field">
              Bridge
              <select required disabled={busy} value={selectedBridge} onChange={e => setSelectedBridge(e.target.value)}>
                <option value="">Select a bridge</option>
                {bridges.map(bridge => (
                  <option key={bridge.device_id} value={bridge.device_id}>
                    {bridge.label || bridge.device_id}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              Sensor ID
              <input
                required
                pattern="[0-9A-Fa-f]{12}"
                maxLength={12}
                placeholder="12 hex digits from USB Serial"
                disabled={busy}
                value={sensorId}
                onChange={e => setSensorId(e.target.value)}
              />
            </label>
            <label className="form-field">
              Name
              <input
                maxLength={48}
                placeholder="Optional, e.g. Office 308 environment"
                disabled={busy}
                value={sensorLabel}
                onChange={e => setSensorLabel(e.target.value)}
              />
            </label>
            <label className="form-check">
              <input
                type="checkbox"
                checked={sensorTracker}
                disabled={busy}
                onChange={e => setSensorTracker(e.target.checked)}
              />
              Indoor tracker (estimate position from BLE bridge RSSI)
            </label>
          </form>
        </Modal>
      )}
    </>
  );
}
