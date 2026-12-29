'use client';

// End devices inventory & enrollment — applies docs/design/Pulse Inventory.dc.html:
// - Status language 1b (Condition first + 4-icon signal strip)
// - Resource inventory DataTable with toolbar, dismissible filter tags, blue BatchActionBar & Pagination
// - Tabbed Inspector panel (Overview | Controls | Events | Technical)
// - Combined 1d/1e/1f command tracking (single & bulk commands)
// - Page states (Loading skeleton, Empty, Error)

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { formatRelativeAge } from '@/lib/format';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import { deviceHref, loadPremises, type PulseEndDevice } from '@/components/premises/data';
import {
  DetailPanel,
  DetailSection,
  FilterChips,
  Flash,
  KeyValue,
  Modal,
  PageHeader,
  type FlashMessage,
} from '@/components/ui/resource';
import {
  ActiveFilterTags,
  BatchActionBar,
  ConditionCell,
  EmptyState,
  ErrorState,
  FreshnessStamp,
  InventoryPagination,
  LoadingState,
  ResourceIdentity,
  SignalStrip,
  evaluateResourceStatus,
  resolveTechnology,
  type ActiveFilter,
  type TechnologyKind,
} from '@/components/ui/pulse-inventory';
import {
  CommandInlineCard,
  CommandLogTable,
  useCommandTracking,
} from '@/components/ui/command-tracking';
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
  last_seen_at?: string | null;
  last_seen_age_seconds?: number | null;
  stale_after_seconds?: number | null;
  offline_after_seconds?: number | null;
  alarm_active?: boolean | number | string | null;
  alarm_message?: string | null;
  profile_id?: string | null;
  profile_name?: string | null;
  profile_code?: string | null;
  profile_assigned?: boolean;
  profile?: { profile_name?: string | null } | null;
  configuration_status?: string | null;
  map_icon?: string | null;
  dev_eui?: string | null;
  bridge_device_id?: string | null;
};

type StateFilter = 'all' | 'attention' | 'online' | 'stale' | 'offline' | 'never_connected';
type TechFilter = 'all' | TechnologyKind;
type InspectorTab = 'overview' | 'controls' | 'events' | 'technical';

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

const STATE_LABELS: Record<StateFilter, string> = {
  all: 'All',
  attention: 'Needs attention',
  online: 'Online',
  stale: 'Stale',
  offline: 'Offline',
  never_connected: 'Never seen',
};

const TECH_FILTER_LABELS: Record<TechFilter, string> = {
  all: 'All technologies',
  lorawan: 'LoRaWAN',
  ble: 'BLE',
  ble_bridge: 'Intermediate gateway',
  gateway: 'Physical gateway',
};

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
  return parts.length ? parts.join(' › ') : 'Not placed';
}

function needsAttention(device: DeviceStatus): boolean {
  const st = (device.connection_state || 'never_connected').toLowerCase();
  return Boolean(device.alarm_active) || st === 'offline' || st === 'stale' || device.configuration_status === 'formatter_pending';
}

// ───────────────────────── Tabbed Inspector Panel ─────────────────────────

type DeviceDetailProps = {
  siteId: string;
  device: DeviceStatus;
  profiles: SensorProfile[];
  onClose: () => void;
  onUpdated: (deviceId: string, patch: Partial<DeviceStatus>) => void;
  onSendDownlink: () => void;
};

