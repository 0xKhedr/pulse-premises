'use client';

// A device's own page: resource tree | overview, configuration and downlinks.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import DeviceConfigurationClient from '@/components/devices/device-configuration-client';
import DeviceDownlinkPanel from '@/components/devices/device-downlink-panel';
import { assetHref, deviceFrom, type PulseEndDevice, type TtsEndDevice } from './data';
import ResourceTree, { pageHref } from './resource-tree';
import { resolveDeviceState, STATUS_LABELS } from './map-helpers';
import { Readings, age } from './readings';
import { usePremises } from './use-premises';
import type { PremisesDevice } from './types';

type Tab = 'overview' | 'configuration' | 'downlinks';
type UplinkMessage = { received_at: string; decoded_payload?: Record<string, unknown> | null };
type UplinkHistory = { uplink_messages?: UplinkMessage[] };

export default function DeviceClient({ deviceId, siteId }: { deviceId: string; siteId: string }) {
  const { premises } = usePremises(siteId, { live: true });
  const [device, setDevice] = useState<(PremisesDevice & { registered?: boolean }) | null>(null);
  const [history, setHistory] = useState<UplinkMessage[]>([]);
  const [tab, setTab] = useState<Tab>('overview');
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
    }
  }, [siteId, deviceId]);
  // Reload whenever the live site data refreshes.
  useEffect(() => {
    void load();
  }, [load, premises]);

  const state = device ? resolveDeviceState(device) : 'never_connected';
  const building = premises?.buildings.find(b => b.id === device?.building_id);
  const floor = premises?.floors.find(f => f.id === device?.floor_id);
  const zone = premises?.zones.find(z => z.id === device?.zone_id);
  const asset = premises?.assets.find(a => a.id === device?.asset_id);
  const place = device?.site_id ? [premises?.site.name ?? siteId, building?.name, floor?.name, zone?.name, asset?.name].filter(Boolean).join(' › ') : '';
  const historyKeys = [...new Set(history.flatMap(sample => Object.keys(sample.decoded_payload ?? {}).filter(key => typeof sample.decoded_payload?.[key] === 'number')))].slice(0, 6);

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
            <p className="muted" style={{ padding: 14, fontSize: '0.8125rem' }}>
              {siteId ? 'Loading…' : (
                <>
                  This device is not on a site yet. <Link href="/premises">Place it in Premises</Link>.
                </>
              )}
            </p>
          )}
        </div>
      </section>

      <section className="pane" aria-label="Device">
        <div className="pane-toolbar">
          <span className={`dot ${state}`} title={STATUS_LABELS[state]} />
          <h2>{device?.label || deviceId}</h2>
          <span className="tree-meta">{place || 'Not placed'}</span>
          {siteId && (
            <Link className="btn secondary" href={`/premises?site=${encodeURIComponent(siteId)}&select=device:${encodeURIComponent(deviceId)}`}>
              <Icon name="pin" /> Show in Premises
            </Link>
          )}
        </div>
        <div className="flat-tabs" role="tablist">
          {(['overview', 'configuration', 'downlinks'] as const).map(name => (
            <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)} style={{ textTransform: 'capitalize' }}>
              {name}
            </button>
          ))}
        </div>
        <div className="pane-body" role="tabpanel">
          {error && <div className="pane-note bad">{error}</div>}
          {tab === 'overview' && device && (
            <>
              {device.alarm_active ? <div className="pane-note bad">{device.alarm_message || 'Alarm active'}</div> : null}
              <div className="pane-section">
                <dl className="prop-list" style={{ gridTemplateColumns: '140px minmax(0, 1fr)' }}>
                  <dt>State</dt>
                  <dd>
                    <span className={`dot ${state}`} /> {STATUS_LABELS[state]} · last seen {age(device.last_seen_at)}
                  </dd>
                  <dt>Device ID</dt>
                  <dd>{device.device_id}</dd>
                  {device.dev_eui && (
                    <>
                      <dt>DevEUI</dt>
                      <dd>
                        <code>{device.dev_eui}</code>
                      </dd>
                    </>
                  )}
                  <dt>Transport</dt>
                  <dd>
                    {device.transport || 'lorawan'}
                    {device.role === 'ble_tracker' ? ' · indoor tracker (RSSI)' : ''}
                  </dd>
                  {device.role === 'ble_tracker' && (
                    <>
                      <dt>Tracking fix</dt>
                      <dd>
                        {device.tracking?.bridge_count
                          ? `${device.tracking.bridge_count} bridge(s) · ${device.tracking.confidence.replace('_', ' ')} (${device.tracking.bridges.map(b => `${b.bridge_device_id}: ${b.rssi} dBm`).join(', ')})`
                          : 'Waiting for placed BLE bridges'}
                      </dd>
                    </>
                  )}
                  <dt>Profile</dt>
                  <dd>{device.profile_name || 'None assigned'}</dd>
                  <dt>Location</dt>
                  <dd>
                    {device.asset_id ? <Link href={assetHref(siteId, device.asset_id)}>{place}</Link> : place || 'Not placed'}
                  </dd>
                </dl>
              </div>
              <div className="tree-heading">Latest readings</div>
              <Readings device={device} />
              <div className="tree-heading">Recent samples</div>
              {history.length ? (
                <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--line)', borderRadius: 0 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Received</th>
                        {historyKeys.map(key => (
                          <th key={key}>{key.replaceAll('_', ' ')}</th>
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
                <p className="muted" style={{ margin: 0, padding: '4px 14px 14px' }}>No samples received yet.</p>
              )}
            </>
          )}
          {tab === 'configuration' && (
            <div className="pane-padded">
              <DeviceConfigurationClient deviceId={deviceId} label={device?.label} />
            </div>
          )}
          {tab === 'downlinks' && (
            <div className="pane-padded">
              <DeviceDownlinkPanel selectedDeviceId={deviceId} embedded />
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
