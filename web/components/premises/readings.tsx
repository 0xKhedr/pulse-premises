'use client';

import { MeasurementTile, type FreshnessState, type HealthState } from '@/components/ui/pulse-inventory';
import { resolveDeviceState, type TelemetryField } from './map-helpers';
import type { PremisesDevice } from './types';

export function formatReadingNumber(field: TelemetryField): string {
  const value = field.value;
  if (value == null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && typeof value !== 'boolean'
    ? number.toFixed(field.precision_digits ?? (Number.isInteger(number) ? 0 : 1))
    : String(value);
}

export function formatReading(field: TelemetryField): string {
  const text = formatReadingNumber(field);
  if (text === '—') return text;
  return field.unit ? `${text} ${field.unit}` : text;
}

export function deviceReadingFields(device: PremisesDevice): TelemetryField[] {
  const all = device.display_telemetry?.length
    ? device.display_telemetry
    : (device.telemetry_fields ?? []).map(field => ({ ...field, value: device.telemetry?.[field.field_key] }));
  return all.filter(field => field.value != null && field.value !== '');
}

function resolveFreshness(device: PremisesDevice, hasFields: boolean): FreshnessState {
  const state = resolveDeviceState(device);
  if (state === 'never_connected') return 'unknown';
  if (!hasFields) return 'unavailable';
  if (state === 'stale' || state === 'offline') return 'stale';
  return 'current';
}

function resolveHealth(device: PremisesDevice): HealthState {
  if (device.alarm_active) return 'warning';
  const state = resolveDeviceState(device);
  if (state === 'alert') return 'warning';
  if (state === 'offline' || state === 'never_connected') return 'unknown';
  return 'normal';
}

/**
 * Pulse Inventory Measurement Tiles (freshness × health):
 * - Primary tile follows the 12-state Freshness × Health matrix (32px light neutral value,
 *   exception-only health badge, FreshnessStamp with expected interval when stale).
 * - Secondary readings render in the compact 2-column 1px-gap Carbon grid.
 */
export function Readings({ device, compact = false }: { device: PremisesDevice; compact?: boolean }) {
  const fields = deviceReadingFields(device);
  const freshness = resolveFreshness(device, fields.length > 0);
  const health = resolveHealth(device);

  if (!fields.length) {
    return (
      <MeasurementTile
        flat
        label="Measurements"
        value={freshness === 'unavailable' ? '—' : 'Unknown'}
        freshness={freshness}
        health={health}
        healthText={device.alarm_message}
        lastSeenAt={device.last_seen_at}
        expectedIntervalSeconds={device.stale_after_seconds}
      />
    );
  }

  if (compact) {
    return (
      <div className="reading-grid">
        {fields.map(field => (
          <div className="reading" key={field.field_key}>
            <span>{field.label || field.field_key}</span>
            <strong>
              {formatReadingNumber(field)}
              {field.unit ? <span className="reading-tile-unit">{field.unit}</span> : null}
            </strong>
          </div>
        ))}
      </div>
    );
  }

  const [primary, ...rest] = fields;
  return (
    <>
      <MeasurementTile
        flat
        label={primary.label || primary.field_key}
        value={formatReadingNumber(primary)}
        unit={primary.unit}
        freshness={freshness}
        health={health}
        healthText={device.alarm_message}
        lastSeenAt={device.last_seen_at}
        expectedIntervalSeconds={device.stale_after_seconds}
      />
      {rest.length > 0 && (
        <div className="reading-tile-grid">
          {rest.map(field => (
            <div className="reading-tile" key={field.field_key}>
              <span className="reading-tile-label">{field.label || field.field_key}</span>
              <span className="reading-tile-value" style={freshness !== 'current' ? { color: 'var(--text2)' } : undefined}>
                {formatReadingNumber(field)}
                {field.unit ? <span className="reading-tile-unit">{field.unit}</span> : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** "12 s ago", "5 min ago", … from an ISO timestamp. */
export function age(iso?: string | null): string {
  if (!iso) return 'never';
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return `${Math.round(seconds)} s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}