function DeviceDetail({ siteId, device, profiles, onClose, onUpdated, onSendDownlink }: DeviceDetailProps) {
  const { latestForDevice, commandsForSite, cancelCommand } = useCommandTracking();
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('overview');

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
    formatterPending ? { tone: 'warn', text: 'Profile saved, but its TTS decoder still needs to be synced.' } : null,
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

  const activeCommand = latestForDevice(device.device_id);
  const deviceCommands = useMemo(
    () => commandsForSite(siteId).filter(cmd => cmd.deviceId === device.device_id).slice(0, 6),
    [commandsForSite, siteId, device.device_id],
  );

  const evaluated = useMemo(
    () =>
      evaluateResourceStatus({
        connectionState: device.connection_state,
        lastSeenAt: device.last_seen_at,
        lastSeenAgeSeconds: device.last_seen_age_seconds,
        staleAfterSeconds: device.stale_after_seconds,
        offlineAfterSeconds: device.offline_after_seconds,
        alarmActive: device.alarm_active,
        alarmMessage: device.alarm_message,
        formatterPending,
        pendingCommandLabel:
          activeCommand && ['requested', 'queued', 'transmitted'].includes(activeCommand.status)
            ? `${activeCommand.commandLabel} requested · awaiting report`
            : null,
      }),
    [device, formatterPending, activeCommand],
  );

  const tech = resolveTechnology(device.transport, device.role);
  const eyebrow =
    tech === 'ble'
      ? `End device · BLE${device.bridge_device_id ? ` via ${device.bridge_device_id}` : ''}`
      : tech === 'ble_bridge'
        ? 'Intermediate gateway · LoRaWAN'
        : 'End device · LoRaWAN';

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
      const pulseBody: Record<string, unknown> = {};
      const pulsePaths: string[] = [];
      if (nameChanged) {
        if (device.registered !== false) {
          await requestJson(tts('applications', siteId, 'devices', device.device_id), {
            method: 'PUT',
            json: { end_device: { ids: { device_id: device.device_id }, name }, field_mask: { paths: ['name'] } },
          });
        } else {
          pulseBody.name = name;
          pulsePaths.push('name');
        }
        patch.label = name;
      }
      if (iconChanged) {
        const iconValue = iconDraft === 'auto' ? null : iconDraft;
        pulseBody.map_icon = iconValue;
        pulsePaths.push('map_icon');
        patch.map_icon = iconValue;
      }
      if (pulsePaths.length) {
        await requestJson(pulsePath, {
          method: 'PUT',
          json: { end_device: pulseBody, field_mask: { paths: pulsePaths } },
        });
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
      eyebrow={eyebrow}
      title={deviceName(device)}
      subtitle={locationOf(device)}
      tabs={[
        { key: 'overview', label: 'Overview' },
        { key: 'controls', label: 'Controls' },
        { key: 'events', label: 'Events' },
        { key: 'technical', label: 'Technical' },
      ]}
      activeTab={inspectorTab}
      onTabChange={key => setInspectorTab(key as InspectorTab)}
      onClose={onClose}
    >
      {inspectorTab === 'overview' && (
        <div className="inspector-stack">
          <ConditionCell status={evaluated} size={20} />
          <div className="device-signal-row">
            <SignalStrip signals={evaluated.signals} />
            <FreshnessStamp
              freshness={evaluated.freshness}
              lastSeenAt={device.last_seen_at}
              ageSeconds={device.last_seen_age_seconds}
              expectedIntervalSeconds={device.stale_after_seconds}
            />
          </div>

          {activeCommand && (
            <CommandInlineCard command={activeCommand} onCancel={() => cancelCommand(activeCommand.id)} />
          )}

          <div className="reading-tile-grid">
            <div className="reading-tile">
              <span className="reading-tile-label">Sensor profile</span>
              <span className="reading-tile-value" style={{ fontSize: 14, lineHeight: '20px' }}>
                {profileName(device) || 'None assigned'}
              </span>
            </div>
            <div className="reading-tile">
              <span className="reading-tile-label">Last contact</span>
              <span className="reading-tile-value" style={{ fontSize: 14, lineHeight: '20px' }}>
                {formatRelativeAge(device.last_seen_age_seconds)}
              </span>
            </div>
          </div>

          <div className="pi-relationships">
            <span className="pi-relationships-title">Relationships</span>
            {device.site && <Link href={`/premises?site=${encodeURIComponent(siteId)}`}>Site · {device.site}</Link>}
            <Link href={`/premises?site=${encodeURIComponent(siteId)}&select=device:${encodeURIComponent(device.device_id)}`}>
              Map · Show in Premises
            </Link>
            <Link href={deviceHref(siteId, device.device_id)}>Open full device page</Link>
          </div>

          <div className="inspector-actions">
            <Link className="btn primary small" href={deviceHref(siteId, device.device_id)}>
              Open device
              <Icon name="arrow" size={16} />
            </Link>
            <button type="button" className="secondary small" onClick={onSendDownlink}>
              <Icon name="send" size={16} />
              Send command
            </button>
          </div>
        </div>
      )}

      {inspectorTab === 'controls' && (
        <div>
          <DetailSection title="Remote command">
            <p className="hint" style={{ marginTop: 0 }}>
              Queue a LoRaWAN or BLE command and track confirmation by reported state.
            </p>
            <button type="button" className="primary small" onClick={onSendDownlink}>
              <Icon name="send" size={16} />
              Send downlink command
            </button>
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
                <span className="field-hint">Shown everywhere instead of the raw device ID or BLE address.</span>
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
                Any placed intermediate gateway in this site can report this tracker.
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
        </div>
      )}

      {inspectorTab === 'events' && (
        <div className="inspector-stack">
          <CommandLogTable
            commands={deviceCommands}
            scopeLabel={deviceName(device)}
            emptyText="No commands sent to this device in the current session."
          />
          <div className="pi-relationships">
            <span className="pi-relationships-title">History &amp; alerts</span>
            <Link href={`/admin/alarms?site=${encodeURIComponent(siteId)}`}>Review site alert history</Link>
            <Link href={deviceHref(siteId, device.device_id)}>View recent decoded uplinks</Link>
          </div>
        </div>
      )}

      {inspectorTab === 'technical' && (
        <div className="inspector-stack">
          <ResourceIdentity
            name={deviceName(device)}
            technology={tech}
            location={locationOf(device)}
            identifier={device.dev_eui ? `eui-${device.dev_eui}` : device.device_id}
            via={device.bridge_device_id}
          />
          <KeyValue
            items={[
              ['Device ID', <code>{device.device_id}</code>],
              ['Transport', device.transport || 'lorawan'],
              ['Role', device.role || 'sensor'],
              ['Node type', device.node_type || '—'],
              ['Profile code', device.profile_code ? <code>{device.profile_code}</code> : '—'],
              ['Decoder sync', device.configuration_status || 'synced'],
              ['Stale after', staleMins ? `${staleMins} min` : '—'],
              ['Offline after', offlineMins ? `${offlineMins} min` : '—'],
            ]}
          />
        </div>
      )}
    </DetailPanel>
  );
}

