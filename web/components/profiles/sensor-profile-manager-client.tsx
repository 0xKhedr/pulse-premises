'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { pulse, requestJson } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { EmptyRow, FilterChips, Flash, Modal, PageHeader, type FlashMessage } from '@/components/ui/resource';

type ProfileSummary = {
  ids: { profile_id: string };
  profile_name: string;
  profile_code: string;
  profile_version: number;
  node_type: string;
  status: string;
  enabled: boolean;
  is_system?: boolean;
  description?: string | null;
  field_count?: number;
  rule_count?: number;
  end_device_count?: number;
  can_delete?: boolean;
};

type StatusFilter = 'all' | 'active' | 'draft' | 'disabled';

function statusOf(profile: ProfileSummary): Exclude<StatusFilter, 'all'> {
  if (!profile.enabled) return 'disabled';
  return profile.status.toLowerCase() === 'active' ? 'active' : 'draft';
}

const STATUS_PILL: Record<Exclude<StatusFilter, 'all'>, [string, string]> = {
  active: ['online', 'Active'],
  draft: ['pending', 'Draft'],
  disabled: ['', 'Disabled'],
};

export default function SensorProfileManagerClient() {
  const router = useRouter();
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [flash, setFlash] = useState<FlashMessage>(null);
  const [busy, setBusy] = useState(false);

  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState('');
  const [cloneName, setCloneName] = useState('');
  const [cloneCode, setCloneCode] = useState('');
  const [cloneActive, setCloneActive] = useState(true);
  const [cloneError, setCloneError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await requestJson<{ profiles: ProfileSummary[] }>(pulse('profiles'));
      setProfiles(data.profiles || []);
    } catch (err) {
      setFlash({ tone: 'bad', text: err instanceof Error ? err.message : 'Unable to load profiles.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    const result: Record<StatusFilter, number> = { all: profiles.length, active: 0, draft: 0, disabled: 0 };
    for (const profile of profiles) result[statusOf(profile)] += 1;
    return result;
  }, [profiles]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profiles.filter(p => {
      if (statusFilter !== 'all' && statusOf(p) !== statusFilter) return false;
      return !q || `${p.profile_name} ${p.profile_code} ${p.node_type} ${p.description ?? ''}`.toLowerCase().includes(q);
    });
  }, [profiles, search, statusFilter]);

  function openClone(source?: ProfileSummary) {
    const base = source ?? profiles[0];
    setCloneSource(base ? base.ids.profile_id : '');
    setCloneName(source ? `${source.profile_name} copy` : '');
    setCloneCode('');
    setCloneActive(true);
    setCloneError('');
    setCloneOpen(true);
  }

  async function submitClone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cloneSource || busy) return;
    setBusy(true);
    try {
      const result = await requestJson<{ ids: { profile_id: string } }>(pulse('profiles', cloneSource, 'clone'), {
        method: 'POST',
        json: {
          profile: {
            profile_name: cloneName.trim(),
            ...(cloneCode.trim() ? { profile_code: cloneCode.trim() } : {}),
            status: cloneActive ? 'active' : 'draft',
          },
        },
      });
      router.push(`/sensor-profile-editor?profile_id=${encodeURIComponent(result.ids.profile_id)}`);
    } catch (err) {
      setCloneError(err instanceof Error ? err.message : 'Unable to duplicate profile.');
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

  return (
    <>
      <PageHeader
        title="Sensor profiles"
        count={loading ? null : profiles.length}
        description="Telemetry schemas, alarm rules and payload decoders. Each device is assigned the profile that matches its firmware."
        actions={
          <button type="button" className="primary" disabled={!profiles.length} onClick={() => openClone()}>
            <Icon name="plus" />
            New profile
          </button>
        }
      />

      <Flash message={flash} onDismiss={() => setFlash(null)} />

      <section className="table-card">
        <div className="table-toolbar">
          <input
            type="search"
            placeholder="Search by name, code or node type"
            aria-label="Search profiles"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <FilterChips<StatusFilter>
            label="Filter by status"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { key: 'all', label: 'All', count: counts.all },
              { key: 'active', label: 'Active', count: counts.active },
              { key: 'draft', label: 'Draft', count: counts.draft },
              { key: 'disabled', label: 'Disabled', count: counts.disabled },
            ]}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Profile</th>
                <th>Node type</th>
                <th>Status</th>
                <th className="num">Version</th>
                <th className="num">Fields</th>
                <th className="num">Rules</th>
                <th className="num">Devices</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <EmptyRow colSpan={8}>Loading profiles…</EmptyRow>
              ) : !visible.length ? (
                <EmptyRow colSpan={8}>{profiles.length ? 'No profiles match the search or filter.' : 'No sensor profiles yet.'}</EmptyRow>
              ) : (
                visible.map(profile => {
                  const status = statusOf(profile);
                  const [pillClass, pillLabel] = STATUS_PILL[status];
                  const profileId = profile.ids.profile_id;
                  return (
                    <tr key={profileId}>
                      <td>
                        <Link className="cell-title" href={`/sensor-profile-editor?profile_id=${encodeURIComponent(profileId)}`}>
                          {profile.profile_name}
                        </Link>
                        <span className="cell-sub">
                          {profile.profile_code}
                          {profile.is_system ? ' · system' : ''}
                        </span>
                      </td>
                      <td>{profile.node_type || '—'}</td>
                      <td>
                        <span className={`status-pill ${pillClass}`}>{pillLabel}</span>
                      </td>
                      <td className="num">v{profile.profile_version}</td>
                      <td className="num">{profile.field_count ?? 0}</td>
                      <td className="num">{profile.rule_count ?? 0}</td>
                      <td className="num">{profile.end_device_count ?? 0}</td>
                      <td>
                        <div className="row-actions">
                          <Link className="btn secondary" href={`/sensor-profile-editor?profile_id=${encodeURIComponent(profileId)}`}>
                            Edit
                          </Link>
                          <button type="button" disabled={busy} onClick={() => openClone(profile)}>
                            Duplicate
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void mutate(
                                () =>
                                  requestJson(pulse('profiles', profileId), {
                                    method: 'PUT',
                                    json: { profile: { enabled: !profile.enabled }, field_mask: { paths: ['enabled'] } },
                                  }),
                                `${profile.profile_name} ${profile.enabled ? 'disabled' : 'enabled'}.`,
                              )
                            }
                          >
                            {profile.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            className="danger"
                            disabled={busy || !profile.can_delete}
                            title={profile.can_delete ? undefined : 'System profiles and profiles assigned to devices cannot be deleted'}
                            onClick={() => {
                              if (!window.confirm(`Delete the profile "${profile.profile_name}"? This cannot be undone.`)) return;
                              void mutate(
                                () => requestJson(pulse('profiles', profileId), { method: 'DELETE' }),
                                `${profile.profile_name} deleted.`,
                              );
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {cloneOpen && (
        <Modal
          title="New profile"
          description="New profiles start as a copy of an existing one, then open in the editor."
          onClose={() => !busy && setCloneOpen(false)}
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setCloneOpen(false)}>
                Cancel
              </button>
              <button type="submit" form="cloneProfileForm" className="primary" disabled={busy}>
                {busy ? 'Creating…' : 'Create and edit'}
              </button>
            </>
          }
        >
          <form id="cloneProfileForm" onSubmit={e => void submitClone(e)}>
            <label className="form-field">
              Start from
              <select value={cloneSource} onChange={e => setCloneSource(e.target.value)} required>
                {profiles.map(p => (
                  <option key={p.ids.profile_id} value={p.ids.profile_id}>
                    {p.profile_name} ({p.profile_code})
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              Profile name
              <input required autoFocus placeholder="Office climate v2" value={cloneName} onChange={e => setCloneName(e.target.value)} />
            </label>
            <label className="form-field">
              Profile code
              <input placeholder="OFFICE_CLIMATE_V2" value={cloneCode} onChange={e => setCloneCode(e.target.value.toUpperCase())} />
              <span className="field-hint">Optional. Generated from the name when left empty.</span>
            </label>
            <label className="form-check">
              <input type="checkbox" checked={cloneActive} onChange={e => setCloneActive(e.target.checked)} />
              Activate immediately (otherwise saved as a draft)
            </label>
            {cloneError && <Flash message={{ tone: 'bad', text: cloneError }} />}
          </form>
        </Modal>
      )}
    </>
  );
}
