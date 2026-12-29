'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { pulse, requestJson } from '@/lib/api-client';

const EDITABLE_PATHS = [
  'profile_name',
  'profile_code',
  'node_type',
  'description',
  'capabilities',
  'configuration_schema',
  'payload_encoder_key',
  'payload_version',
  'f_port',
  'uplink_interval_seconds',
  'formatters',
  'icon_type',
  'icon_color',
  'status',
  'enabled',
  'fields',
  'rules',
];

type ProfileField = { field_key: string; label: string; data_type: string; unit?: string | null };
type ProfileRule = {
  rule_code?: string;
  rule_name?: string;
  severity?: string;
  field_key?: string;
  operator?: string;
  threshold_value?: number | null;
  threshold_value_2?: number | null;
  expected_boolean?: boolean | null;
  expected_text?: string | null;
};
type ProfileRecord = {
  ids: { profile_id: string };
  profile_name: string;
  profile_code: string;
  node_type: string;
  uplink_interval_seconds?: number;
  f_port?: number;
  status: string;
  description?: string | null;
  is_system?: boolean;
  fields?: ProfileField[];
  rules?: ProfileRule[];
  [key: string]: unknown;
};

export default function SensorProfileEditorClient({
  initialProfileId,
  initialAdvanced = false,
}: {
  initialProfileId?: string;
  initialAdvanced?: boolean;
}) {
  const [profiles, setProfiles] = useState<Array<{ ids: { profile_id: string }; profile_name: string }>>([]);
  const [selectedId, setSelectedId] = useState('');
  const [record, setRecord] = useState<ProfileRecord | null>(null);
  const [rawJson, setRawJson] = useState('');
  const [tab, setTab] = useState<'general' | 'fields' | 'advanced'>(initialAdvanced ? 'advanced' : 'general');
  const [message, setMessage] = useState('Loading profiles…');

  const loadProfile = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const profile = await requestJson<ProfileRecord>(pulse('profiles', id));
      setRecord(profile);
      setRawJson(JSON.stringify(profile, null, 2));
      setMessage(profile.is_system ? 'Built-in profile. Create a copy from the profile list to edit.' : '');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to load profile.');
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const data = await requestJson<{ profiles: Array<{ ids: { profile_id: string }; profile_name: string }> }>(pulse('profiles'));
        const list = data.profiles || [];
        setProfiles(list);
        if (!list.length) {
          setMessage('No profiles found.');
          return;
        }
        const matched = initialProfileId && list.some(p => p.ids.profile_id === initialProfileId);
        const target = matched ? initialProfileId : list[0].ids.profile_id;
        setSelectedId(target);
        await loadProfile(target);
      } catch (err) {
        setMessage(err instanceof Error ? err.message : 'Unable to load profiles.');
      }
    })();
  }, [initialProfileId, loadProfile]);

  function switchTab(next: 'general' | 'fields' | 'advanced') {
    if (tab === 'advanced' && next !== 'advanced') {
      try {
        const parsed = JSON.parse(rawJson) as ProfileRecord;
        setRecord(parsed);
      } catch (err) {
        setMessage(`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`);
        return;
      }
    } else if (tab !== 'advanced' && next === 'advanced' && record) {
      setRawJson(JSON.stringify(record, null, 2));
    }
    setTab(next);
  }

  function currentPayload(): ProfileRecord {
    if (tab === 'advanced') {
      return JSON.parse(rawJson) as ProfileRecord;
    }
    return record!;
  }

  async function validate() {
    try {
      const data = await requestJson<{ valid: boolean; errors?: unknown }>(pulse('profiles', 'validate'), {
        method: 'POST',
        json: { profile: currentPayload() },
      });
      setMessage(data.valid ? 'Definition is valid.' : JSON.stringify(data.errors || data));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Validation failed.');
    }
  }

  async function save() {
    if (!selectedId) return;
    try {
      const payload = currentPayload();
      const paths = EDITABLE_PATHS.filter(key => key in payload);
      await requestJson(pulse('profiles', selectedId), {
        method: 'PUT',
        json: { profile: payload, field_mask: { paths } },
      });
      await loadProfile(selectedId);
      setMessage('Profile saved.');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to save profile.');
    }
  }

  return (
    <>
      <section className="header">
        <p className="eyebrow">Sensor profile editor</p>
        <h1>{initialAdvanced ? 'Advanced profile editor' : 'Sensor profile editor'}</h1>
        <p>Inspect and edit telemetry fields, alert rules, and full JSON profile definitions.</p>
      </section>

      <div className="toolbar">
        <label htmlFor="editorProfile">Profile</label>
        <select
          id="editorProfile"
          value={selectedId}
          onChange={e => {
            setSelectedId(e.target.value);
            void loadProfile(e.target.value);
          }}
        >
          {profiles.map(p => (
            <option key={p.ids.profile_id} value={p.ids.profile_id}>
              {p.profile_name}
            </option>
          ))}
        </select>
        <button type="button" className="secondary" onClick={() => void validate()} disabled={!record}>
          Validate
        </button>
        <button className="primary" type="button" onClick={() => void save()} disabled={!record || Boolean(record.is_system)}>
          Save profile
        </button>
        <Link className="btn secondary" href="/sensor-profile-manager">
          Back to profiles
        </Link>
      </div>

      <p id="editorMessage" role="status">
        {message}
      </p>

      <div className="tab-bar" role="tablist">
        <button type="button" className="tab-btn" role="tab" aria-selected={tab === 'general'} onClick={() => switchTab('general')}>
          General
        </button>
        <button type="button" className="tab-btn" role="tab" aria-selected={tab === 'fields'} onClick={() => switchTab('fields')}>
          Fields &amp; rules
        </button>
        <button
          type="button"
          id="advancedTab"
          className="tab-btn"
          role="tab"
          aria-selected={tab === 'advanced'}
          onClick={() => switchTab('advanced')}
        >
          Advanced JSON
        </button>
      </div>

      {record && tab === 'general' && (
        <div className="card">
          <div className="form-grid">
            <label className="form-field">
              Profile name
              <input
                id="profileName"
                value={record.profile_name || ''}
                onChange={e => setRecord({ ...record, profile_name: e.target.value })}
              />
            </label>
            <label className="form-field">
              Profile code
              <input id="profileCode" value={record.profile_code || ''} readOnly />
            </label>
            <label className="form-field">
              Node type
              <input
                id="profileNodeType"
                value={record.node_type || ''}
                onChange={e => setRecord({ ...record, node_type: e.target.value })}
              />
            </label>
            <label className="form-field">
              Uplink interval (seconds)
              <input
                id="profileInterval"
                type="number"
                value={record.uplink_interval_seconds ?? 60}
                onChange={e => setRecord({ ...record, uplink_interval_seconds: Number(e.target.value) })}
              />
            </label>
            <label className="form-field">
              FPort
              <input
                id="profilePort"
                type="number"
                value={record.f_port ?? 1}
                onChange={e => setRecord({ ...record, f_port: Number(e.target.value) })}
              />
            </label>
            <label className="form-field">
              Status
              <select
                id="profileStatus"
                value={record.status || 'draft'}
                onChange={e => setRecord({ ...record, status: e.target.value })}
              >
                <option value="draft">draft</option>
                <option value="active">active</option>
                <option value="deprecated">deprecated</option>
                <option value="archived">archived</option>
              </select>
            </label>
          </div>
          <label className="form-field" style={{ marginTop: 12 }}>
            Description
            <textarea
              id="profileDescription"
              rows={3}
              value={record.description || ''}
              onChange={e => setRecord({ ...record, description: e.target.value })}
            />
          </label>
        </div>
      )}

      {record && tab === 'fields' && (
        <div className="card">
          <h2>Telemetry fields</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Label</th>
                  <th>Type</th>
                  <th>Unit</th>
                </tr>
              </thead>
              <tbody id="fieldRows">
                {(record.fields || []).map(f => (
                  <tr key={f.field_key}>
                    <td>{f.field_key}</td>
                    <td>{f.label}</td>
                    <td>{f.data_type}</td>
                    <td>{f.unit || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h2 style={{ marginTop: 24 }}>Alert rules</h2>
          <div id="ruleList">
            {(record.rules || []).length ? (
              record.rules!.map((r, idx) => {
                const target =
                  r.threshold_value != null && r.threshold_value_2 != null
                    ? `${r.threshold_value} .. ${r.threshold_value_2}`
                    : String(r.threshold_value ?? r.expected_boolean ?? r.expected_text ?? '');
                return (
                  <p key={r.rule_code || idx}>
                    <span className="pill">{r.severity}</span> {r.rule_name || r.rule_code} · {r.field_key} {r.operator}{' '}
                    {target}
                  </p>
                );
              })
            ) : (
              <p>No alert rules configured.</p>
            )}
          </div>
        </div>
      )}

      {record && tab === 'advanced' && (
        <div className="card" id="profileAdvanced">
          <h2>Raw JSON definition</h2>
          <textarea
            id="profileDefinition"
            rows={24}
            style={{ width: '100%', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 13 }}
            value={rawJson}
            onChange={e => setRawJson(e.target.value)}
          />
        </div>
      )}
    </>
  );
}
