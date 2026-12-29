'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { usePulseEvents } from '@/lib/use-events';
import { ConnectionBanner, EmptyState, ErrorState, LoadingState } from '@/components/ui/pulse-inventory';
import AlarmEmailClient from './alarm-email-client';
import AlarmSettingsClient from './alarm-settings-client';

type AlarmRecord = {
  id: string;
  created_at?: string | null;
  end_device_ids: { device_id: string; application_ids: { application_id: string } };
  node_type?: string | null;
  place?: { building?: string | null; floor?: string | null; zone?: string | null } | null;
  alarm_type?: string | null;
  alarm_message?: string | null;
  rule_code?: string | null;
  severity?: string | null;
  acknowledged_by?: string | null;
  acknowledged_at?: string | null;
  resolved_by?: string | null;
  resolved_at?: string | null;
  telemetry?: Record<string, unknown> | null;
};

type AlarmStatus = 'active' | 'acknowledged' | 'resolved';

function getAlarmStatus(alarm: AlarmRecord): AlarmStatus {
  if (alarm.resolved_at) return 'resolved';
  if (alarm.acknowledged_at) return 'acknowledged';
  return 'active';
}

function severityPillClass(severity?: string | null): string {
  const value = (severity || '').toLowerCase();
  if (value === 'critical' || value === 'high' || value === 'error') return 'status-pill bad';
  if (value === 'warning' || value === 'warn' || value === 'medium') return 'status-pill warn';
  if (value === 'low' || value === 'info') return 'status-pill info';
  return 'status-pill';
}

