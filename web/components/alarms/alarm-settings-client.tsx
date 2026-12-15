'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { ApiError, pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { listSiteDevices } from '@/components/premises/data';

type AlarmRecipient = {
  id: string;
  email: string;
  enabled: boolean;
};

type AlarmTemplate = {
  subject_template: string;
  body_template: string;
};

type OverrideDeviceSummary = {
  device_id: string;
  label?: string | null;
  profile_code?: string | null;
  profile_name?: string | null;
  node_type?: string | null;
};

type RuleValues = {
  threshold_value?: number | null;
  threshold_value_2?: number | null;
  enabled?: number | boolean | null;
};

type RuleOverride = {
  threshold_value?: number | null;
  threshold_value_2?: number | null;
  enabled?: number | boolean | null;
  note?: string | null;
};

type DeviceOverrideRule = {
  rule_code: string;
  field_label: string;
  field_key?: string;
  operator: string;
  severity?: string | null;
  unit?: string | null;
  numeric: boolean;
  needs_second_threshold: boolean;
  defaults: RuleValues;
  effective: RuleValues;
  override: RuleOverride | null;
};

type StaleOverride = {
  rule_code: string;
  note?: string | null;
};

type DeviceOverridesDetail = {
  end_device_ids: { device_id: string };
  profile_ids?: { profile_id: string } | null;
  profile_name?: string | null;
  alarm_rules: DeviceOverrideRule[];
  stale_overrides: StaleOverride[];
};

type StatusMessage = { tone: 'good' | 'bad'; text: string } | null;

type RuleDraft = {
  threshold1: string;
  threshold2: string;
  enabled: '' | 'true' | 'false';
  note: string;
};

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const detail = (err.detail as { detail?: unknown } | null)?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string') {
      const msg = (detail as { message: string }).message.trim();
      if (msg) return msg;
    }
    if (err.message) return err.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function isEnabledTrue(val: number | boolean | null | undefined): boolean {
  return val === true || val === 1;
}

function isEnabledFalse(val: number | boolean | null | undefined): boolean {
  return val === false || val === 0;
}

function inheritPlaceholder(profileValue: number | null | undefined): string {
  if (profileValue === null || profileValue === undefined) {
    return 'Inherit (profile sets none)';
  }
  return `Inherit (${profileValue})`;
}

function formatRuleValue(rule: DeviceOverrideRule, side: RuleValues): string {
  const enabled = isEnabledTrue(side.enabled);
  if (!rule.numeric) {
    return enabled ? 'on' : 'muted';
  }
  const show = (v: number | null | undefined) => (v === null || v === undefined ? '—' : String(v));
  let text = rule.needs_second_threshold
    ? `${show(side.threshold_value)} .. ${show(side.threshold_value_2)}`
    : `${rule.operator} ${show(side.threshold_value)}`;
  if (rule.unit) {
    text += ` ${rule.unit}`;
  }
  if (!enabled) {
    text += ' (muted)';
  }
  return text;
}

function draftFromRule(rule: DeviceOverrideRule): RuleDraft {
  const ov = rule.override;
  let enabled: '' | 'true' | 'false' = '';
  if (ov && isEnabledTrue(ov.enabled)) enabled = 'true';
  else if (ov && isEnabledFalse(ov.enabled)) enabled = 'false';

  return {
    threshold1:
      ov && ov.threshold_value !== null && ov.threshold_value !== undefined ? String(ov.threshold_value) : '',
    threshold2:
      ov && ov.threshold_value_2 !== null && ov.threshold_value_2 !== undefined ? String(ov.threshold_value_2) : '',
    enabled,
    note: ov?.note || '',
  };
}

