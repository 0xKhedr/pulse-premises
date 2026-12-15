'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { formatRelativeAge } from '@/lib/format';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import { deviceHref, loadPremises, type PulseEndDevice } from '@/components/premises/data';
import {
  ConnectionPill,
  DetailPanel,
  DetailSection,
  EmptyRow,
  FilterChips,
  Flash,
  KeyValue,
  Modal,
  PageHeader,
  type FlashMessage,
} from '@/components/ui/resource';
import DeviceEnrollmentPanel from './device-enrollment-panel';
import DeviceDownlinkPanel from './device-downlink-panel';

type SensorProfile = {
  ids: { profile_id: string };
  profile_name: string;
  profile_code: string;
  enabled: boolean;
  status: string;
};

type DeviceStatus = {
  device_id: string;
  label?: string | null;
  registered?: boolean;
  transport?: string | null;
  role?: string | null;
  node_type?: string | null;
  capabilities?: string[] | null;
  site?: string | null;
  building?: string | null;
  floor?: string | null;
  zone?: string | null;
  asset?: string | null;
  connection_state?: string | null;
  last_seen_age_seconds?: number | null;
  stale_after_seconds?: number | null;
  offline_after_seconds?: number | null;
  profile_id?: string | null;
  profile_name?: string | null;
  profile_code?: string | null;
  profile_assigned?: boolean;
  profile?: { profile_name?: string | null } | null;
  configuration_status?: string | null;
  map_icon?: string | null;
};

type StateFilter = 'all' | 'online' | 'stale' | 'offline' | 'never_connected';

const CAPABILITY_OPTIONS = [
  { key: 'environment', label: 'Environment' },
  { key: 'energy', label: 'Energy' },
  { key: 'safety', label: 'Safety' },
  { key: 'occupancy', label: 'Occupancy' },
] as const;

const MAP_ICON_CHOICES: Array<{ key: string; label: string }> = [
  { key: 'auto', label: 'Automatic' },
  { key: 'sensor', label: 'Sensor' },
  { key: 'thermometer', label: 'Temperature' },
  { key: 'humidity', label: 'Humidity' },
  { key: 'energy', label: 'Energy' },
  { key: 'shield', label: 'Safety' },
  { key: 'occupancy', label: 'Occupancy' },
  { key: 'water', label: 'Water' },
  { key: 'meter', label: 'Meter' },
  { key: 'light', label: 'Lighting' },
  { key: 'door', label: 'Door' },
  { key: 'solar', label: 'Solar' },
];

function capabilitiesOf(device: DeviceStatus): string[] {
  if (Array.isArray(device.capabilities) && device.capabilities.length > 0) return device.capabilities;
  if (device.node_type === 'multi') return CAPABILITY_OPTIONS.map(c => c.key);
  if (device.node_type && CAPABILITY_OPTIONS.some(c => c.key === device.node_type)) return [device.node_type];
  return [];
}

function deviceName(device: DeviceStatus): string {
  return device.label || device.device_id;
}

function profileName(device: DeviceStatus): string | null {
  return device.profile?.profile_name || device.profile_name || device.profile_code || null;
}

function locationOf(device: DeviceStatus): string {
  const parts = [device.building, device.floor, device.zone, device.asset].filter(Boolean);
  if (!parts.length && device.site) parts.push(device.site);
  return parts.length ? parts.join(' · ') : 'Not placed';
}

// ───────────────────────── Detail panel ─────────────────────────

type DeviceDetailProps = {
  siteId: string;
  device: DeviceStatus;
  profiles: SensorProfile[];
  onClose: () => void;
  onUpdated: (deviceId: string, patch: Partial<DeviceStatus>) => void;
  onSendDownlink: () => void;
};

