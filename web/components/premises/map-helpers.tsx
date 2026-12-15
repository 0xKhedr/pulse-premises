'use client';

import { useState } from 'react';
import { requestJson } from '@/lib/api-client';

export type TelemetryField = {
  field_key: string;
  key?: string;
  telemetry_key?: string;
  label?: string;
  field_label?: string;
  value?: unknown;
  unit?: string | null;
  data_type?: string | null;
  precision_digits?: number | null;
  visible_floor?: boolean | number;
};

export type DeviceProfileInfo = {
  profile_name?: string | null;
  profile_code?: string | null;
  profile_version?: number | string | null;
};

export type FloorDevice = {
  device_id: string;
  label?: string | null;
  node_type?: string | null;
  icon_type?: string | null;
  map_icon?: string | null;
  dev_eui?: string | null;
  x?: number | null;
  y?: number | null;
  floor_id?: string | null;
  status?: string | null;
  connection_state?: string | null;
  last_seen?: string | null;
  last_seen_at?: string | null;
  offline_after_seconds?: number | null;
  stale_after_seconds?: number | null;
  alarm_active?: boolean | number | string | null;
  alarm_message?: string | null;
  capabilities?: string[];
  telemetry?: Record<string, unknown> | null;
  display_telemetry?: TelemetryField[];
  telemetry_fields?: TelemetryField[];
  profile?: DeviceProfileInfo | null;
  profile_name?: string | null;
  profile_code?: string | null;
  profile_version?: number | string | null;
  payload_version?: number | string | null;
  firmware_version?: string | null;
  configuration_status?: string | null;
};

export type FloorGateway = {
  id?: string;
  gateway_id: string;
  name?: string | null;
  label?: string | null;
  status?: string | null;
  last_seen?: string | null;
  x?: number | null;
  y?: number | null;
  location_note?: string | null;
};

export type LatestTelemetryResponse = {
  device_id?: string;
  telemetry?: Record<string, unknown> | null;
  alarm_active?: boolean | number | string | null;
  alarm_message?: string | null;
  updated_at?: string | null;
};

export type DeviceMapState = 'online' | 'offline' | 'alert' | 'stale' | 'never_connected';

export const MAP_ICONS: Record<string, { label: string; path: string }> = {
  sensor: {
    label: 'Sensor',
    path: 'M12 8v8m-4-4h8M5 5h14v14H5zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  },
  thermometer: {
    label: 'Temperature',
    path: 'M9 14.8V5a3 3 0 0 1 6 0v9.8a5 5 0 1 1-6 0ZM12 8v10m0 0h.01',
  },
  humidity: {
    label: 'Humidity',
    path: 'M12 3C9 7 5 10 5 14a7 7 0 0 0 14 0c0-4-4-7-7-11ZM9 17l6-6m-6 0h.01M15 17h.01',
  },
  energy: {
    label: 'Energy',
    path: 'm13 2-9 12h7l-1 8 10-13h-7l1-7Z',
  },
  shield: {
    label: 'Safety',
    path: 'm12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Zm-4 9 3 3 5-6',
  },
  occupancy: {
    label: 'Occupancy',
    path: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m18 0v-2a4 4 0 0 0-3-3.9M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm8-8a4 4 0 0 1 0 8',
  },
  water: {
    label: 'Water',
    path: 'M12 3C9 7 5 10 5 14a7 7 0 0 0 14 0c0-4-4-7-7-11ZM8 15c0 2 2 3 4 3',
  },
  meter: {
    label: 'Meter',
    path: 'M4 18a9 9 0 1 1 16 0ZM12 14l4-6M7 10l-1-1m6-3V5m6 5 1-1',
  },
  light: {
    label: 'Lighting',
    path: 'M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0l-1 2H9l-1-2Z',
  },
  door: {
    label: 'Door',
    path: 'M4 21h16M6 21V3h12v18M14 12h.01',
  },
  solar: {
    label: 'Solar',
    path: 'M3 13h18l-2 8H5l-2-8Zm5 0 1 8m7-8-1 8M4 17h16M12 2v2M5 5l2 2m12-2-2 2M9 10a3 3 0 0 1 6 0',
  },
};

export const STATUS_LABELS: Record<DeviceMapState, string> = {
  online: 'Online',
  offline: 'Offline',
  alert: 'Alert',
  stale: 'Stale readings',
  never_connected: 'Never connected',
};

export const STATUS_COLORS: Record<DeviceMapState, { bg: string; fg: string }> = {
  online: { bg: 'var(--green)', fg: '#ffffff' },
  offline: { bg: 'var(--red)', fg: '#ffffff' },
  alert: { bg: '#f1c21b', fg: '#3e2a00' },
  stale: { bg: 'var(--gray-60)', fg: '#ffffff' },
  never_connected: { bg: 'var(--gray-60)', fg: '#ffffff' },
};

export function isTruthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'True';
}