export default function AlarmSettingsClient() {
  const { siteId } = useSite();
  const [recipients, setRecipients] = useState<AlarmRecipient[]>([]);
  const [newEmail, setNewEmail] = useState('');
  const [subjectTemplate, setSubjectTemplate] = useState('');
  const [bodyTemplate, setBodyTemplate] = useState('');
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [settingsError, setSettingsError] = useState('');
  const [recipientStatus, setRecipientStatus] = useState<StatusMessage>(null);
  const [templateStatus, setTemplateStatus] = useState<StatusMessage>(null);
  const [savingRecipient, setSavingRecipient] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);

  const [devices, setDevices] = useState<OverrideDeviceSummary[]>([]);
  const [deviceSearch, setDeviceSearch] = useState('');
  const [loadingDevices, setLoadingDevices] = useState(true);
  const [devicesError, setDevicesError] = useState('');
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [deviceDetail, setDeviceDetail] = useState<DeviceOverridesDetail | null>(null);
  const [loadingRules, setLoadingRules] = useState(false);
  const [rulesError, setRulesError] = useState('');
  const [staleStatus, setStaleStatus] = useState<StatusMessage>(null);
  const [ruleDrafts, setRuleDrafts] = useState<Record<string, RuleDraft>>({});
  const [ruleStatuses, setRuleStatuses] = useState<Record<string, StatusMessage>>({});
  const [savingRuleCode, setSavingRuleCode] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setLoadingSettings(true);
    setSettingsError('');
    try {
      const [recData, tmplData] = await Promise.all([
        requestJson<{ alarm_recipients?: AlarmRecipient[] }>(pulse('alarm_recipients')),
        requestJson<AlarmTemplate>(pulse('alarm_email_template')),
      ]);
      setRecipients(Array.isArray(recData.alarm_recipients) ? recData.alarm_recipients : []);
      if (tmplData) {
        setSubjectTemplate(tmplData.subject_template || '');
        setBodyTemplate(tmplData.body_template || '');
      }
    } catch (err) {
      setSettingsError(getErrorMessage(err, 'Failed to load alarm settings.'));
    } finally {
      setLoadingSettings(false);
    }
  }, []);

  const loadDevices = useCallback(async (silent = false) => {
    if (!siteId) {
      setDevices([]);
      if (!silent) setLoadingDevices(false);
      return;
    }
    if (!silent) {
      setLoadingDevices(true);
      setDevicesError('');
    }
    try {
      const list = await listSiteDevices(siteId, 'dashboard');
      setDevices(list.map(d => ({
        device_id: d.device_id,
        label: d.label,
        profile_code: d.profile_code,
        profile_name: d.profile_name,
        node_type: d.node_type,
      })));
    } catch (err) {
      if (!silent) {
        setDevicesError(getErrorMessage(err, 'Failed to load devices.'));
      }
    } finally {
      if (!silent) {
        setLoadingDevices(false);
      }
    }
  }, [siteId]);

  const loadDeviceRules = useCallback(async (deviceId: string) => {
    if (!siteId) return;
    setLoadingRules(true);
    setRulesError('');
    setStaleStatus(null);
    setRuleStatuses({});
    try {
      const detail = await requestJson<DeviceOverridesDetail>(
        pulse('applications', siteId, 'devices', deviceId, 'alarm_rules'),
      );
      setDeviceDetail(detail);
      const nextDrafts: Record<string, RuleDraft> = {};
      for (const rule of detail.alarm_rules || []) {
        nextDrafts[rule.rule_code] = draftFromRule(rule);
      }
      setRuleDrafts(nextDrafts);
    } catch (err) {
      setDeviceDetail(null);
      setRulesError(getErrorMessage(err, 'Failed to load device rules.'));
    } finally {
      setLoadingRules(false);
    }
  }, [siteId]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    setSelectedDeviceId(null);
    setDeviceDetail(null);
    void loadDevices();
  }, [loadDevices]);

  const filteredDevices = useMemo(() => {
    const q = deviceSearch.trim().toLowerCase();
    if (!q) return devices;
    return devices.filter(d =>
      [d.label, d.device_id, d.profile_name, d.profile_code]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [devices, deviceSearch]);

  async function handleAddRecipient(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecipientStatus(null);
    const email = newEmail.trim();
    if (!email) {
      setRecipientStatus({ tone: 'bad', text: 'Recipient email is required.' });
      return;
    }
    setSavingRecipient(true);
    try {
      await requestJson(pulse('alarm_recipients'), {
        method: 'POST',
        json: { alarm_recipient: { email } },
      });
      setNewEmail('');
      setRecipientStatus({ tone: 'good', text: 'Recipient added successfully.' });
      await loadSettings();
    } catch (err) {
      setRecipientStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to add recipient.') });
    } finally {
      setSavingRecipient(false);
    }
  }

  async function handleToggleRecipient(id: string, enabled: boolean) {
    setRecipientStatus(null);
    try {
      await requestJson(pulse('alarm_recipients', id), {
        method: 'PUT',
        json: { alarm_recipient: { enabled }, field_mask: { paths: ['enabled'] } },
      });
      setRecipients(prev => prev.map(r => (r.id === id ? { ...r, enabled } : r)));
      setRecipientStatus({ tone: 'good', text: 'Recipient status updated.' });
    } catch (err) {
      setRecipientStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to update recipient.') });
      await loadSettings();
    }
  }

  async function handleDeleteRecipient(id: string) {
    setRecipientStatus(null);
    if (!window.confirm('Delete this recipient?')) return;
    try {
      await requestJson(pulse('alarm_recipients', id), { method: 'DELETE' });
      setRecipientStatus({ tone: 'good', text: 'Recipient deleted.' });
      await loadSettings();
    } catch (err) {
      setRecipientStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to delete recipient.') });
    }
  }

  async function handleSaveTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTemplateStatus(null);
    const subject = subjectTemplate.trim();
    const body = bodyTemplate.trim();
    if (!subject || !body) {
      setTemplateStatus({ tone: 'bad', text: 'Subject and body template are required.' });
      return;
    }
    setSavingTemplate(true);
    try {
      await requestJson(pulse('alarm_email_template'), {
        method: 'PUT',
        json: {
          alarm_email_template: {
            subject_template: subject,
            body_template: body,
          },
        },
      });
      setTemplateStatus({ tone: 'good', text: 'Template updated successfully.' });
    } catch (err) {
      setTemplateStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to save template.') });
    } finally {
      setSavingTemplate(false);
    }
  }

  function handleSelectDevice(deviceId: string) {
    setSelectedDeviceId(deviceId);
    void loadDeviceRules(deviceId);
  }

  function updateRuleDraft(ruleCode: string, patch: Partial<RuleDraft>) {
    setRuleDrafts(prev => ({
      ...prev,
      [ruleCode]: {
        ...(prev[ruleCode] || { threshold1: '', threshold2: '', enabled: '', note: '' }),
        ...patch,
      },
    }));
  }

  async function handleSaveOverride(deviceId: string, rule: DeviceOverrideRule) {
    const draft = ruleDrafts[rule.rule_code] || draftFromRule(rule);
    setRuleStatuses(prev => ({ ...prev, [rule.rule_code]: null }));

    const body: {
      threshold_value: number | null;
      threshold_value_2: number | null;
      enabled: boolean | null;
      note: string | null;
    } = {
      threshold_value: null,
      threshold_value_2: null,
      enabled: draft.enabled === '' ? null : draft.enabled === 'true',
      note: draft.note.trim() ? draft.note.trim() : null,
    };

    if (rule.numeric) {
      const raw1 = draft.threshold1.trim();
      if (raw1 !== '') {
        const n1 = Number(raw1);
        if (!Number.isFinite(n1)) {
          setRuleStatuses(prev => ({
            ...prev,
            [rule.rule_code]: { tone: 'bad', text: 'Threshold must be a number.' },
          }));
          return;
        }
        body.threshold_value = n1;
      }

      if (rule.needs_second_threshold) {
        const raw2 = draft.threshold2.trim();
        if (raw2 !== '') {
          const n2 = Number(raw2);
          if (!Number.isFinite(n2)) {
            setRuleStatuses(prev => ({
              ...prev,
              [rule.rule_code]: { tone: 'bad', text: 'Second threshold must be a number.' },
            }));
            return;
          }
          body.threshold_value_2 = n2;
        }
        if ((body.threshold_value === null) !== (body.threshold_value_2 === null)) {
          setRuleStatuses(prev => ({
            ...prev,
            [rule.rule_code]: {
              tone: 'bad',
              text: 'Set both thresholds, or leave both blank to inherit.',
            },
          }));
          return;
        }
      }
    }

    if (!siteId) return;
    setSavingRuleCode(rule.rule_code);
    try {
      const updated = await requestJson<DeviceOverrideRule>(
        pulse('applications', siteId, 'devices', deviceId, 'alarm_rules', rule.rule_code),
        {
          method: 'PUT',
          json: { alarm_rule: body },
        },
      );
      setDeviceDetail(prev =>
        prev
          ? {
              ...prev,
              alarm_rules: prev.alarm_rules.map(r => (r.rule_code === updated.rule_code ? updated : r)),
            }
          : prev,
      );
      setRuleDrafts(prev => ({ ...prev, [updated.rule_code]: draftFromRule(updated) }));
      setRuleStatuses(prev => ({
        ...prev,
        [updated.rule_code]: { tone: 'good', text: 'Saved.' },
      }));
    } catch (err) {
      setRuleStatuses(prev => ({
        ...prev,
        [rule.rule_code]: { tone: 'bad', text: getErrorMessage(err, 'Failed to save override.') },
      }));
    } finally {
      setSavingRuleCode(null);
    }
  }

  async function handleRevertOverride(deviceId: string, rule: DeviceOverrideRule) {
    if (!siteId) return;
    if (!window.confirm(`Revert ${rule.rule_code} to the profile default?`)) return;
    setRuleStatuses(prev => ({ ...prev, [rule.rule_code]: null }));
    setSavingRuleCode(rule.rule_code);
    try {
      await requestJson(
        pulse('applications', siteId, 'devices', deviceId, 'alarm_rules', rule.rule_code),
        { method: 'DELETE' },
      );
      await loadDeviceRules(deviceId);
      setRuleStatuses(prev => ({
        ...prev,
        [rule.rule_code]: { tone: 'good', text: 'Reverted to profile default.' },
      }));
    } catch (err) {
      setRuleStatuses(prev => ({
        ...prev,
        [rule.rule_code]: { tone: 'bad', text: getErrorMessage(err, 'Failed to revert override.') },
      }));
    } finally {
      setSavingRuleCode(null);
    }
  }

  async function handleRemoveStaleOverride(deviceId: string, ruleCode: string) {
    if (!siteId) return;
    setStaleStatus(null);
    try {
      await requestJson(
        pulse('applications', siteId, 'devices', deviceId, 'alarm_rules', ruleCode),
        { method: 'DELETE' },
      );
      setDeviceDetail(prev =>
        prev
          ? {
              ...prev,
              stale_overrides: prev.stale_overrides.filter(item => item.rule_code !== ruleCode),
            }
          : prev,
      );
    } catch (err) {
      setStaleStatus({
        tone: 'bad',
        text: getErrorMessage(err, 'Failed to remove stale override.'),
      });
    }
  }

  return (
    <>
      <section className="header">
        <p className="eyebrow">Operations &amp; alerts</p>
        <h1>Alarm settings</h1>
        <p>
          Manage alarm email recipients, customize notification templates, and configure per-device
          threshold overrides.
        </p>
      </section>

      <div className="toolbar">
        <Link className="btn secondary" href="/admin/alarms">
          ← Alarm History
        </Link>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            void loadSettings();
            void loadDevices();
            if (selectedDeviceId) void loadDeviceRules(selectedDeviceId);
          }}
        >
          Refresh all
        </button>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 20,
          alignItems: 'start',
          marginBottom: 22,
        }}
      >
        <div className="card">
          <h2>Recipients</h2>
          <p>Add, toggle, or remove emails that receive alarm notifications.</p>

          {loadingSettings ? (
            <div className="empty-state">Loading recipients…</div>
          ) : settingsError ? (
            <div className="status bad">
              {settingsError}
            </div>
          ) : recipients.length === 0 ? (
            <div className="empty-state">No recipients added yet.</div>
          ) : (
            <div style={{ display: 'grid', gap: 10, marginBottom: 16 }}>
              {recipients.map(r => (
                <div
                  key={r.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '10px 14px',
                    borderRadius: 10,
                    border: '1px solid var(--line)',
                    background: 'var(--gray-10)',
                  }}
                >
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      margin: 0,
                      minWidth: 0,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isEnabledTrue(r.enabled)}
                      onChange={e => void handleToggleRecipient(r.id, e.target.checked)}
                    />
                    <strong style={{ wordBreak: 'break-all' }}>{r.email}</strong>
                  </label>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => void handleDeleteRecipient(r.id)}
                  >
                    Delete
                  </button>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleAddRecipient} style={{ display: 'grid', gap: 10 }}>
            <div className="form-field">
              <label htmlFor="newEmail">Add Recipient Email</label>
              <input
                id="newEmail"
                type="email"
                placeholder="example@company.com"
                value={newEmail}
                onChange={e => setNewEmail(e.target.value)}
              />
            </div>
            <button type="submit" className="success" disabled={savingRecipient}>
              {savingRecipient ? 'Adding…' : 'Add Recipient'}
            </button>
          </form>

          {recipientStatus && (
            <div
              role="status"
              className={`status ${recipientStatus.tone}`}
              style={{ marginTop: 12 }}
            >
              {recipientStatus.text}
            </div>
          )}
        </div>

        <div className="card">
          <h2>Email Template</h2>
          <p>Customize the subject and body used for alarm notification emails.</p>

          <form onSubmit={handleSaveTemplate} style={{ display: 'grid', gap: 12 }}>
            <div className="form-field">
              <label htmlFor="subjectTemplate">Subject Template</label>
              <input
                id="subjectTemplate"
                type="text"
                value={subjectTemplate}
                onChange={e => setSubjectTemplate(e.target.value)}
                placeholder="Building alarm: {device_id}"
              />
            </div>

            <div className="form-field">
              <label htmlFor="bodyTemplate">Body Template</label>
              <textarea
                id="bodyTemplate"
                rows={10}
                value={bodyTemplate}
                onChange={e => setBodyTemplate(e.target.value)}
                style={{ fontFamily: 'Consolas, monospace' }}
              />
            </div>

            <button className="primary" type="submit" disabled={savingTemplate}>
              {savingTemplate ? 'Saving…' : 'Save Template'}
            </button>
          </form>

          {templateStatus && (
            <div
              role="status"
              className={`status ${templateStatus.tone}`}
              style={{ marginTop: 12 }}
            >
              {templateStatus.text}
            </div>
          )}

          <div
            className="readonly-box"
            style={{
              marginTop: 14,
              padding: 12,
              borderRadius: 10,
              border: '1px solid var(--line)',
              fontSize: 13,
            }}
          >
            <strong>Available variables:</strong>
            <div style={{ marginTop: 4 }}>
              <code>{'{device_id}'}</code>, <code>{'{node_type}'}</code>,{' '}
              <code>{'{site}'}</code>, <code>{'{building}'}</code>, <code>{'{floor}'}</code>, <code>{'{zone}'}</code>, <code>{'{asset}'}</code>,{' '}
              <code>{'{alarms}'}</code>, <code>{'{telemetry}'}</code>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>Per-Device Alarm Thresholds</h2>
        <p>
          Alarm rules normally come from a device&apos;s sensor profile, so every device on that
          profile trips at the same value. Override a trip point or mute a rule for one device
          only — anything left blank keeps following the profile.
        </p>

        <div className="form-field" style={{ maxWidth: 360, marginBottom: 14 }}>
          <label htmlFor="overrideDeviceSearch">Filter devices</label>
          <input
            id="overrideDeviceSearch"
            type="search"
            placeholder="Search by label, device ID, profile, zone..."
            value={deviceSearch}
            onChange={e => setDeviceSearch(e.target.value)}
          />
        </div>

        {loadingDevices ? (
          <div className="empty-state">Loading devices…</div>
        ) : devicesError ? (
          <div className="status bad">
            {devicesError}
          </div>
        ) : filteredDevices.length === 0 ? (
          <div className="empty-state">No devices found.</div>
        ) : (
          <div style={{ display: 'grid', gap: 10, marginBottom: 20 }}>
            {filteredDevices.map(d => {
              const isSelected = d.device_id === selectedDeviceId;
              return (
                <button
                  key={d.device_id}
                  type="button"
                  className="secondary"
                  onClick={() => handleSelectDevice(d.device_id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    textAlign: 'left',
                    width: '100%',
                    borderColor: isSelected ? 'var(--blue)' : undefined,
                    boxShadow: isSelected ? '0 0 0 2px rgba(37, 99, 235, 0.2)' : undefined,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, color: 'var(--ink)' }}>
                      {d.label || d.device_id}
                    </div>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {d.device_id}
                      {d.profile_code
                        ? ` · ${d.profile_name || d.profile_code} (${d.profile_code})`
                        : ' · no profile assigned'}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {!selectedDeviceId ? (
          <div className="empty-state">Select a device above to view its alarm rules.</div>
        ) : loadingRules ? (
          <div className="empty-state">Loading rules…</div>
        ) : rulesError ? (
          <div className="status bad">
            {rulesError}
          </div>
        ) : deviceDetail ? (
          <div>
            {deviceDetail.stale_overrides && deviceDetail.stale_overrides.length > 0 && (
              <div
                className="warning"
                style={{
                  padding: 14,
                  borderRadius: 10,
                  border: '1px solid',
                  marginBottom: 16,
                }}
              >
                <strong>
                  {deviceDetail.stale_overrides.length} leftover override(s)
                </strong>{' '}
                no longer match this device&apos;s current profile and have no effect.
                <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                  {deviceDetail.stale_overrides.map(item => (
                    <div
                      key={item.rule_code}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                      }}
                    >
                      <span>
                        <code>{item.rule_code}</code>{item.note ? ` — ${item.note}` : ''}
                      </span>
                      <button
                        type="button"
                        className="danger"
                        onClick={() =>
                          void handleRemoveStaleOverride(deviceDetail.end_device_ids.device_id, item.rule_code)
                        }
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
                {staleStatus && (
                  <div
                    role="status"
                    className={`status ${staleStatus.tone}`}
                    style={{ marginTop: 10 }}
                  >
                    {staleStatus.text}
                  </div>
                )}
              </div>
            )}

            {!deviceDetail.profile_ids ? (
              <div className="empty-state">
                {deviceDetail.end_device_ids.device_id} has no sensor profile assigned, so
                there are no alarm rules to override.
              </div>
            ) : !deviceDetail.alarm_rules || deviceDetail.alarm_rules.length === 0 ? (
              <div className="empty-state">
                The assigned profile ({deviceDetail.profile_name || deviceDetail.profile_ids.profile_id})
                defines no alarm rules yet.
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 14 }}>
                {deviceDetail.alarm_rules.map(rule => {
                  const draft = ruleDrafts[rule.rule_code] || draftFromRule(rule);
                  const status = ruleStatuses[rule.rule_code] || null;
                  const isBusy = savingRuleCode === rule.rule_code;
                  const overridden = !!rule.override;

                  return (
                    <div
                      key={rule.rule_code}
                      style={{
                        padding: 16,
                        borderRadius: 12,
                        border: overridden ? '2px solid #f59e0b' : '1px solid var(--line)',
                        background: 'var(--gray-10)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'flex-start',
                          gap: 10,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div>
                          <strong>
                            {rule.field_label}{' '}
                            <span className="muted">({rule.rule_code})</span>
                          </strong>
                          <div className="muted" style={{ fontSize: 13 }}>
                            {rule.operator} · severity: {rule.severity || '—'}
                          </div>
                        </div>
                        <span className={`status-pill ${overridden ? 'warn' : ''}`}>
                          {overridden ? 'Overridden' : 'Inherited'}
                        </span>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          gap: 24,
                          flexWrap: 'wrap',
                          margin: '10px 0 14px',
                          fontSize: 13,
                        }}
                      >
                        <div>
                          <span className="muted">Profile default: </span>
                          <strong>{formatRuleValue(rule, rule.defaults)}</strong>
                        </div>
                        <div>
                          <span className="muted">Effective now: </span>
                          <strong>{formatRuleValue(rule, rule.effective)}</strong>
                        </div>
                      </div>

                      <div className="form-grid" style={{ marginBottom: 12 }}>
                        {rule.numeric && (
                          <div className="form-field">
                            <label>
                              {rule.needs_second_threshold ? 'Threshold (low)' : 'Threshold'}
                            </label>
                            <input
                              type="number"
                              step="any"
                              placeholder={inheritPlaceholder(rule.defaults.threshold_value)}
                              value={draft.threshold1}
                              onChange={e =>
                                updateRuleDraft(rule.rule_code, { threshold1: e.target.value })
                              }
                            />
                          </div>
                        )}

                        {rule.numeric && rule.needs_second_threshold && (
                          <div className="form-field">
                            <label>Threshold (high)</label>
                            <input
                              type="number"
                              step="any"
                              placeholder={inheritPlaceholder(rule.defaults.threshold_value_2)}
                              value={draft.threshold2}
                              onChange={e =>
                                updateRuleDraft(rule.rule_code, { threshold2: e.target.value })
                              }
                            />
                          </div>
                        )}

                        <div className="form-field">
                          <label>Enabled</label>
                          <select
                            value={draft.enabled}
                            onChange={e =>
                              updateRuleDraft(rule.rule_code, {
                                enabled: e.target.value as '' | 'true' | 'false',
                              })
                            }
                          >
                            <option value="">Inherit from profile</option>
                            <option value="true">Force on</option>
                            <option value="false">Muted</option>
                          </select>
                        </div>

                        <div className="form-field">
                          <label>Note (optional)</label>
                          <input
                            type="text"
                            maxLength={200}
                            placeholder="Reason for this override"
                            value={draft.note}
                            onChange={e =>
                              updateRuleDraft(rule.rule_code, { note: e.target.value })
                            }
                          />
                        </div>
                      </div>

                      {status && (
                        <div
                          role="status"
                          className={`status ${status.tone}`}
                          style={{ marginBottom: 12 }}
                        >
                          {status.text}
                        </div>
                      )}

                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="success"
                          disabled={isBusy}
                          onClick={() => void handleSaveOverride(deviceDetail.end_device_ids.device_id, rule)}
                        >
                          {isBusy ? 'Saving…' : 'Save'}
                        </button>
                        {overridden && (
                          <button
                            type="button"
                            className="danger"
                            disabled={isBusy}
                            onClick={() => void handleRevertOverride(deviceDetail.end_device_ids.device_id, rule)}
                          >
                            Revert to profile
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}
