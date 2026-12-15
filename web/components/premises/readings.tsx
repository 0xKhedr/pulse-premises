'use client';

import type { TelemetryField } from './map-helpers';
import type { PremisesDevice } from './types';

export function formatReading(field: TelemetryField): string {
  const value = field.value;
  if (value == null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const number = typeof value === 'number' ? value : Number(value);
  const text = Number.isFinite(number) && typeof value !== 'boolean' ? number.toFixed(field.precision_digits ?? (Number.isInteger(number) ? 0 : 1)) : String(value);
  return field.unit ? `${text} ${field.unit}` : text;
}

/** The device's profile fields as a flat two-column grid of readings. */
export function Readings({ device }: { device: PremisesDevice }) {
  const all = device.display_telemetry?.length ? device.display_telemetry : (device.telemetry_fields ?? []).map(field => ({ ...field, value: device.telemetry?.[field.field_key] }));
  // A profile can define more fields than the device reports; show only what arrived.
  const fields = all.filter(field => field.value != null && field.value !== '');
  if (!fields.length) return <p className="muted" style={{ margin: 0, padding: '10px 14px' }}>No readings yet.</p>;
  return (
    <div className="reading-grid">
      {fields.map(field => (
        <div className="reading" key={field.field_key}>
          <span>{field.label || field.field_key}</span>
          <strong>{formatReading(field)}</strong>
        </div>
      ))}
    </div>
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
