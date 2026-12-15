'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { EmptyRow, EnabledPill, FilterChips, Flash, Modal, PageHeader, type FlashMessage } from '@/components/ui/resource';

type SensorRecord = {
  ids: { sensor_id: string };
  sensor_code: string;
  model: string;
  manufacturer?: string | null;
  use_case: string;
  protocol: string;
  default_bus?: string | null;
  default_address?: string | null;
  datasheet_url?: string | null;
  description?: string | null;
  enabled: boolean;
  profile_count?: number;
};

type SensorForm = Omit<SensorRecord, 'ids' | 'profile_count'> & { id: string | null };

const EMPTY_FORM: SensorForm = {
  id: null,
  sensor_code: '',
  model: '',
  manufacturer: '',
  use_case: '',
  protocol: 'i2c',
  default_bus: '',
  default_address: '',
  datasheet_url: '',
  description: '',
  enabled: true,
};

const PROTOCOLS = [
  ['i2c', 'I²C'],
  ['spi', 'SPI'],
  ['analog', 'Analog'],
  ['digital', 'Digital'],
  ['uart', 'UART'],
] as const;

type EnabledFilter = 'all' | 'enabled' | 'disabled';

export default function SensorCatalogClient() {
  const [sensors, setSensors] = useState<SensorRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<EnabledFilter>('all');
  const [flash, setFlash] = useState<FlashMessage>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<SensorForm | null>(null);
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await requestJson<{ sensors: SensorRecord[] }>(pulse('sensors'));
      setSensors(data.sensors || []);
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Unable to load the sensor catalog.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sensors.filter(s => {
      if (filter !== 'all' && s.enabled !== (filter === 'enabled')) return false;
      return !q || `${s.model} ${s.sensor_code} ${s.manufacturer ?? ''} ${s.use_case} ${s.protocol}`.toLowerCase().includes(q);
    });
  }, [sensors, search, filter]);

  const enabledCount = sensors.filter(s => s.enabled).length;

  function openForm(sensor?: SensorRecord) {
    setFormError('');
    setForm(
      sensor
        ? {
            id: sensor.ids.sensor_id,
            sensor_code: sensor.sensor_code,
            model: sensor.model,
            manufacturer: sensor.manufacturer ?? '',
            use_case: sensor.use_case ?? '',
            protocol: sensor.protocol || 'i2c',
            default_bus: sensor.default_bus ?? '',
            default_address: sensor.default_address ?? '',
            datasheet_url: sensor.datasheet_url ?? '',
            description: sensor.description ?? '',
            enabled: sensor.enabled,
          }
        : EMPTY_FORM,
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || busy) return;
    const { id, ...payload } = form;
    setBusy(true);
    try {
      if (id) {
        const { sensor_code: _ignored, ...editable } = payload;
        await requestJson(pulse('sensors', id), {
          method: 'PUT',
          json: { sensor: editable, field_mask: { paths: Object.keys(editable) } },
        });
      } else {
        await requestJson(pulse('sensors'), { method: 'POST', json: { sensor: payload } });
      }
      setForm(null);
      setFlash({ tone: 'good', text: `${payload.model} ${id ? 'updated' : 'added to the catalog'}.` });
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save sensor.');
    } finally {
      setBusy(false);
    }
  }

  async function mutate(action: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      setFlash({ tone: 'good', text: success });
      await load();
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'The request was rejected.' });
    } finally {
      setBusy(false);
    }
  }

  const field = <K extends keyof SensorForm>(key: K) => ({
    value: String(form?.[key] ?? ''),
    onChange: (e: { target: { value: string } }) => setForm(prev => (prev ? { ...prev, [key]: e.target.value } : prev)),
  });

  return (
    <>
      <PageHeader
        title="Sensor catalog"
        count={loading ? null : sensors.length}
        description="Physical sensor models that sensor profiles are built from."
        actions={
          <button type="button" className="primary" onClick={() => openForm()}>
            <Icon name="plus" />
            Add sensor
          </button>
        }
      />

      <Flash message={flash} onDismiss={() => setFlash(null)} />

      <section className="table-card">
        <div className="table-toolbar">
          <input
            type="search"
            placeholder="Search by model, code, manufacturer or protocol"
            aria-label="Search sensors"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <FilterChips<EnabledFilter>
            label="Filter by status"
            value={filter}
            onChange={setFilter}
            options={[
              { key: 'all', label: 'All', count: sensors.length },
              { key: 'enabled', label: 'Enabled', count: enabledCount },
              { key: 'disabled', label: 'Disabled', count: sensors.length - enabledCount },
            ]}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sensor</th>
                <th>Manufacturer</th>
                <th>Use case</th>
                <th>Interface</th>
                <th className="num">Profiles</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <EmptyRow colSpan={7}>Loading sensors…</EmptyRow>
              ) : !visible.length ? (
                <EmptyRow colSpan={7}>{sensors.length ? 'No sensors match the search or filter.' : 'The catalog is empty. Add the first sensor model.'}</EmptyRow>
              ) : (
                visible.map(sensor => (
                  <tr key={sensor.ids.sensor_id}>
                    <td>
                      <span className="cell-title">{sensor.model}</span>
                      <span className="cell-sub">{sensor.sensor_code}</span>
                    </td>
                    <td>{sensor.manufacturer || <span className="muted">Generic</span>}</td>
                    <td>{sensor.use_case || '—'}</td>
                    <td>
                      {sensor.protocol.toUpperCase()}
                      {(sensor.default_bus || sensor.default_address) && (
                        <span className="cell-sub">{[sensor.default_bus, sensor.default_address].filter(Boolean).join(' · ')}</span>
                      )}
                    </td>
                    <td className="num">{sensor.profile_count ?? 0}</td>
                    <td>
                      <EnabledPill enabled={sensor.enabled} />
                    </td>
                    <td>
                      <div className="row-actions">
                        {sensor.datasheet_url && (
                          <a className="btn secondary" href={sensor.datasheet_url} target="_blank" rel="noreferrer">
                            Datasheet
                          </a>
                        )}
                        <button type="button" disabled={busy} onClick={() => openForm(sensor)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void mutate(
                              () =>
                                requestJson(pulse('sensors', sensor.ids.sensor_id), {
                                  method: 'PUT',
                                  json: { sensor: { enabled: !sensor.enabled }, field_mask: { paths: ['enabled'] } },
                                }),
                              `${sensor.model} ${sensor.enabled ? 'disabled' : 'enabled'}.`,
                            )
                          }
                        >
                          {sensor.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy || Boolean(sensor.profile_count)}
                          title={sensor.profile_count ? 'Used by a sensor profile' : undefined}
                          onClick={() => {
                            if (!window.confirm(`Delete ${sensor.model} from the catalog?`)) return;
                            void mutate(() => requestJson(pulse('sensors', sensor.ids.sensor_id), { method: 'DELETE' }), `${sensor.model} deleted.`);
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {form && (
        <Modal
          wide
          title={form.id ? `Edit ${form.model || 'sensor'}` : 'Add sensor'}
          onClose={() => !busy && setForm(null)}
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setForm(null)}>
                Cancel
              </button>
              <button type="submit" form="sensorForm" className="primary" disabled={busy}>
                {busy ? 'Saving…' : form.id ? 'Save changes' : 'Add sensor'}
              </button>
            </>
          }
        >
          <form id="sensorForm" onSubmit={e => void submit(e)}>
            <div className="form-grid">
              <label className="form-field">
                Model
                <input required autoFocus placeholder="BME280" {...field('model')} />
              </label>
              <label className="form-field">
                Sensor code
                <input required placeholder="ENV_SENSOR_V1" {...field('sensor_code')} />
              </label>
              <label className="form-field">
                Manufacturer
                <input placeholder="Bosch" {...field('manufacturer')} />
              </label>
              <label className="form-field">
                Use case
                <input required placeholder="environment" {...field('use_case')} />
              </label>
              <label className="form-field">
                Protocol
                <select {...field('protocol')}>
                  {PROTOCOLS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="form-field">
                Default bus
                <input placeholder="Wire" {...field('default_bus')} />
              </label>
              <label className="form-field">
                Default address
                <input placeholder="0x76" {...field('default_address')} />
              </label>
              <label className="form-field">
                Datasheet URL
                <input type="url" placeholder="https://" {...field('datasheet_url')} />
              </label>
            </div>
            <label className="form-field">
              Description
              <textarea rows={3} {...field('description')} />
            </label>
            <label className="form-check">
              <input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
              Enabled (available when building profiles)
            </label>
            {formError && <Flash message={{ tone: 'bad', text: formError }} />}
          </form>
        </Modal>
      )}
    </>
  );
}
