'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { EmptyRow, EnabledPill, Flash, Modal, PageHeader, type FlashMessage } from '@/components/ui/resource';

type FirmwareModule = {
  ids: { module_id: string };
  module_key: string;
  display_name: string;
  driver_class: string;
  protocol?: string | null;
  library_name?: string | null;
  library_version?: string | null;
  enabled: boolean;
  profile_count?: number | null;
};

type ModuleForm = {
  id: string | null;
  module_key: string;
  display_name: string;
  driver_class: string;
  protocol: string;
  library_name: string;
  library_version: string;
  enabled: boolean;
};

const EMPTY_FORM: ModuleForm = {
  id: null,
  module_key: '',
  display_name: '',
  driver_class: '',
  protocol: 'I2C',
  library_name: '',
  library_version: '',
  enabled: true,
};

const PROTOCOLS = [
  ['I2C', 'I²C'],
  ['SPI', 'SPI'],
  ['UART', 'UART'],
  ['ONEWIRE', '1-Wire'],
  ['ANALOG', 'Analog'],
  ['DIGITAL', 'Digital'],
] as const;

export default function FirmwareModuleManagerClient() {
  const [modules, setModules] = useState<FirmwareModule[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [flash, setFlash] = useState<FlashMessage>(null);
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState<ModuleForm | null>(null);
  const [formError, setFormError] = useState('');

  const [genOpen, setGenOpen] = useState(false);
  const [genName, setGenName] = useState('');
  const [genError, setGenError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await requestJson<{ firmware_modules?: FirmwareModule[] }>(pulse('firmware_modules'));
      setModules(Array.isArray(data.firmware_modules) ? data.firmware_modules : []);
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Failed to load firmware modules.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return modules;
    return modules.filter(m =>
      `${m.display_name} ${m.module_key} ${m.driver_class} ${m.protocol ?? ''} ${m.library_name ?? ''}`.toLowerCase().includes(q),
    );
  }, [modules, search]);

  function openForm(mod?: FirmwareModule) {
    setFormError('');
    setForm(
      mod
        ? {
            id: mod.ids.module_id,
            module_key: mod.module_key,
            display_name: mod.display_name,
            driver_class: mod.driver_class,
            protocol: mod.protocol || 'I2C',
            library_name: mod.library_name || '',
            library_version: mod.library_version || '',
            enabled: mod.enabled,
          }
        : EMPTY_FORM,
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || busy) return;
    const { id, ...rest } = form;
    const payload = Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]),
    );
    setBusy(true);
    try {
      if (id) {
        const { module_key: _ignored, ...editable } = payload;
        await requestJson(pulse('firmware_modules', id), {
          method: 'PUT',
          json: { firmware_module: editable, field_mask: { paths: Object.keys(editable) } },
        });
      } else {
        await requestJson(pulse('firmware_modules'), { method: 'POST', json: { firmware_module: payload } });
      }
      setForm(null);
      setFlash({ tone: 'good', text: `${form.display_name} ${id ? 'updated' : 'created'}.` });
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save module.');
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

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = genName.trim();
    if (!/^[a-zA-Z0-9]+$/.test(name)) {
      setGenError('Use letters and numbers only, without spaces.');
      return;
    }
    setGenOpen(false);
    window.location.href = `${pulse('firmware_modules', 'template')}?name=${encodeURIComponent(name)}`;
  }

  const field = <K extends Exclude<keyof ModuleForm, 'id' | 'enabled'>>(key: K) => ({
    value: form?.[key] ?? '',
    onChange: (e: { target: { value: string } }) => setForm(prev => (prev ? { ...prev, [key]: e.target.value } : prev)),
  });

  return (
    <>
      <PageHeader
        title="Firmware modules"
        count={loading ? null : modules.length}
        description="Hardware driver modules, their C++ classes and Arduino library dependencies, used when generating node firmware."
        actions={
          <>
            <button
              type="button"
              onClick={() => {
                setGenName('');
                setGenError('');
                setGenOpen(true);
              }}
            >
              <Icon name="download" />
              Firmware template
            </button>
            <button type="button" className="primary" onClick={() => openForm()}>
              <Icon name="plus" />
              Add module
            </button>
          </>
        }
      />

      <Flash message={flash} onDismiss={() => setFlash(null)} />

      <section className="table-card">
        <div className="table-toolbar">
          <input
            type="search"
            placeholder="Search by name, key, driver class or library"
            aria-label="Search firmware modules"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Module</th>
                <th>Driver class</th>
                <th>Protocol</th>
                <th>Library</th>
                <th className="num">Profiles</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <EmptyRow colSpan={7}>Loading firmware modules…</EmptyRow>
              ) : !visible.length ? (
                <EmptyRow colSpan={7}>{modules.length ? 'No modules match the search.' : 'No firmware modules registered yet.'}</EmptyRow>
              ) : (
                visible.map(mod => (
                  <tr key={mod.ids.module_id}>
                    <td>
                      <span className="cell-title">{mod.display_name}</span>
                      <span className="cell-sub">{mod.module_key}</span>
                    </td>
                    <td>
                      <code>{mod.driver_class}</code>
                    </td>
                    <td>{mod.protocol || '—'}</td>
                    <td>
                      {mod.library_name || <span className="muted">Built-in</span>}
                      {mod.library_version && <span className="cell-sub">{mod.library_version}</span>}
                    </td>
                    <td className="num">{mod.profile_count ?? 0}</td>
                    <td>
                      <EnabledPill enabled={mod.enabled} />
                    </td>
                    <td>
                      <div className="row-actions">
                        <button type="button" disabled={busy} onClick={() => openForm(mod)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void mutate(
                              () =>
                                requestJson(pulse('firmware_modules', mod.ids.module_id), {
                                  method: 'PUT',
                                  json: { firmware_module: { enabled: !mod.enabled }, field_mask: { paths: ['enabled'] } },
                                }),
                              `${mod.display_name} ${mod.enabled ? 'disabled' : 'enabled'}.`,
                            )
                          }
                        >
                          {mod.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy || Boolean(mod.profile_count)}
                          title={mod.profile_count ? 'Used by a sensor profile' : undefined}
                          onClick={() => {
                            if (!window.confirm(`Delete the module "${mod.display_name}"?`)) return;
                            void mutate(() => requestJson(pulse('firmware_modules', mod.ids.module_id), { method: 'DELETE' }), `${mod.display_name} deleted.`);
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
          title={form.id ? `Edit ${form.display_name || 'module'}` : 'Add firmware module'}
          onClose={() => !busy && setForm(null)}
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setForm(null)}>
                Cancel
              </button>
              <button type="submit" form="moduleForm" className="primary" disabled={busy}>
                {busy ? 'Saving…' : form.id ? 'Save changes' : 'Add module'}
              </button>
            </>
          }
        >
          <form id="moduleForm" onSubmit={e => void submit(e)}>
            <label className="form-field">
              Display name
              <input required autoFocus placeholder="BME280 environmental sensor" {...field('display_name')} />
            </label>
            <div className="form-grid">
              <label className="form-field">
                Module key
                <input required placeholder="bme280_i2c" {...field('module_key')} />
              </label>
              <label className="form-field">
                Driver class
                <input required placeholder="BME280Driver" {...field('driver_class')} />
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
                Library version
                <input placeholder="^2.2.2" {...field('library_version')} />
              </label>
            </div>
            <label className="form-field">
              Arduino library
              <input placeholder="Adafruit BME280 Library (empty = built-in)" {...field('library_name')} />
            </label>
            {form.id && (
              <label className="form-check">
                <input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
                Enabled
              </label>
            )}
            {formError && <Flash message={{ tone: 'bad', text: formError }} />}
          </form>
        </Modal>
      )}

      {genOpen && (
        <Modal
          title="Generate firmware template"
          description="Downloads a ZIP with a C++ driver skeleton, LoRaWAN encoder and setup instructions."
          onClose={() => setGenOpen(false)}
          footer={
            <>
              <button type="button" onClick={() => setGenOpen(false)}>
                Cancel
              </button>
              <button type="submit" form="generateForm" className="primary">
                <Icon name="download" />
                Download ZIP
              </button>
            </>
          }
        >
          <form id="generateForm" onSubmit={generate}>
            <label className="form-field">
              Sensor name
              <input required autoFocus placeholder="LaserDistance" value={genName} onChange={e => setGenName(e.target.value)} />
              <span className="field-hint">Letters and numbers only, e.g. CO2Sensor.</span>
            </label>
            {genError && <Flash message={{ tone: 'bad', text: genError }} />}
          </form>
        </Modal>
      )}
    </>
  );
}
