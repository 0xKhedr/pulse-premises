'use client';

// A device's own page: resource tree | Carbon Overview, Controls (Downlinks), Configuration & Technical.
// Applies Pulse Inventory: ResourceIdentity, 1b Condition + SignalStrip, MeasurementTile, 1d/1e/1f Commands.

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import RenameDevice from '@/components/devices/rename-device';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import DeviceConfigurationClient from '@/components/devices/device-configuration-client';
import DeviceDownlinkPanel from '@/components/devices/device-downlink-panel';
import {
  CommandInlineCard,
  CommandLifecycleTimeline,
  CommandLogTable,
  useCommandTracking,
} from '@/components/ui/command-tracking';
import {
  ConditionCell,
  ConnectionBanner,
  EmptyState,
  ErrorState,
  FreshnessStamp,
  LoadingState,
  ResourceIdentity,
  SignalStrip,
  evaluateResourceStatus,
  resolveTechnology,
} from '@/components/ui/pulse-inventory';
import { assetHref, buildingHref, deviceFrom, type PulseEndDevice, type TtsEndDevice } from './data';
import ResourceTree, { pageHref } from './resource-tree';
import { Readings } from './readings';
import { usePremises } from './use-premises';
import type { PremisesDevice } from './types';

type Tab = 'overview' | 'controls' | 'configuration' | 'technical';
type UplinkMessage = { received_at: string; decoded_payload?: Record<string, unknown> | null };
type UplinkHistory = { uplink_messages?: UplinkMessage[] };