// ───────────────────────── Main Inventory Page ─────────────────────────

export default function DeviceCapabilitiesClient() {
  const { siteId, sites } = useSite();
  const { commandsForSite, latestForDevice } = useCommandTracking();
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
  const [techFilter, setTechFilter] = useState<TechFilter>('all');
  const [buildingFilter, setBuildingFilter] = useState<string>('');
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [downlinkFor, setDownlinkFor] = useState<string | null>(null);
  const [bulkCommandOpen, setBulkCommandOpen] = useState(false);

  const siteName = sites.find(s => s.id === siteId)?.name || siteId || 'Current site';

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
            last_seen_at: d.last_seen_at ?? d.last_seen ?? null,
            last_seen_age_seconds: part?.last_seen_age_seconds ?? null,
            stale_after_seconds: d.stale_after_seconds,
            offline_after_seconds: d.offline_after_seconds,
            alarm_active: d.alarm_active,
            alarm_message: d.alarm_message,
            profile_id: part?.profile_ids?.profile_id ?? null,
            profile_name: d.profile_name,
            profile_code: d.profile_code,
            profile_assigned: Boolean(part?.profile_ids?.profile_id),
            profile: d.profile,
            configuration_status: d.configuration_status,
            map_icon: d.map_icon,
            dev_eui: d.dev_eui ?? part?.ids?.dev_eui ?? null,
            bridge_device_id: part?.ble?.bridge_device_ids?.device_id ?? null,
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

  const buildingsList = useMemo(
    () => Array.from(new Set(devices.map(d => d.building).filter((b): b is string => Boolean(b)))).sort(),
    [devices],
  );

  const counts = useMemo(() => {
    const result: Record<StateFilter, number> = {
      all: devices.length,
      attention: 0,
      online: 0,
      stale: 0,
      offline: 0,
      never_connected: 0,
    };
    for (const device of devices) {
      if (needsAttention(device)) result.attention += 1;
      const key = (device.connection_state || 'never_connected') as StateFilter;
      if (key in result) result[key] += 1;
    }
    return result;
  }, [devices]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return devices.filter(device => {
      if (stateFilter === 'attention' && !needsAttention(device)) return false;
      if (stateFilter !== 'all' && stateFilter !== 'attention' && (device.connection_state || 'never_connected') !== stateFilter) {
        return false;
      }
      if (techFilter !== 'all' && resolveTechnology(device.transport, device.role) !== techFilter) return false;
      if (buildingFilter && device.building !== buildingFilter) return false;
      if (!q) return true;
      return [
        device.device_id,
        device.dev_eui,
        device.label,
        device.node_type,
        device.building,
        device.floor,
        device.zone,
        device.asset,
        device.profile_name,
        device.profile_code,
      ].some(value => String(value || '').toLowerCase().includes(q));
    });
  }, [devices, search, stateFilter, techFilter, buildingFilter]);

  useEffect(() => {
    setPage(1);
  }, [search, stateFilter, techFilter, buildingFilter]);

  const paged = useMemo(() => {
    const start = (page - 1) * pageSize;
    return visible.slice(start, start + pageSize);
  }, [visible, page, pageSize]);

  const activeFilters = useMemo<ActiveFilter[]>(() => {
    const list: ActiveFilter[] = [];
    if (buildingFilter) {
      list.push({ key: 'building', label: `Building: ${buildingFilter}`, onRemove: () => setBuildingFilter('') });
    }
    if (stateFilter !== 'all') {
      list.push({ key: 'state', label: STATE_LABELS[stateFilter], onRemove: () => setStateFilter('all') });
    }
    if (techFilter !== 'all') {
      list.push({ key: 'tech', label: TECH_FILTER_LABELS[techFilter], onRemove: () => setTechFilter('all') });
    }
    return list;
  }, [buildingFilter, stateFilter, techFilter]);

  const selected = devices.find(device => device.device_id === selectedId);
  const checkedDevices = useMemo(
    () => devices.filter(d => checkedIds.has(d.device_id)),
    [devices, checkedIds],
  );
  const allVisibleChecked = paged.length > 0 && paged.every(d => checkedIds.has(d.device_id));
  const someVisibleChecked = paged.some(d => checkedIds.has(d.device_id));

  function toggleRow(deviceId: string) {
    setCheckedIds(prev => {
      const next = new Set(prev);
      if (next.has(deviceId)) next.delete(deviceId);
      else next.add(deviceId);
      return next;
    });
  }

  function toggleAllVisible() {
    setCheckedIds(prev => {
      const next = new Set(prev);
      if (allVisibleChecked) {
        for (const d of paged) next.delete(d.device_id);
      } else {
        for (const d of paged) next.add(d.device_id);
      }
      return next;
    });
  }

  const siteCommands = commandsForSite(siteId);

  return (
    <>
      <PageHeader
        title="End devices"
        count={loading ? null : devices.length}
        description="Condition-first inventory of LoRaWAN and BLE devices across your site, with four-dimension signal status, batch actions and remote command tracking."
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
        <div role="tabpanel" aria-label="Inventory" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div className={`split-view${selected ? ' has-detail' : ''}`}>
            <section className="pi-inventory">
              <div className="pi-inventory-header">
                <div>
                  <h2>End devices</h2>
                  <p>
                    {siteName} · {devices.length} {devices.length === 1 ? 'device' : 'devices'}
                  </p>
                </div>
              </div>

              {checkedIds.size > 0 ? (
                <BatchActionBar
                  count={checkedIds.size}
                  actions={[
                    {
                      label: 'Relocate',
                      icon: 'pin',
                      onClick: () => {
                        const first = checkedDevices[0];
                        if (first && siteId) {
                          router.push(`/premises?site=${encodeURIComponent(siteId)}&select=device:${encodeURIComponent(first.device_id)}`);
                        }
                      },
                    },
                    {
                      label: 'Send command',
                      icon: 'send',
                      onClick: () => setBulkCommandOpen(true),
                    },
                  ]}
                  onCancel={() => setCheckedIds(new Set())}
                  note="Bulk commands only include devices that support the capability. Unsupported devices are listed before sending."
                />
              ) : (
                <div className="pi-toolbar-bar">
                  <div className="pi-toolbar-search">
                    <Icon name="search" size={16} className="pi-tone-muted" />
                    <input
                      type="search"
                      placeholder="Search by name, location or ID"
                      aria-label="Search devices"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                    />
                    {search && (
                      <button type="button" className="icon-button" aria-label="Clear search" onClick={() => setSearch('')}>
                        <Icon name="close" size={16} />
                      </button>
                    )}
                  </div>
                  <div className="pi-toolbar-actions">
                    <button
                      type="button"
                      className="pi-toolbar-icon-btn"
                      aria-label="Filter devices"
                      aria-expanded={filtersExpanded}
                      title="Filter by state, building or technology"
                      onClick={() => setFiltersExpanded(prev => !prev)}
                    >
                      <Icon name="filter" size={16} />
                    </button>
                    <button
                      type="button"
                      className="pi-toolbar-icon-btn"
                      aria-label="Refresh inventory"
                      title="Refresh"
                      disabled={loading}
                      onClick={() => void load()}
                    >
                      <Icon name="refresh" size={16} />
                    </button>
                    <button
                      type="button"
                      className="primary"
                      style={{ gap: 32, padding: '0 16px' }}
                      onClick={() => setQuery({ tab: 'enrollment' })}
                    >
                      Add device
                      <Icon name="plus" size={16} />
                    </button>
                  </div>
                </div>
              )}

              {filtersExpanded && (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 12,
                    padding: '10px 16px',
                    background: 'var(--layer)',
                    borderTop: '1px solid var(--border)',
                  }}
                >
                  <FilterChips<StateFilter>
                    label="Filter by condition"
                    value={stateFilter}
                    onChange={setStateFilter}
                    options={[
                      { key: 'all', label: 'All', count: counts.all },
                      { key: 'attention', label: 'Needs attention', count: counts.attention },
                      { key: 'online', label: 'Online', count: counts.online },
                      { key: 'stale', label: 'Stale', count: counts.stale },
                      { key: 'offline', label: 'Offline', count: counts.offline },
                      { key: 'never_connected', label: 'Never seen', count: counts.never_connected },
                    ]}
                  />
                  <select
                    aria-label="Filter by technology"
                    value={techFilter}
                    onChange={e => setTechFilter(e.target.value as TechFilter)}
                    style={{ height: 32, minHeight: 32 }}
                  >
                    <option value="all">All technologies</option>
                    <option value="lorawan">LoRaWAN</option>
                    <option value="ble">BLE</option>
                    <option value="ble_bridge">Intermediate gateway</option>
                  </select>
                  {buildingsList.length > 0 && (
                    <select
                      aria-label="Filter by building"
                      value={buildingFilter}
                      onChange={e => setBuildingFilter(e.target.value)}
                      style={{ height: 32, minHeight: 32 }}
                    >
                      <option value="">All buildings</option>
                      {buildingsList.map(b => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              <ActiveFilterTags
                filters={activeFilters}
                onClearAll={() => {
                  setStateFilter('all');
                  setTechFilter('all');
                  setBuildingFilter('');
                }}
              />

              {loading && !devices.length ? (
                <div style={{ padding: 16 }}>
                  <LoadingState label="Loading end devices" lines={5} />
                </div>
              ) : error && !devices.length ? (
                <div style={{ padding: 16 }}>
                  <ErrorState
                    title="Couldn't load end devices"
                    description={`${error} Nothing was changed.`}
                    onRetry={() => void load()}
                  />
                </div>
              ) : !visible.length ? (
                <div style={{ padding: 16 }}>
                  <EmptyState
                    icon="device"
                    title={devices.length ? 'No devices match these filters' : 'No end devices yet'}
                    description={
                      devices.length
                        ? 'Try removing a filter tag or searching by another name, location or DevEUI.'
                        : `Approve joining LoRaWAN nodes or enable a BLE bridge to add devices to ${siteName}.`
                    }
                    action={
                      devices.length ? (
                        <button
                          type="button"
                          className="secondary small"
                          onClick={() => {
                            setSearch('');
                            setStateFilter('all');
                            setTechFilter('all');
                            setBuildingFilter('');
                          }}
                        >
                          Clear all filters
                        </button>
                      ) : (
                        <button type="button" className="primary small" onClick={() => setQuery({ tab: 'enrollment' })}>
                          Open enrollment
                        </button>
                      )
                    }
                  />
                </div>
              ) : (
                <>
                  <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
                    <table>
                      <thead>
                        <tr>
                          <th className="pi-check-col">
                            <input
                              type="checkbox"
                              aria-label="Select all visible devices"
                              checked={allVisibleChecked}
                              ref={el => {
                                if (el) el.indeterminate = !allVisibleChecked && someVisibleChecked;
                              }}
                              onChange={toggleAllVisible}
                            />
                          </th>
                          <th>Resource</th>
                          <th>Condition</th>
                          <th style={{ width: 112 }}>Signals</th>
                          {!selected && <th>Profile</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {paged.map(device => {
                          const isSelected = device.device_id === selectedId;
                          const isChecked = checkedIds.has(device.device_id);
                          const tech = resolveTechnology(device.transport, device.role);
                          const activeCmd = latestForDevice(device.device_id);
                          const status = evaluateResourceStatus({
                            connectionState: device.connection_state,
                            lastSeenAt: device.last_seen_at,
                            lastSeenAgeSeconds: device.last_seen_age_seconds,
                            staleAfterSeconds: device.stale_after_seconds,
                            offlineAfterSeconds: device.offline_after_seconds,
                            alarmActive: device.alarm_active,
                            alarmMessage: device.alarm_message,
                            formatterPending: device.configuration_status === 'formatter_pending',
                            pendingCommandLabel:
                              activeCmd && ['requested', 'queued', 'transmitted'].includes(activeCmd.status)
                                ? `${activeCmd.commandLabel} requested · awaiting report`
                                : null,
                          });
                          const open = () => setQuery({ device_id: isSelected ? '' : device.device_id });
                          return (
                            <tr
                              key={device.device_id}
                              className={`clickable${isChecked ? ' pi-row-selected' : ''}`}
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
                              <td className="pi-check-col" onClick={e => e.stopPropagation()}>
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${deviceName(device)}`}
                                  checked={isChecked}
                                  onChange={() => toggleRow(device.device_id)}
                                />
                              </td>
                              <td>
                                <ResourceIdentity
                                  name={deviceName(device)}
                                  technology={tech}
                                  location={locationOf(device)}
                                  identifier={device.label ? device.device_id : null}
                                  via={device.bridge_device_id}
                                />
                              </td>
                              <td>
                                <ConditionCell status={status} />
                              </td>
                              <td>
                                <SignalStrip signals={status.signals} />
                              </td>
                              {!selected && (
                                <td>
                                  <span>{profileName(device) || <span className="muted">None</span>}</span>
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <InventoryPagination
                    total={visible.length}
                    page={page}
                    pageSize={pageSize}
                    onPageChange={setPage}
                    onPageSizeChange={setPageSize}
                    noun="items"
                  />
                </>
              )}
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

          {siteCommands.length > 0 && (
            <CommandLogTable commands={siteCommands} scopeLabel={siteName} />
          )}
        </div>
      )}

      {downlinkFor && (
        <Modal
          wide
          title="Send command"
          description="Acceptance or transmission by TTS is never confirmation. Only a matching reported state confirms execution."
          onClose={() => setDownlinkFor(null)}
        >
          <DeviceDownlinkPanel
            embedded
            selectedDeviceId={downlinkFor}
            transport={devices.find(d => d.device_id === downlinkFor)?.transport}
          />
        </Modal>
      )}

      {bulkCommandOpen && checkedDevices.length > 0 && (
        <Modal
          wide
          title={`Send bulk command (${checkedDevices.length} selected)`}
          description="Bulk commands only include devices that support the capability. Unsupported devices are listed before sending."
          onClose={() => setBulkCommandOpen(false)}
        >
          <DeviceDownlinkPanel embedded bulkDevices={checkedDevices} />
        </Modal>
      )}
    </>
  );
}
