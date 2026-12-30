'use client';

import { useState, type FormEvent } from 'react';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { Modal } from '@/components/ui/resource';

export default function RenameDevice({ siteId, deviceId, label, registered, onSaved }: {
  siteId: string;
  deviceId: string;
  label?: string | null;
  registered: boolean;
  onSaved: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim().replace(/\s+/g, ' ');
    if (!/^[A-Za-z0-9 _.\-/#]{1,48}$/.test(name)) {
      setError('Use 1–48 letters, numbers, spaces or _ . - / #.');
      return;
    }
    setBusy(true);
    try {
      const api = registered ? tts : pulse;
      await requestJson(api('applications', siteId, 'devices', deviceId), {
        method: 'PUT',
        json: { end_device: { ids: { device_id: deviceId }, name }, field_mask: { paths: ['name'] } },
      });
      await onSaved();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the device name.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" aria-label={'Rename ' + (label || deviceId)} onClick={() => { setError(''); setOpen(true); }}>Rename</button>
    {open && <Modal title="Rename device" description={deviceId} onClose={() => !busy && setOpen(false)}
      footer={<>
        <button type="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
        <button type="submit" form="renameDevice" className="primary" disabled={busy}>Save name</button>
      </>}>
      <form id="renameDevice" onSubmit={save}>
        <label className="form-field">Device name
          <input autoFocus required name="name" maxLength={48} defaultValue={label || deviceId} disabled={busy} />
        </label>
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>}
  </>;
}