export default function DeviceClient({ deviceId, siteId }: { deviceId: string; siteId: string }) {
  const { premises, reload } = usePremises(siteId, { live: true });
  const { latestForDevice, commandsForSite, cancelCommand } = useCommandTracking();
  const [device, setDevice] = useState<(PremisesDevice & { registered?: boolean }) | null>(null);
  const [history, setHistory] = useState<UplinkMessage[]>([]);
  const [tab, setTab] = useState<Tab>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [registered, part, samples] = await Promise.all([
        requestJson<TtsEndDevice>(`${tts('applications', siteId, 'devices', deviceId)}?field_mask=name,locations,last_seen_at`).catch(() => null),
        requestJson<PulseEndDevice>(`${pulse('applications', siteId, 'devices', deviceId)}?surface=all`).catch(() => null),
        requestJson<UplinkHistory>(`${pulse('applications', siteId, 'devices', deviceId, 'uplink_messages')}?limit=20&order=-received_at`).catch(() => ({ uplink_messages: [] })),
      ]);
      if (!registered && !part) throw new Error('Device not found');
      setDevice(deviceFrom(siteId, part, registered));
      setHistory(samples.uplink_messages ?? []);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the device');
    } finally {
      setLoading(false);
    }
  }, [siteId, deviceId]);

  useEffect(() => {
    void load();
  }, [load, premises]);

  const activeCommand = latestForDevice(deviceId);
  const deviceCommands = useMemo(
    () => commandsForSite(siteId).filter(cmd => cmd.deviceId === deviceId),
    [commandsForSite, siteId, deviceId],
  );

  const building = premises?.buildings.find(b => b.id === device?.building_id);
  const floor = premises?.floors.find(f => f.id === device?.floor_id);
  const zone = premises?.zones.find(z => z.id === device?.zone_id);
  const asset = premises?.assets.find(a => a.id === device?.asset_id);
  const place = device?.site_id
    ? [premises?.site.name ?? siteId, building?.name, floor?.name, zone?.name, asset?.name].filter(Boolean).join(' › ')
    : '';
  const probes = device?.role === 'ble_bridge' && device.telemetry_fields?.some(field => field.field_key === 'temperature_2');
  const historyKeys = [
    ...new Set(
      [...(probes ? ['temperature_1', 'temperature_2'] : []), ...history.flatMap(sample =>
        Object.keys(sample.decoded_payload ?? {}).filter(key => typeof sample.decoded_payload?.[key] === 'number'),
      )],
    ),
  ].filter(key => !probes || key !== 'temperature').slice(0, 6);

  const evaluated = useMemo(
    () =>
      evaluateResourceStatus({
        connectionState: device?.connection_state || device?.status,
        lastSeenAt: device?.last_seen_at || device?.last_seen,
        staleAfterSeconds: device?.stale_after_seconds,
        offlineAfterSeconds: device?.offline_after_seconds,
        alarmActive: device?.alarm_active,
        alarmMessage: device?.alarm_message,
        pendingCommandLabel:
          activeCommand && ['requested', 'queued', 'transmitted'].includes(activeCommand.status)
            ? `${activeCommand.commandLabel} requested · awaiting report`
            : null,
        formatterPending: device?.configuration_status === 'formatter_pending',
        hasData: Boolean(
          device?.display_telemetry?.length ||
            (device?.telemetry && Object.keys(device.telemetry).length > 0),
        ),
      }),
    [device, activeCommand],
  );

  const tech = resolveTechnology(device?.transport, device?.role);

  return (
    <div className="app-frame two-pane">
      <section className="pane" aria-label="Resources">
        <div className="pane-toolbar">
          <h2>Resources</h2>
        </div>
        <div className="pane-body">
          {premises ? (
            <ResourceTree premises={premises} selection={{ kind: 'device', id: deviceId }} linkTo={node => pageHref(premises, node)} />
          ) : (
            <p className="muted" style={{ padding: 16, fontSize: 12 }}>
              {siteId ? (
                'Loading…'
              ) : (
                <>
                  This device is not on a site yet. <Link href="/premises">Place it in Premises</Link>.
                </>
              )}
            </p>
          )}
        </div>
      </section>

      <section className="pane" aria-label="Device">
        <div className="pane-toolbar" style={{ minHeight: 56, padding: '8px 16px' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ResourceIdentity
              size="lg"
              name={device?.label || deviceId}
              technology={device ? tech : null}
              location={place || 'Not placed on a floor'}
            />
          </div>
          {device && <SignalStrip signals={evaluated.signals} />}
          {device && <RenameDevice siteId={siteId} deviceId={deviceId} label={device.label}
            registered={device.transport !== 'ble' && !!device.registered} onSaved={reload} />}
          {siteId && (
            <Link className="btn secondary" href={`/premises?site=${encodeURIComponent(siteId)}&select=device:${encodeURIComponent(deviceId)}`}>
              <Icon name="pin" /> Show in Premises
            </Link>
          )}
        </div>

        <div className="flat-tabs" role="tablist" aria-label="Device sections">
          {(
            [
              ['overview', 'Overview'],
              ['controls', 'Controls & commands'],
              ['configuration', 'Configuration'],
              ['technical', 'Technical'],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </div>

        <div className="pane-body" role="tabpanel">
          {loading && !device && (
            <div className="pane-padded">
              <LoadingState label="Loading device" lines={5} />
            </div>
          )}

          {error && !device && (
            <div className="pane-padded">
              <ErrorState
                title="Couldn't load device"
                description={`${error}. Nothing was changed.`}
                onRetry={() => void load()}
              />
            </div>
          )}

          {error && device && (
            <div style={{ padding: '12px 16px 0' }}>
              <ConnectionBanner tone="err" title="Refresh failed.">
                {error}
              </ConnectionBanner>
            </div>
          )}

          {tab === 'overview' && device && (
            <div className="pane-padded" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {device.alarm_active && (
                <ConnectionBanner tone="warn" title="Active alert.">
                  {device.alarm_message || 'Device reported a condition outside its configured limits.'}
                </ConnectionBanner>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap', padding: 16, background: 'var(--layer)', border: '1px solid var(--border)' }}>
                <ConditionCell status={evaluated} size={20} />
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                  <SignalStrip signals={evaluated.signals} />
                  <FreshnessStamp
                    freshness={evaluated.freshness}
                    lastSeenAt={device.last_seen_at}
                    expectedIntervalSeconds={device.stale_after_seconds}
                  />
                </div>
              </div>

              {activeCommand && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
                  <CommandInlineCard command={activeCommand} onCancel={() => cancelCommand(activeCommand.id)} />
                  <CommandLifecycleTimeline command={activeCommand} />
                </div>
              )}

              <div>
                <h3 style={{ marginBottom: 10 }}>Latest measurements</h3>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <Readings device={device} />
                </div>
              </div>

              <div className="pi-relationships" style={{ padding: 16, background: 'var(--layer)', border: '1px solid var(--border)' }}>
                <span className="pi-relationships-title">Relationships</span>
                {premises?.site && (
                  <Link href={`/premises?site=${encodeURIComponent(siteId)}`}>Site · {premises.site.name}</Link>
                )}
                {building && (
                  <Link href={buildingHref(siteId, building.id)}>Building · {building.name}</Link>
                )}
                {asset && (
                  <Link href={assetHref(siteId, asset.id)}>Asset · {asset.name}</Link>
                )}
                {zone && <span>Zone · {zone.name}</span>}
                {device.profile_name && (
                  <Link href="/sensor-profile-manager">Profile · {device.profile_name}</Link>
                )}
                {device.role === 'ble_tracker' && (
                  <span>
                    Tracking fix ·{' '}
                    {device.tracking?.bridge_count
                      ? `${device.tracking.bridge_count} bridge(s) · ${device.tracking.confidence.replace('_', ' ')}`
                      : 'Waiting for placed BLE bridges'}
                  </span>
                )}
              </div>

              <div>
                <h3 style={{ marginBottom: 10 }}>Recent samples</h3>
                {history.length ? (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Received</th>
                          {historyKeys.map(key => (
                            <th key={key}>{probes && key === 'temperature_1' ? 'Ambient (°C)' : probes && key === 'temperature_2' ? 'Surface (°C)' : (key.charAt(0).toUpperCase() + key.slice(1)).replaceAll('_', ' ')}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {history.map(sample => (
                          <tr key={sample.received_at}>
                            <td>{new Date(sample.received_at).toLocaleString()}</td>
                            {historyKeys.map(key => (
                              <td key={key}>{String(sample.decoded_payload?.[key] ?? '—')}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon="chart"
                    title="No samples received yet"
                    description="Decoded uplinks from this device will appear here once it reports."
                  />
                )}
              </div>
            </div>
          )}

          {tab === 'controls' && (
            <div className="pane-padded" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <DeviceDownlinkPanel selectedDeviceId={deviceId} transport={device?.transport} embedded />
              {deviceCommands.length > 0 && (
                <CommandLogTable commands={deviceCommands} scopeLabel={device?.label || deviceId} />
              )}
            </div>
          )}

          {tab === 'configuration' && (
            <div className="pane-padded">
              <DeviceConfigurationClient deviceId={deviceId} label={device?.label} transport={device?.transport}
                bridge={device?.role === 'ble_bridge'} reportedSeconds={Number(device?.telemetry?.bridge_interval_seconds) || undefined} />
            </div>
          )}

          {tab === 'technical' && device && (
            <div className="pane-padded" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <ResourceIdentity
                size="lg"
                name={device.label || device.device_id}
                technology={tech}
                location={place || 'Unplaced'}
                identifier={device.dev_eui ? `eui-${device.dev_eui}` : device.device_id}
              />
              <dl className="prop-list" style={{ gridTemplateColumns: '160px minmax(0, 1fr)', padding: 16, background: 'var(--layer)', border: '1px solid var(--border)' }}>
                <dt>Device ID</dt>
                <dd>
                  <code>{device.device_id}</code>
                </dd>
                {device.dev_eui && (
                  <>
                    <dt>DevEUI</dt>
                    <dd>
                      <code>{device.dev_eui}</code>
                    </dd>
                  </>
                )}
                <dt>Transport</dt>
                <dd>{device.transport || 'lorawan'}</dd>
                <dt>Role</dt>
                <dd>{device.role || 'sensor'}</dd>
                <dt>Sensor profile</dt>
                <dd>{device.profile_name || device.profile_code || 'None assigned'}</dd>
                <dt>Expected interval</dt>
                <dd>{device.stale_after_seconds ? `${Math.round(device.stale_after_seconds / 60)} min` : 'Default'}</dd>
                <dt>Offline threshold</dt>
                <dd>{device.offline_after_seconds ? `${Math.round(device.offline_after_seconds / 60)} min` : 'Default'}</dd>
                <dt>Decoder status</dt>
                <dd>{device.configuration_status || 'synced'}</dd>
                {device.firmware_version && (
                  <>
                    <dt>Firmware</dt>
                    <dd>
                      <code>{device.firmware_version}</code>
                    </dd>
                  </>
                )}
              </dl>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