export function parseTimestampMs(value: unknown): number | null {
  if (!value) return null;
  let text = String(value).replace(' ', 'T');
  if (!/(Z|[+-]\d\d:\d\d)$/i.test(text)) text += 'Z';
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveDeviceState(
  device: FloorDevice,
  options: { showAlerts?: boolean } = {},
): DeviceMapState {
  const telemetry = device.telemetry ?? {};
  let connection = device.connection_state || device.status || 'never_connected';
  const seen = parseTimestampMs(device.last_seen_at || device.last_seen);
  if (seen !== null && device.offline_after_seconds) {
    const age = Math.max(0, (Date.now() - seen) / 1000);
    const staleThreshold = device.stale_after_seconds ?? device.offline_after_seconds;
    connection =
      age >= device.offline_after_seconds
        ? 'offline'
        : age >= staleThreshold
          ? 'stale'
          : 'online';
  }
  if (connection === 'offline') return 'offline';
  if (
    options.showAlerts !== false &&
    (isTruthy(device.alarm_active) ||
      isTruthy(telemetry.alarm_active) ||
      Number(telemetry.profile_alarm_active_count) > 0 ||
      connection === 'alarm' ||
      telemetry.battery_status === 'low' ||
      telemetry.battery_status === 'critical')
  ) {
    return 'alert';
  }
  if (connection === 'online' || connection === 'stale') return connection;
  return 'never_connected';
}

export function resolveIconKey(device: FloorDevice): string {
  if (device.map_icon && MAP_ICONS[device.map_icon]) return device.map_icon;
  const aliases: Record<string, string> = {
    environment: 'thermometer',
    temperature: 'thermometer',
    safety: 'shield',
    electricity: 'energy',
    motion: 'occupancy',
    default: 'sensor',
    multi: 'sensor',
  };
  const type = device.icon_type || device.node_type || '';
  if (MAP_ICONS[type]) return type;
  if (aliases[type]) return aliases[type];
  if (device.node_type && aliases[device.node_type]) return aliases[device.node_type];
  return 'sensor';
}

export function DeviceIconSvg({ iconKey, size = 16 }: { iconKey: string; size?: number }) {
  const entry = MAP_ICONS[iconKey] ?? MAP_ICONS.sensor;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        flex: `0 0 ${size}px`,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        pointerEvents: 'none',
      }}
    >
      <path d={entry.path} />
    </svg>
  );
}

export function DeviceMapLegend() {
  const items: DeviceMapState[] = ['online', 'offline', 'alert', 'stale'];
  return (
    <div
      aria-label="Device map status legend"
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '8px 16px',
        fontSize: '0.875rem',
        color: 'var(--muted)',
      }}
    >
      {items.map(status => (
        <span key={status} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span
            aria-hidden="true"
            style={{
              width: 9,
              height: 9,
              borderRadius: '50%',
              background: STATUS_COLORS[status].bg,
              display: 'inline-block',
            }}
          />
          {STATUS_LABELS[status]}
        </span>
      ))}
    </div>
  );
}

export function DeviceAppearanceEditor({
  device,
  onSaved,
  onToggle,
}: {
  device: FloorDevice;
  onSaved: (updated: FloorDevice) => void;
  onToggle?: (isOpen: boolean) => void;
}) {
  const [name, setName] = useState(device.label || device.device_id);
  const [selectedIcon, setSelectedIcon] = useState(device.map_icon || 'auto');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;

    const cleanName = name.trim().replace(/\s+/g, ' ');
    const changes: { label?: string; map_icon?: string } = {};

    if (cleanName !== (device.label || device.device_id)) {
      if (!/^[A-Za-z0-9 _.\-/#]{1,48}$/.test(cleanName)) {
        setMessage('Use 1–48 characters: letters, numbers, spaces, _ . - / #.');
        return;
      }
      changes.label = cleanName;
    }

    if (selectedIcon !== (device.map_icon || 'auto')) {
      changes.map_icon = selectedIcon;
    }

    if (!Object.keys(changes).length) {
      setMessage('No changes to save.');
      return;
    }

    setBusy(true);
    setMessage('Saving…');
    try {
      const result = await requestJson<{ device?: FloorDevice } & Partial<FloorDevice>>(
        `/devices/${encodeURIComponent(device.device_id)}/presentation`,
        { method: 'PATCH', json: changes },
      );
      const updated: FloorDevice = result.device ? { ...device, ...result.device } : { ...device, ...result };
      setName(updated.label || updated.device_id);
      setSelectedIcon(updated.map_icon || 'auto');
      setMessage('Saved. The name and icon apply to the website.');
      onSaved(updated);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not save device settings.');
    } finally {
      setBusy(false);
    }
  }

  const iconChoices: Array<[string, string]> = [
    ['auto', 'Automatic'],
    ...Object.entries(MAP_ICONS).map(([key, info]): [string, string] => [key, info.label]),
  ];

  return (
    <details
      style={{
        margin: '12px 0',
        padding: 12,
        border: '1px solid var(--line)',
        borderRadius: 10,
        background: 'var(--gray-10)',
      }}
      onToggle={event => onToggle?.((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: '0.875rem' }}>
        Name &amp; map icon
      </summary>
      <form onSubmit={handleSubmit} style={{ marginTop: 12, display: 'grid', gap: 10 }}>
        <div className="form-field">
          <label htmlFor={`device-name-${device.device_id}`}>Device name</label>
          <input
            id={`device-name-${device.device_id}`}
            value={name}
            onChange={e => setName(e.target.value)}
            maxLength={48}
            required
            autoComplete="off"
            disabled={busy}
          />
          <small className="muted">
            Up to 48 characters: letters, numbers, spaces, _ . - / #. Website names are kept when firmware announces its nickname.
          </small>
        </div>

        <div className="form-field">
          <label>Map icon</label>
          <div
            role="group"
            aria-label="Map icon"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              gap: 6,
            }}
          >
            {iconChoices.map(([key, label]) => {
              const active = selectedIcon === key;
              const previewKey = key === 'auto' ? resolveIconKey({ ...device, map_icon: null }) : key;
              return (
                <button
                  key={key}
                  type="button"
                  className={active ? 'primary' : 'secondary'}
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => setSelectedIcon(key)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                    padding: '6px 4px',
                    fontSize: '0.72rem',
                    minHeight: 48,
                  }}
                >
                  <DeviceIconSvg iconKey={previewKey} size={18} />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <button className="primary" type="submit" disabled={busy}>
          Save name &amp; icon
        </button>
        {message && (
          <p role="status" className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
            {message}
          </p>
        )}
      </form>
    </details>
  );
}