function DeviceDetail({ siteId, device, profiles, onClose, onUpdated, onSendDownlink }: DeviceDetailProps) {
  const activeProfiles = useMemo(
    () => profiles.filter(p => p.enabled && p.status.toLowerCase() === 'active'),
    [profiles],
  );
  const formatterPending = device.configuration_status === 'formatter_pending';

  const [profileId, setProfileId] = useState(
    device.profile_id && activeProfiles.some(p => p.ids.profile_id === device.profile_id) ? device.profile_id : '',
  );
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileFlash, setProfileFlash] = useState<FlashMessage>(
    formatterPending ? { tone: 'warn', text: "Profile saved, but its TTS decoder still needs to be synced." } : null,
  );
  const [needsSync, setNeedsSync] = useState(formatterPending);

  const [labelDraft, setLabelDraft] = useState(deviceName(device));
  const [iconDraft, setIconDraft] = useState(device.map_icon || 'auto');
  const [presBusy, setPresBusy] = useState(false);
  const [presFlash, setPresFlash] = useState<FlashMessage>(null);

  const [caps, setCaps] = useState<string[]>(() => capabilitiesOf(device));
  const [capBusy, setCapBusy] = useState(false);
  const [capFlash, setCapFlash] = useState<FlashMessage>(null);
  const [roleBusy, setRoleBusy] = useState(false);
  const [roleFlash, setRoleFlash] = useState<FlashMessage>(null);

  useEffect(() => setCaps(capabilitiesOf(device)), [device]);

  const pulsePath = pulse('applications', siteId, 'devices', device.device_id);
  const staleMins = Math.round(Number(device.stale_after_seconds || 0) / 60);
  const offlineMins = Math.round(Number(device.offline_after_seconds || 0) / 60);

  async function changeProfile(targetProfileId = profileId) {
    if (!targetProfileId || profileBusy) return;
    setProfileBusy(true);
    setProfileFlash({ tone: 'info', text: 'Saving profile and syncing decoder…' });
    try {
      const data = await requestJson<PulseEndDevice>(pulsePath, {
        method: 'PUT',
        json: { end_device: { profile_ids: { profile_id: targetProfileId } }, field_mask: { paths: ['profile_ids'] } },
      });
      const synced = data.configuration?.status !== 'formatter_pending';
      onUpdated(device.device_id, {
        profile_id: data.profile_ids?.profile_id ?? targetProfileId,
        profile_name: data.profile?.profile_name ?? null,
        profile_code: data.profile?.profile_code ?? null,
        profile_assigned: true,
        profile: data.profile ? { profile_name: data.profile.profile_name } : null,
        capabilities: data.capabilities ?? device.capabilities,
        node_type: data.profile?.node_type ?? device.node_type,
        configuration_status: data.configuration?.status ?? null,
      });
      setNeedsSync(!synced);
      setProfileFlash({
        tone: synced ? 'good' : 'warn',
        text: synced
          ? 'Profile saved and decoder synced. Waiting for the next reading.'
          : 'Profile saved, but the TTS decoder could not be synced. Retry the sync.',
      });
    } catch (err) {
      setProfileFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not change profile.' });
    } finally {
      setProfileBusy(false);
    }
  }

  async function syncDecoder() {
    if (!device.profile_id || profileBusy) return;
    await changeProfile(device.profile_id);
  }

  async function savePresentation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (presBusy) return;
    const name = labelDraft.trim().replace(/\s+/g, ' ');
    const nameChanged = name !== deviceName(device);
    const iconChanged = iconDraft !== (device.map_icon || 'auto');
    if (nameChanged && !/^[A-Za-z0-9 _.\-/#]{1,48}$/.test(name)) {
      setPresFlash({ tone: 'bad', text: 'Use 1–48 characters: letters, numbers, spaces, _ . - / #.' });
      return;
    }
    if (!nameChanged && !iconChanged) {
      setPresFlash({ tone: 'info', text: 'No changes to save.' });
      return;
    }
    setPresBusy(true);
    try {
      const patch: Partial<DeviceStatus> = {};
      if (nameChanged && device.registered !== false) {
        await requestJson(tts('applications', siteId, 'devices', device.device_id), {
          method: 'PUT',
          json: { end_device: { ids: { device_id: device.device_id }, name }, field_mask: { paths: ['name'] } },
        });
        patch.label = name;
      }
      if (iconChanged) {
        const iconValue = iconDraft === 'auto' ? null : iconDraft;
        await requestJson(pulsePath, {
          method: 'PUT',
          json: { end_device: { map_icon: iconValue }, field_mask: { paths: ['map_icon'] } },
        });
        patch.map_icon = iconValue;
      }
      onUpdated(device.device_id, patch);
      if (patch.label) setLabelDraft(patch.label);
      setPresFlash({ tone: 'good', text: 'Name and map icon saved.' });
    } catch (err) {
      setPresFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not save.' });
    } finally {
      setPresBusy(false);
    }
  }

  async function saveCapabilities() {
    if (capBusy) return;
    if (!caps.length) {
      setCapFlash({ tone: 'bad', text: 'Select at least one capability.' });
      return;
    }
    setCapBusy(true);
    setCapFlash({ tone: 'info', text: 'Saving capabilities…' });
    try {
      const data = await requestJson<PulseEndDevice>(pulsePath, {
        method: 'PUT',
        json: { end_device: { capabilities: caps }, field_mask: { paths: ['capabilities'] } },
      });
      onUpdated(device.device_id, { capabilities: data.capabilities ?? caps });
      setCapFlash({ tone: 'good', text: 'Capabilities saved.' });
    } catch (err) {
      setCapFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Failed to save capabilities.' });
    } finally {
      setCapBusy(false);
    }
  }

  async function toggleTracker(enabled: boolean) {
    if (roleBusy) return;
    setRoleBusy(true);
    setRoleFlash(null);
    const nextRole = enabled ? 'ble_tracker' : 'sensor';
    try {
      await requestJson(pulsePath, {
        method: 'PUT',
        json: { end_device: { role: nextRole }, field_mask: { paths: ['role'] } },
      });
      onUpdated(device.device_id, { role: nextRole });
      setRoleFlash({
        tone: 'good',
        text: enabled
          ? 'Indoor tracker mode enabled. Position updates automatically from BLE bridge RSSI.'
          : 'Switched back to fixed BLE sensor.',
      });
    } catch (err) {
      setRoleFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Could not update tracker mode.' });
    } finally {
      setRoleBusy(false);
    }
  }

  return (
    <DetailPanel
      title={deviceName(device)}
      subtitle={device.device_id}
      badge={<ConnectionPill state={device.connection_state} />}
      onClose={onClose}
    >
      <DetailSection title="Overview">
        <KeyValue
          items={[
            ['Last seen', formatRelativeAge(device.last_seen_age_seconds)],
            ['Node type', device.node_type || '—'],
            ['Location', locationOf(device)],
            ['Profile', profileName(device) || 'None'],
            ['Stale after', staleMins ? `${staleMins} min` : '—'],
            ['Offline after', offlineMins ? `${offlineMins} min` : '—'],
          ]}
        />
        <div className="button-row" style={{ marginTop: 14 }}>
          <Link className="btn secondary small" href={deviceHref(siteId, device.device_id)}>
            Open device page
          </Link>
          <button type="button" className="small" onClick={onSendDownlink}>
            Send downlink
          </button>
        </div>
      </DetailSection>

      <DetailSection title="Sensor profile">
        <label className="form-field">
          Profile matching the device firmware
          <select disabled={profileBusy} value={profileId} onChange={e => setProfileId(e.target.value)}>
            {!profileId && (
              <option value="" disabled>
                {device.profile_code || 'Choose a profile'}
              </option>
            )}
            {activeProfiles.map(p => (
              <option key={p.ids.profile_id} value={p.ids.profile_id}>
                {p.profile_name} ({p.profile_code})
              </option>
            ))}
          </select>
        </label>
        <div className="button-row">
          <button
            type="button"
            className="primary small"
            disabled={profileBusy || !profileId || profileId === device.profile_id}
            onClick={() => void changeProfile()}
          >
            Apply profile
          </button>
          <button type="button" className="small" disabled={profileBusy || !device.profile_id} onClick={() => void syncDecoder()}>
            {needsSync ? 'Retry decoder sync' : 'Sync decoder'}
          </button>
        </div>
        <Flash message={profileFlash} onDismiss={() => setProfileFlash(null)} />
      </DetailSection>

      <DetailSection title="Name & map icon">
        <form onSubmit={e => void savePresentation(e)}>
          <label className="form-field">
            Display name
            <input
              maxLength={48}
              required
              autoComplete="off"
              disabled={presBusy}
              value={labelDraft}
              onChange={e => setLabelDraft(e.target.value)}
            />
            <span className="field-hint">Kept when the firmware announces its own nickname.</span>
          </label>
          <label className="form-field">
            Map icon
            <select disabled={presBusy} value={iconDraft} onChange={e => setIconDraft(e.target.value)}>
              {MAP_ICON_CHOICES.map(choice => (
                <option key={choice.key} value={choice.key}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="secondary small" disabled={presBusy}>
            Save name &amp; icon
          </button>
        </form>
        <Flash message={presFlash} onDismiss={() => setPresFlash(null)} />
      </DetailSection>

      {device.transport === 'ble' && (
        <DetailSection title="Indoor tracking (RSSI)">
          <label className="form-check">
            <input
              type="checkbox"
              checked={device.role === 'ble_tracker'}
              disabled={roleBusy}
              onChange={e => void toggleTracker(e.target.checked)}
            />
            Track indoor position using BLE bridge RSSI
          </label>
          <p className="hint" style={{ marginTop: 6 }}>
            Any placed BLE bridge in this site can report this tracker. More hearing bridges improve position accuracy.
          </p>
          <Flash message={roleFlash} onDismiss={() => setRoleFlash(null)} />
        </DetailSection>
      )}

      <DetailSection title="Capabilities">
        {device.profile_assigned && (
          <p className="hint" style={{ marginTop: -4 }}>
            Set by the assigned sensor profile.
          </p>
        )}
        <div className="check-grid">
          {CAPABILITY_OPTIONS.map(cap => (
            <label key={cap.key}>
              <input
                type="checkbox"
                checked={caps.includes(cap.key)}
                disabled={Boolean(device.profile_assigned) || capBusy}
                onChange={e =>
                  setCaps(prev => (e.target.checked ? [...new Set([...prev, cap.key])] : prev.filter(k => k !== cap.key)))
                }
              />
              {cap.label}
            </label>
          ))}
        </div>
        {!device.profile_assigned && (
          <button type="button" className="small" disabled={capBusy} onClick={() => void saveCapabilities()}>
            Save &amp; sync formatter
          </button>
        )}
        <Flash message={capFlash} onDismiss={() => setCapFlash(null)} />
      </DetailSection>
    </DetailPanel>
  );
}

// ───────────────────────── Page ─────────────────────────

export default function DeviceCapabilitiesClient() {
  const { siteId } = useSite();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const tab = params.get('tab') === 'enrollment' ? 'enrollment' : 'inventory';
  const selectedId = params.get('device_id') || '';

  const [devices, setDevices] = useState<DeviceStatus[]>([]);
  const [profiles, setProfiles] = useState<SensorProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('all');
  const [downlinkFor, setDownlinkFor] = useState<string | null>(null);

  const setQuery = useCallback(
    (next: { tab?: string; device_id?: string }) => {
      const query = new URLSearchParams();
      if (next.tab && next.tab !== 'inventory') query.set('tab', next.tab);
      if (next.device_id) query.set('device_id', next.device_id);
      const qs = query.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname],
  );

  const load = useCallback(async () => {
    if (!siteId) {
      setDevices([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [premises, pulseList, profileData] = await Promise.all([
        loadPremises(siteId, 'dashboard'),
        requestJson<{ end_devices?: PulseEndDevice[] }>(`${pulse('applications', siteId, 'devices')}?surface=dashboard`),
        requestJson<{ profiles?: SensorProfile[] }>(`${pulse('profiles')}?active=true`),
      ]);
      const pulseById = new Map((pulseList.end_devices ?? []).map(p => [p.ids.device_id, p]));
      const buildings = new Map(premises.buildings.map(b => [b.id, b.name]));
      const floors = new Map(premises.floors.map(f => [f.id, f.name]));
      const zones = new Map(premises.zones.map(z => [z.id, z.name]));
      const assets = new Map(premises.assets.map(a => [a.id, a.name]));
      const allDevices = [...premises.devices, ...premises.unplaced_devices];
      setDevices(
        allDevices.map(d => {
          const part = pulseById.get(d.device_id);
          return {
            device_id: d.device_id,
            label: d.label,
            registered: (d as { registered?: boolean }).registered,
            transport: d.transport,
            role: d.role,
            node_type: d.node_type,
            capabilities: d.capabilities,
            site: d.site_id ? premises.site.name : null,
            building: d.building_id ? buildings.get(d.building_id) ?? null : null,
            floor: d.floor_id ? floors.get(d.floor_id) ?? null : null,
            zone: d.zone_id ? zones.get(d.zone_id) ?? null : null,
            asset: d.asset_id ? assets.get(d.asset_id) ?? null : null,
            connection_state: d.connection_state,
            last_seen_age_seconds: part?.last_seen_age_seconds ?? null,
            stale_after_seconds: d.stale_after_seconds,
            offline_after_seconds: d.offline_after_seconds,
            profile_id: part?.profile_ids?.profile_id ?? null,
            profile_name: d.profile_name,
            profile_code: d.profile_code,
            profile_assigned: Boolean(part?.profile_ids?.profile_id),
            profile: d.profile,
            configuration_status: d.configuration_status,
            map_icon: d.map_icon,
          };
        }),
      );
      setProfiles(Array.isArray(profileData.profiles) ? profileData.profiles : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load devices.');
    } finally {
      setLoading(false);
    }
  }, [siteId]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateDevice = useCallback((deviceId: string, patch: Partial<DeviceStatus>) => {
    setDevices(prev => prev.map(item => (item.device_id === deviceId ? { ...item, ...patch } : item)));
  }, []);

  const counts = useMemo(() => {
    const result: Record<StateFilter, number> = { all: devices.length, online: 0, stale: 0, offline: 0, never_connected: 0 };
    for (const device of devices) {
      const key = (device.connection_state || 'never_connected') as StateFilter;
      if (key in result) result[key] += 1;
    }
    return result;
  }, [devices]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return devices.filter(device => {
      if (stateFilter !== 'all' && (device.connection_state || 'never_connected') !== stateFilter) return false;
      if (!q) return true;
      return [device.device_id, device.label, device.node_type, device.building, device.floor, device.zone, device.asset, device.profile_name, device.profile_code].some(
        value => String(value || '').toLowerCase().includes(q),
      );
    });
  }, [devices, search, stateFilter]);

  const selected = devices.find(device => device.device_id === selectedId);

  return (
    <>
      <PageHeader
        title="Devices"
        count={loading ? null : devices.length}
        description="Every LoRaWAN and BLE node: connection health, sensor profile, display name and capabilities."
        actions={
          <button type="button" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" />
            Refresh
          </button>
        }
      />

      <div className="tab-bar" role="tablist" aria-label="Device sections">
        <button type="button" className="tab-btn" role="tab" aria-selected={tab === 'inventory'} onClick={() => setQuery({ device_id: selectedId })}>
          Inventory
        </button>
        <button type="button" className="tab-btn" role="tab" aria-selected={tab === 'enrollment'} onClick={() => setQuery({ tab: 'enrollment' })}>
          Enrollment
        </button>
      </div>

      {tab === 'enrollment' ? (
        <div role="tabpanel" aria-label="Enrollment">
          <DeviceEnrollmentPanel />
        </div>
      ) : (
        <div role="tabpanel" aria-label="Inventory" className={`split-view${selected ? ' has-detail' : ''}`}>
          <section className="table-card">
            <div className="table-toolbar">
              <input
                type="search"
                placeholder="Search devices"
                aria-label="Search devices"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              <FilterChips<StateFilter>
                label="Filter by connection status"
                value={stateFilter}
                onChange={setStateFilter}
                options={[
                  { key: 'all', label: 'All', count: counts.all },
                  { key: 'online', label: 'Online', count: counts.online },
                  { key: 'stale', label: 'Stale', count: counts.stale },
                  { key: 'offline', label: 'Offline', count: counts.offline },
                  { key: 'never_connected', label: 'Never connected', count: counts.never_connected },
                ]}
              />
              <span className="toolbar-end">
                {visible.length === devices.length ? `${devices.length} devices` : `${visible.length} of ${devices.length} devices`}
              </span>
            </div>
            {error && (
              <div style={{ padding: '0 16px' }}>
                <Flash message={{ tone: 'bad', text: `Could not load devices: ${error}` }} />
              </div>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Device</th>
                    <th>Status</th>
                    <th>Sensor profile</th>
                    <th>Location</th>
                    {!selected && <th>Capabilities</th>}
                    <th className="num">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && !devices.length ? (
                    <EmptyRow colSpan={6}>Loading devices…</EmptyRow>
                  ) : !visible.length ? (
                    <EmptyRow colSpan={6}>
                      {devices.length
                        ? 'No devices match the search or filter.'
                        : 'No devices yet. Approve joining nodes in the Enrollment tab.'}
                    </EmptyRow>
                  ) : (
                    visible.map(device => {
                      const isSelected = device.device_id === selectedId;
                      const open = () => setQuery({ device_id: isSelected ? '' : device.device_id });
                      return (
                        <tr
                          key={device.device_id}
                          className="clickable"
                          tabIndex={0}
                          aria-selected={isSelected}
                          onClick={open}
                          onKeyDown={e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              open();
                            }
                          }}
                        >
                          <td>
                            <span className="cell-title">{deviceName(device)}</span>
                            {device.label && <span className="cell-sub">{device.device_id}</span>}
                          </td>
                          <td>
                            <ConnectionPill state={device.connection_state} />
                          </td>
                          <td>
                            {profileName(device) || <span className="muted">None</span>}
                            {device.configuration_status === 'formatter_pending' && (
                              <span className="cell-sub" style={{ color: 'var(--amber-text)' }}>
                                decoder sync pending
                              </span>
                            )}
                          </td>
                          <td>{locationOf(device)}</td>
                          {!selected && (
                            <td>
                              <span className="cap-list">
                                {capabilitiesOf(device).map(cap => (
                                  <span key={cap} className="tag">
                                    {cap}
                                  </span>
                                ))}
                              </span>
                            </td>
                          )}
                          <td className="num">{formatRelativeAge(device.last_seen_age_seconds)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {selected && siteId && (
            <DeviceDetail
              key={selected.device_id}
              siteId={siteId}
              device={selected}
              profiles={profiles}
              onClose={() => setQuery({})}
              onUpdated={updateDevice}
              onSendDownlink={() => setDownlinkFor(selected.device_id)}
            />
          )}
        </div>
      )}

      {downlinkFor && (
        <Modal
          wide
          title="Send downlink"
          description="Class A: the message waits in TTN until a receive window after the device's next uplink. Queued does not mean received."
          onClose={() => setDownlinkFor(null)}
        >
          <DeviceDownlinkPanel embedded selectedDeviceId={downlinkFor} />
        </Modal>
      )}
    </>
  );
}
