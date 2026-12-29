'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';

type AlarmRecipient = {
  id: string;
  email: string;
  enabled: boolean;
};

type EmailConfigStatus = {
  enabled: boolean;
  configured: boolean;
  smtp_server: string;
  smtp_port: number;
  from: string | null;
  fallback_recipients: string[];
};

type AlarmTemplate = {
  subject_template: string;
  body_template: string;
  email_status?: EmailConfigStatus;
};

type StatusMessage = { tone: 'good' | 'bad'; text: string } | null;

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

export default function AlarmEmailClient() {
  const { siteId } = useSite();

  const [recipients, setRecipients] = useState<AlarmRecipient[]>([]);
  const [emailStatus, setEmailStatus] = useState<EmailConfigStatus | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [subjectTemplate, setSubjectTemplate] = useState('');
  const [bodyTemplate, setBodyTemplate] = useState('');
  const [testRecipient, setTestRecipient] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [recipientStatus, setRecipientStatus] = useState<StatusMessage>(null);
  const [templateStatus, setTemplateStatus] = useState<StatusMessage>(null);
  const [testStatus, setTestStatus] = useState<StatusMessage>(null);
  const [savingRecipient, setSavingRecipient] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [recData, tmplData] = await Promise.all([
        requestJson<{ alarm_recipients?: AlarmRecipient[]; email_status?: EmailConfigStatus }>(pulse('alarm_recipients')),
        requestJson<AlarmTemplate>(pulse('alarm_email_template')),
      ]);
      setRecipients(Array.isArray(recData.alarm_recipients) ? recData.alarm_recipients : []);
      setEmailStatus(recData.email_status || tmplData.email_status || null);
      if (tmplData) {
        setSubjectTemplate(tmplData.subject_template || '');
        setBodyTemplate(tmplData.body_template || '');
      }
    } catch (err) {
      setLoadError(getErrorMessage(err, 'Failed to load email alert settings.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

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
      setRecipientStatus({ tone: 'good', text: 'Recipient added.' });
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
      setRecipientStatus({ tone: 'good', text: 'Recipient updated.' });
    } catch (err) {
      setRecipientStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to update recipient.') });
      await loadSettings();
    }
  }

  async function handleDeleteRecipient(id: string, email: string) {
    if (!window.confirm(`Remove ${email} from alert email recipients?`)) return;
    setRecipientStatus(null);
    try {
      await requestJson(pulse('alarm_recipients', id), { method: 'DELETE' });
      setRecipients(prev => prev.filter(r => r.id !== id));
      setRecipientStatus({ tone: 'good', text: 'Recipient removed.' });
    } catch (err) {
      setRecipientStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to remove recipient.') });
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
      setTemplateStatus({ tone: 'good', text: 'Email template saved.' });
    } catch (err) {
      setTemplateStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to save template.') });
    } finally {
      setSavingTemplate(false);
    }
  }

  async function handleSendTestEmail() {
    setTestStatus(null);
    setSendingTest(true);
    try {
      const result = await requestJson<{ sent_to: string[]; subject: string }>(pulse('alarm_email', 'test'), {
        method: 'POST',
        json: {
          ...(siteId ? { application_id: siteId } : {}),
          ...(testRecipient.trim() ? { to: testRecipient.trim() } : {}),
        },
      });
      setTestStatus({ tone: 'good', text: `Test email sent to ${result.sent_to.join(', ')}.` });
    } catch (err) {
      setTestStatus({ tone: 'bad', text: getErrorMessage(err, 'Failed to send test email.') });
    } finally {
      setSendingTest(false);
    }
  }

  return (
    <>
      <div className="toolbar">
        <button type="button" className="secondary" onClick={() => void loadSettings()}>
          Refresh
        </button>
      </div>

      {emailStatus && (
        <div
          className="card"
          style={{
            marginBottom: 20,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div>
            <strong>Email alert delivery</strong>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
              SMTP: <code>{emailStatus.smtp_server}:{emailStatus.smtp_port}</code>
              {emailStatus.from ? (
                <>
                  {' · '}From: <code>{emailStatus.from}</code>
                </>
              ) : (
                ' · Sender not configured (set ALERT_EMAIL_FROM and ALERT_EMAIL_PASSWORD in web/.env.local)'
              )}
              {emailStatus.fallback_recipients.length > 0 && (
                <>
                  {' · '}Env recipients: <code>{emailStatus.fallback_recipients.join(', ')}</code>
                </>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span className={`status-pill ${emailStatus.configured ? 'online' : 'bad'}`}>
              {emailStatus.configured ? 'SMTP configured' : 'SMTP not configured'}
            </span>
            <span className={`status-pill ${emailStatus.enabled ? 'online' : 'warn'}`}>
              {emailStatus.enabled ? 'Auto-mail enabled' : 'Auto-mail disabled'}
            </span>
          </div>
        </div>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 20,
          alignItems: 'start',
        }}
      >
        <div className="card">
          <h2>Email Recipients</h2>
          <p>Add, toggle, or remove addresses that receive alert notifications.</p>

          {loading ? (
            <div className="empty-state">Loading recipients…</div>
          ) : loadError ? (
            <div className="status bad">{loadError}</div>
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
                    onClick={() => void handleDeleteRecipient(r.id, r.email)}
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
                placeholder="alerts@company.com"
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

          <div
            style={{
              marginTop: 18,
              paddingTop: 16,
              borderTop: '1px solid var(--line)',
              display: 'grid',
              gap: 10,
            }}
          >
            <div className="form-field">
              <label htmlFor="testRecipient">Send Test Email (optional override address)</label>
              <input
                id="testRecipient"
                type="email"
                placeholder="Leave blank to send to all enabled recipients"
                value={testRecipient}
                onChange={e => setTestRecipient(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="secondary"
              disabled={sendingTest}
              onClick={() => void handleSendTestEmail()}
            >
              {sendingTest ? 'Sending test email…' : 'Send Test Email'}
            </button>
            {testStatus && (
              <div role="status" className={`status ${testStatus.tone}`}>
                {testStatus.text}
              </div>
            )}
          </div>
        </div>

        <div className="card">
          <h2>Email Template</h2>
          <p>Customize the subject and body used for automatic and manual alert emails.</p>

          <form onSubmit={handleSaveTemplate} style={{ display: 'grid', gap: 12 }}>
            <div className="form-field">
              <label htmlFor="subjectTemplate">Subject Template</label>
              <input
                id="subjectTemplate"
                type="text"
                value={subjectTemplate}
                onChange={e => setSubjectTemplate(e.target.value)}
                placeholder="Building alert [{severity}]: {device_id}"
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
              <code>{'{device_id}'}</code>, <code>{'{node_type}'}</code>, <code>{'{severity}'}</code>,{' '}
              <code>{'{site}'}</code>, <code>{'{building}'}</code>, <code>{'{floor}'}</code>,{' '}
              <code>{'{zone}'}</code>, <code>{'{asset}'}</code>, <code>{'{alarms}'}</code>,{' '}
              <code>{'{telemetry}'}</code>, <code>{'{timestamp}'}</code>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