export default function AdminAlarmsClient() {
  const { siteId } = useSite();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const tabParam = params.get('tab');
  const tab: 'history' | 'settings' | 'email' =
    tabParam === 'settings' ? 'settings' : tabParam === 'email' ? 'email' : 'history';

  const setTab = useCallback(
    (next: 'history' | 'settings' | 'email') => {
      const query = new URLSearchParams(params.toString());
      if (next === 'history') query.delete('tab');
      else query.set('tab', next);
      const qs = query.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, params],
  );

  const [statusFilter, setStatusFilter] = useState<string>('');
  const [severityFilter, setSeverityFilter] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [limit, setLimit] = useState<number>(250);
  const [alarms, setAlarms] = useState<AlarmRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>('');
  const [feedback, setFeedback] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAlarms = useCallback(async (status: string) => {
    if (!siteId) {
      setAlarms([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const base = pulse('applications', siteId, 'alarms');
      const url = status ? `${base}?status=${encodeURIComponent(status)}` : base;
      const data = await requestJson<{ alarms?: AlarmRecord[] }>(url);
      setAlarms(Array.isArray(data.alarms) ? data.alarms : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load alerts.');
    } finally {
      setLoading(false);
    }
  }, [siteId]);

  useEffect(() => {
    void loadAlarms(statusFilter);
  }, [loadAlarms, statusFilter]);

  usePulseEvents(siteId ? [siteId] : [], event => {
    if (event.name.startsWith('pulse.alarm.')) void loadAlarms(statusFilter);
  });

  const counts = useMemo(() => {
    let active = 0;
    let acknowledged = 0;
    let resolved = 0;
    for (const alarm of alarms) {
      const st = getAlarmStatus(alarm);
      if (st === 'active') active += 1;
      else if (st === 'acknowledged') acknowledged += 1;
      else resolved += 1;
    }
    return { total: alarms.length, active, acknowledged, resolved };
  }, [alarms]);

  const severities = useMemo(() => {
    const set = new Set<string>();
    for (const alarm of alarms) {
      if (alarm.severity) set.add(alarm.severity.toLowerCase());
    }
    return Array.from(set).sort();
  }, [alarms]);

  const filteredAlarms = useMemo(() => {
    const q = search.trim().toLowerCase();
    return alarms
      .filter(alarm => {
        if (severityFilter && (alarm.severity || '').toLowerCase() !== severityFilter) {
          return false;
        }
        if (!q) return true;
        const haystack = [
          alarm.alarm_message,
          alarm.alarm_type,
          alarm.rule_code,
          alarm.end_device_ids.device_id,
          alarm.node_type,
          alarm.place?.building,
          alarm.place?.floor,
          alarm.place?.zone,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
      .slice(0, limit);
  }, [alarms, severityFilter, search, limit]);

  const exportHref = useMemo(() => {
    if (!siteId) return '#';
    const params = new URLSearchParams({ format: 'csv', limit: String(Math.max(limit, 5000)) });
    if (statusFilter) params.set('status', statusFilter);
    if (severityFilter) params.set('severity', severityFilter);
    if (search.trim()) params.set('search', search.trim());
    return `${pulse('applications', siteId, 'alarms')}?${params.toString()}`;
  }, [siteId, statusFilter, severityFilter, search, limit]);

  async function handleAcknowledge(id: string) {
    if (!siteId) return;
    setBusyId(id);
    setFeedback(null);
    try {
      await requestJson(pulse('applications', siteId, 'alarms', id, 'acknowledge'), { method: 'POST', json: {} });
      setFeedback({ tone: 'good', text: 'Alert acknowledged.' });
      await loadAlarms(statusFilter);
    } catch (err) {
      setFeedback({
        tone: 'bad',
        text: err instanceof Error ? err.message : 'Failed to acknowledge alert.',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleResolve(id: string) {
    if (!siteId) return;
    setBusyId(id);
    setFeedback(null);
    try {
      await requestJson(pulse('applications', siteId, 'alarms', id, 'resolve'), { method: 'POST', json: {} });
      setFeedback({ tone: 'good', text: 'Alert resolved.' });
      await loadAlarms(statusFilter);
    } catch (err) {
      setFeedback({
        tone: 'bad',
        text: err instanceof Error ? err.message : 'Failed to resolve alert.',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleMailAlarm(id: string) {
    if (!siteId) return;
    setBusyId(id);
    setFeedback(null);
    try {
      const result = await requestJson<{ sent_to: string[]; subject: string }>(
        pulse('applications', siteId, 'alarms', id, 'mail'),
        { method: 'POST', json: {} },
      );
      setFeedback({ tone: 'good', text: `Alert emailed to ${result.sent_to.join(', ')}.` });
    } catch (err) {
      setFeedback({
        tone: 'bad',
        text: err instanceof Error ? err.message : 'Failed to email alert.',
      });
    } finally {
      setBusyId(null);
    }
  }

  function handleReset() {
    setStatusFilter('');
    setSeverityFilter('');
    setSearch('');
    setLimit(250);
  }

  return (
    <>
      <section className="header">
        <p className="eyebrow">Operations &amp; monitoring</p>
        <h1>Alerts</h1>
        <p>
          View active, acknowledged, and resolved alerts, configure per-device threshold overrides,
          and manage email notifications.
        </p>
      </section>

      <div className="tab-bar" role="tablist" aria-label="Alert sections">
        <button
          type="button"
          className="tab-btn"
          role="tab"
          aria-selected={tab === 'history'}
          onClick={() => setTab('history')}
        >
          History
        </button>
        <button
          type="button"
          className="tab-btn"
          role="tab"
          aria-selected={tab === 'settings'}
          onClick={() => setTab('settings')}
        >
          Settings
        </button>
        <button
          type="button"
          className="tab-btn"
          role="tab"
          aria-selected={tab === 'email'}
          onClick={() => setTab('email')}
        >
          Email alerts
        </button>
      </div>

      {tab === 'settings' ? (
        <div role="tabpanel" aria-label="Settings">
          <AlarmSettingsClient />
        </div>
      ) : tab === 'email' ? (
        <div role="tabpanel" aria-label="Email alerts">
          <AlarmEmailClient />
        </div>
      ) : (
        <div role="tabpanel" aria-label="History">
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 16,
          marginBottom: 24,
        }}
      >
        <div className="summary-card">
          <div className="label">Total loaded</div>
          <div className="value">
            {counts.total}
          </div>
        </div>
        <div className="summary-card">
          <div className="label">Active</div>
          <div className="value bad">
            {counts.active}
          </div>
        </div>
        <div className="summary-card">
          <div className="label">Acknowledged</div>
          <div className="value warn">
            {counts.acknowledged}
          </div>
        </div>
        <div className="summary-card">
          <div className="label">Resolved</div>
          <div className="value good">
            {counts.resolved}
          </div>
        </div>
      </div>

      <div className="toolbar">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Status
          <select
            id="statusFilter"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            aria-label="Filter alerts by status"
          >
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="acknowledged">Acknowledged</option>
            <option value="resolved">Resolved</option>
          </select>
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Severity
          <select
            value={severityFilter}
            onChange={e => setSeverityFilter(e.target.value)}
            aria-label="Filter alerts by severity"
          >
            <option value="">All</option>
            {severities.map(sev => (
              <option key={sev} value={sev}>
                {sev.charAt(0).toUpperCase() + sev.slice(1)}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Search
          <input
            type="search"
            placeholder="Device, message, zone..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Limit
          <select
            value={String(limit)}
            onChange={e => setLimit(Number(e.target.value))}
            aria-label="Maximum alerts to display"
          >
            <option value="50">50</option>
            <option value="100">100</option>
            <option value="250">250</option>
            <option value="500">500</option>
            <option value="5000">5000</option>
          </select>
        </label>

        <button type="button" onClick={() => void loadAlarms(statusFilter)} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>

        <button type="button" className="secondary" onClick={handleReset} disabled={loading}>
          Reset
        </button>

        <a className="btn secondary" href={exportHref}>
          Export CSV
        </a>
      </div>

      {feedback && (
        <ConnectionBanner
          tone={feedback.tone === 'good' ? 'ok' : 'err'}
          onDismiss={() => setFeedback(null)}
        >
          {feedback.text}
        </ConnectionBanner>
      )}

      <div className="pi-inventory">
        <div className="pi-inventory-header">
          <div>
            <h2>Alerts</h2>
            <p>
              Showing {filteredAlarms.length} of {alarms.length} loaded alert(s)
            </p>
          </div>
        </div>

        {loading && !alarms.length ? (
          <div style={{ padding: 16 }}>
            <LoadingState label="Loading alerts" lines={4} />
          </div>
        ) : error ? (
          <div style={{ padding: 16 }}>
            <ErrorState
              title="Couldn't load alerts"
              description={`${error} Nothing was changed.`}
              onRetry={() => void loadAlarms(statusFilter)}
            />
          </div>
        ) : !filteredAlarms.length ? (
          <div style={{ padding: 16 }}>
            <EmptyState
              icon="bell"
              title="No alerts found for this filter"
              description="Active, acknowledged and resolved alerts from devices in this site will appear here."
              action={
                (statusFilter || severityFilter || search) ? (
                  <button type="button" className="secondary small" onClick={handleReset}>
                    Reset filters
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
            <table>
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Alert</th>
                  <th>Location</th>
                  <th>Device</th>
                  <th>Time</th>
                  <th>Telemetry</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredAlarms.map(alarm => {
                  const status = getAlarmStatus(alarm);
                  const isAck = !!alarm.acknowledged_at;
                  const isResolved = !!alarm.resolved_at;
                  const isBusy = busyId === alarm.id;

                  return (
                    <tr key={alarm.id}>
                      <td>
                        <div style={{ display: 'grid', gap: 6, justifyItems: 'start' }}>
                          <span className={`status-pill ${status}`}>{status.charAt(0).toUpperCase() + status.slice(1)}</span>
                          {alarm.severity && (
                            <span className={severityPillClass(alarm.severity)}>
                              {alarm.severity.charAt(0).toUpperCase() + alarm.severity.slice(1)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <strong>{alarm.alarm_message || 'Alert triggered'}</strong>
                        <div className="muted">
                          {alarm.alarm_type || ''}
                          {alarm.rule_code ? ` · ${alarm.rule_code}` : ''}
                        </div>
                      </td>
                      <td>
                        <div>{alarm.place?.building || '—'}</div>
                        <div className="muted">
                          {alarm.place?.floor ?? '—'} / {alarm.place?.zone || '—'}
                        </div>
                      </td>
                      <td>
                        <div>{alarm.end_device_ids.device_id}</div>
                        <div className="muted">{alarm.node_type || '—'}</div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <div>
                          <strong>Triggered:</strong>
                          <div className="muted">{alarm.created_at ? new Date(alarm.created_at).toLocaleString() : '—'}</div>
                        </div>
                        {isAck && (
                          <div style={{ marginTop: 8 }}>
                            <strong>Ack by:</strong> {alarm.acknowledged_by || '—'}
                            <div className="muted">{alarm.acknowledged_at ? new Date(alarm.acknowledged_at).toLocaleString() : '—'}</div>
                          </div>
                        )}
                        {isResolved && (
                          <div style={{ marginTop: 8 }}>
                            <strong>Resolved by:</strong> {alarm.resolved_by || '—'}
                            <div className="muted">{alarm.resolved_at ? new Date(alarm.resolved_at).toLocaleString() : '—'}</div>
                          </div>
                        )}
                      </td>
                      <td>
                        <TelemetryChips telemetry={alarm.telemetry} />
                      </td>
                      <td>
                        <div style={{ display: 'grid', gap: 8 }}>
                          {!isResolved && !isAck && (
                            <button
                              type="button"
                              className="warning"
                              disabled={isBusy}
                              onClick={() => void handleAcknowledge(alarm.id)}
                            >
                              {isBusy ? 'Saving…' : 'Acknowledge'}
                            </button>
                          )}
                          {!isResolved && (
                            <button
                              type="button"
                              className="success"
                              disabled={isBusy}
                              onClick={() => void handleResolve(alarm.id)}
                            >
                              {isBusy ? 'Saving…' : 'Resolve'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => void handleMailAlarm(alarm.id)}
                          >
                            {isBusy ? 'Sending…' : 'Mail alert'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </div>
      )}
    </>
  );
}

function TelemetryChips({ telemetry }: { telemetry?: Record<string, unknown> | null }) {
  const entries = Object.entries(telemetry || {}).filter(([, value]) => value !== null && typeof value !== 'object');
  if (!entries.length) return <span className="muted">—</span>;
  return (
    <div className="kv-list">
      {entries.map(([key, value]) => (
        <span className="kv" key={key}>
          <span>{key}</span>
          {String(value)}
        </span>
      ))}
    </div>
  );
}
