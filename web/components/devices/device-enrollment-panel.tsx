'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';

type TtnCheckResult = {
  error?: string | null;
  components?: Record<string, string>;
  session_started_at?: string | null;
};

type EnrollmentCandidate = {
  dev_eui: string;
  join_eui?: string | null;
  device_id: string;
  local_device_id?: string | null;
  gateway_id?: string | null;
  rssi?: number | null;
  snr?: number | null;
  seen_count: number;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  status: string;
  connection_state?: string | null;
  waiting_seconds?: number | null;
  attention_required?: boolean;
  registration_error?: string | null;
  decided_by?: string | null;
  decided_at?: string | null;
  ttn_check?: TtnCheckResult | null;
  ttn_checked_at?: string | null;
};

type BulkActionResult = {
  dev_eui: string;
  success: boolean;
  detail?: string;
};

type EnrollmentStatus = {
  enabled: boolean;
  open: boolean;
  seconds_remaining?: number | null;
  quota_used?: number | null;
  quota?: number | null;
  listener_running?: boolean;
  candidates: EnrollmentCandidate[];
  results?: BulkActionResult[];
};

type FilterKey = 'review' | 'waiting' | 'attention' | 'active' | 'rejected' | 'all';
type SortKey = 'newest' | 'oldest' | 'waiting';

const STATUS_NAMES: Record<string, string> = {
  pending: 'Pending approval',
  registering: 'Registering',
  registration_failed: 'Registration failed',
  awaiting_join: 'Accepted · awaiting first uplink',
  online: 'First uplink received',
  rejected: 'Rejected',
  revoking: 'Revoking approval',
  revocation_failed: 'Revocation needs retry',
};

const GROUPS: Record<FilterKey, (row: EnrollmentCandidate) => boolean> = {
  review: row => ['pending', 'registration_failed', 'registering'].includes(row.status),
  waiting: row => ['awaiting_join', 'revoking', 'revocation_failed'].includes(row.status),
  attention: row => Boolean(row.attention_required),
  active: row => row.status === 'online',
  rejected: row => row.status === 'rejected',
  all: () => true,
};

const FILTER_TABS: Array<{ key: FilterKey; label: string }> = [
  { key: 'review', label: 'Needs review' },
  { key: 'waiting', label: 'Awaiting uplink' },
  { key: 'attention', label: 'Needs attention' },
  { key: 'active', label: 'Previously connected' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'all', label: 'All' },
];

function parseDate(value?: string | null): Date | null {
  if (!value) return null;
  const normalized = value.replace(' ', 'T');
  const d = new Date(/[zZ]$|[+-]\d\d:\d\d$/.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDate(value?: string | null): string {
  const d = parseDate(value);
  return d ? d.toLocaleString() : '—';
}

function formatElapsed(seconds?: number | null): string {
  const s = Math.max(0, Number(seconds || 0));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 60)}m`;
}

export default function DeviceEnrollmentPanel() {
  const { siteId } = useSite();
  const [status, setStatus] = useState<EnrollmentStatus | null>(null);
  const [deadline, setDeadline] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState('');
  const [actionMessage, setActionMessage] = useState('');

  const [duration, setDuration] = useState('600');
  const [filter, setFilter] = useState<FilterKey>('review');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('newest');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const readStatus = useCallback(async () => {
    if (!siteId) return null;
    const data = await requestJson<EnrollmentStatus>(pulse('applications', siteId, 'enrollment'));
    setStatus(data);
    setDeadline(Date.now() + Number(data.seconds_remaining || 0) * 1000);
    setRequestError('');
    setSelected(prev => {
      const valid = new Set(
        (data.candidates || []).filter(row => row.status === 'pending').map(row => row.dev_eui),
      );
      const next = new Set<string>();
      for (const eui of prev) {
        if (valid.has(eui)) next.add(eui);
      }
      return next;
    });
    return data;
  }, [siteId]);

  const refreshStatus = useCallback(async () => {
    try {
      await readStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign in as an administrator to manage device enrollment.';
      setRequestError(msg);
    }
  }, [readStatus]);

  useEffect(() => {
    void refreshStatus();
    const tick = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);
    const poll = setInterval(() => {
      if (!document.hidden && !busy) void refreshStatus();
    }, 5000);
    const onVisible = () => {
      if (!document.hidden) void refreshStatus();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshStatus, busy]);

  async function runAction(action: string, devEui?: string) {
    if (busy || !siteId) return;
    setBusy(true);
    setActionMessage('Applying action…');
    try {
      let url = devEui
        ? pulse('applications', siteId, 'enrollment', 'candidates', devEui, action)
        : pulse('applications', siteId, 'enrollment', action);
      let body: Record<string, unknown> = {};
      if (action === 'open') {
        body = { seconds: Number(duration) };
      } else if (action === 'bulk-accept' || action === 'bulk-reject') {
        url = pulse('applications', siteId, 'enrollment', 'candidates', 'bulk');
        body = { action: action.slice(5), dev_euis: Array.from(selected) };
      }

      const data = await requestJson<EnrollmentStatus>(url, {
        method: 'POST',
        json: body,
      });
      setStatus(data);
      setDeadline(Date.now() + Number(data.seconds_remaining || 0) * 1000);
      setRequestError('');

      if (data.results) {
        const failures = data.results.filter(item => !item.success);
        const failText = failures.map(item => `${item.dev_eui}: ${item.detail || 'failed'}`).join(' ');
        setActionMessage(`${data.results.length - failures.length} completed; ${failures.length} unsuccessful. ${failText}`.trim());
      } else {
        setActionMessage('Device enrollment updated.');
      }

      if (
        action === 'accept' &&
        devEui &&
        (data.candidates || []).some(row => row.dev_eui === devEui && row.status === 'awaiting_join')
      ) {
        setFilter('waiting');
      }
      if (action.startsWith('bulk-')) {
        setSelected(new Set());
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update enrollment.';
      setActionMessage(msg);
      try {
        await readStatus();
      } catch {
        setRequestError(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  const remaining = Math.max(0, Math.ceil((deadline - now) / 1000));
  const isOpen = Boolean(status?.open && remaining > 0);
  const available = Boolean(status?.enabled && !requestError);

  const allCandidates = useMemo(() => status?.candidates || [], [status]);

  const counts = useMemo(() => {
    const out: Record<FilterKey, number> = {
      review: 0,
      waiting: 0,
      attention: 0,
      active: 0,
      rejected: 0,
      all: allCandidates.length,
    };
    for (const row of allCandidates) {
      if (GROUPS.review(row)) out.review += 1;
      if (GROUPS.waiting(row)) out.waiting += 1;
      if (GROUPS.attention(row)) out.attention += 1;
      if (GROUPS.active(row)) out.active += 1;
      if (GROUPS.rejected(row)) out.rejected += 1;
    }
    return out;
  }, [allCandidates]);

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = allCandidates.filter(row => {
      if (!GROUPS[filter](row)) return false;
      if (!q) return true;
      return [row.device_id, row.dev_eui, row.join_eui, row.gateway_id, row.decided_by].some(val =>
        String(val || '').toLowerCase().includes(q),
      );
    });

    return [...filtered].sort((a, b) => {
      if (sort === 'waiting') return Number(b.waiting_seconds || 0) - Number(a.waiting_seconds || 0);
      if (sort === 'oldest') {
        return (parseDate(a.first_seen_at)?.getTime() || 0) - (parseDate(b.first_seen_at)?.getTime() || 0);
      }
      return (parseDate(b.last_seen_at)?.getTime() || 0) - (parseDate(a.last_seen_at)?.getTime() || 0);
    });
  }, [allCandidates, filter, search, sort]);

  const visiblePending = useMemo(() => visibleRows.filter(row => row.status === 'pending'), [visibleRows]);
  const chosenVisibleCount = useMemo(
    () => visiblePending.filter(row => selected.has(row.dev_eui)).length,
    [visiblePending, selected],
  );

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate =
        chosenVisibleCount > 0 && chosenVisibleCount < visiblePending.length;
    }
  }, [chosenVisibleCount, visiblePending.length]);

  const stateLabel = requestError
    ? 'Status unavailable'
    : !status
      ? 'Checking status'
      : !status.enabled
        ? 'Disabled'
        : isOpen
          ? 'Open'
          : 'Closed';

  const statusBannerText =
    requestError ||
    (!status
      ? 'Checking discovery availability…'
      : !status.enabled
        ? 'Discovery and acceptance are disabled. Saved decisions remain available.'
        : isOpen && !status.listener_running
          ? 'The scan is open, but the gateway listener is not running. Check gateway traffic access.'
          : isOpen
            ? 'Listening for verified join requests. Review new nodes below.'
            : 'Scanning is stopped. Saved requests and awaiting-uplink devices can still be managed below.');

  return (
    <section
      className="card full provisioning-panel"
      id="deviceProvisioning"
      data-provisioning-panel
      aria-labelledby="provisioningTitle"
      aria-busy={busy}
    >
      <div className="card-header-line">
        <h2 id="provisioningTitle">Device discovery and approval</h2>
        <span className="pill" data-provisioning-state data-state={isOpen ? 'open' : 'closed'} aria-live="polite">
          {stateLabel}
        </span>
      </div>
      <p className="muted">
        Scan for nodes using this deployment&apos;s firmware credentials, then Accept or Reject each verified device.
        Only accepted devices are registered on the network. Their first uplink adds them to Discovered Devices.
      </p>

      <div className="provisioning-details">
        <div>
          <span>Time remaining</span>
          <strong>
            {isOpen ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` : '—'}
          </strong>
        </div>
        <div>
          <span>New nodes this scan</span>
          <strong>{status ? `${status.quota_used ?? 0} / ${status.quota ?? 0}` : '—'}</strong>
        </div>
      </div>

      <div className="provisioning-controls">
        <label htmlFor="provisioningDuration">
          Discovery window
          <select
            id="provisioningDuration"
            value={duration}
            disabled={busy || !available || isOpen}
            onChange={e => setDuration(e.target.value)}
          >
            <option value="300">5 minutes</option>
            <option value="600">10 minutes</option>
            <option value="1800">30 minutes</option>
            <option value="3600">1 hour</option>
          </select>
        </label>
        <button
          type="button"
          className="btn"
          disabled={busy || !available || isOpen}
          onClick={() => void runAction('open')}
        >
          Scan for new devices
        </button>
        <button
          type="button"
          className="btn secondary"
          disabled={busy || !isOpen}
          onClick={() => void runAction('close')}
        >
          Stop scanning
        </button>
        <button
          type="button"
          className="btn secondary"
          disabled={busy}
          onClick={() => void refreshStatus()}
        >
          Refresh status
        </button>
      </div>

      <p className="provisioning-message" data-tone={requestError ? 'error' : 'info'} role="status">
        {statusBannerText}
      </p>

      <h3 style={{ marginTop: 18 }}>Device approvals</h3>
      <p className="muted">
        Review new nodes and track accepted nodes awaiting their first uplink. Revoking approval removes the TTN
        registration. A TTN session alone does not confirm that a node is sending data.
      </p>

      <div className="provisioning-tabs" role="group" aria-label="Enrollment queue">
        {FILTER_TABS.map(tab => (
          <button
            key={tab.key}
            type="button"
            className="btn secondary"
            aria-pressed={filter === tab.key}
            onClick={() => setFilter(tab.key)}
          >
            {tab.label} <span>{counts[tab.key]}</span>
          </button>
        ))}
      </div>

      <div className="provisioning-controls provisioning-review-controls">
        <label>
          Search devices
          <input
            type="search"
            placeholder="Device ID, DevEUI or gateway"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </label>
        <label>
          Sort
          <select value={sort} onChange={e => setSort(e.target.value as SortKey)}>
            <option value="newest">Last seen, newest first</option>
            <option value="oldest">First seen, oldest first</option>
            <option value="waiting">Longest wait first</option>
          </select>
        </label>
      </div>

      <div className="provisioning-bulk">
        <label>
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={visiblePending.length > 0 && chosenVisibleCount === visiblePending.length}
            disabled={busy || visiblePending.length === 0}
            onChange={e => {
              setSelected(prev => {
                const next = new Set(prev);
                for (const row of visiblePending) {
                  if (e.target.checked && next.size < 50) next.add(row.dev_eui);
                  else if (!e.target.checked) next.delete(row.dev_eui);
                }
                return next;
              });
            }}
          />
          Select visible pending devices
        </label>
        <span>{selected.size} selected (maximum 50)</span>
        <button
          type="button"
          className="btn"
          disabled={busy || !status?.enabled || selected.size === 0 || selected.size > 50}
          onClick={() => void runAction('bulk-accept')}
        >
          Accept selected
        </button>
        <button
          type="button"
          className="btn secondary"
          disabled={busy || selected.size === 0 || selected.size > 50}
          onClick={() => void runAction('bulk-reject')}
        >
          Reject selected
        </button>
      </div>

      {actionMessage && (
        <p role="status" aria-live="polite" style={{ marginTop: 10, fontSize: '0.9rem' }}>
          {actionMessage}
        </p>
      )}

      {visibleRows.length === 0 ? (
        <p className="muted" style={{ marginTop: 14 }}>
          {allCandidates.length
            ? 'No devices match this view and search.'
            : 'No verified devices recorded. Open a scan to discover nodes.'}
        </p>
      ) : (
        <div className="provisioning-queue table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Select</th>
                <th scope="col">Node</th>
                <th scope="col">Gateway / signal</th>
                <th scope="col">Last join request</th>
                <th scope="col">Status / TTN check</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(row => {
                const signalParts = [
                  row.rssi != null ? `RSSI ${row.rssi} dBm` : null,
                  row.snr != null ? `SNR ${row.snr} dB` : null,
                ].filter(Boolean);
                const check = row.ttn_check;

                return (
                  <tr key={row.dev_eui}>
                    <td>
                      {row.status === 'pending' && (
                        <input
                          type="checkbox"
                          aria-label={`Select ${row.device_id}`}
                          checked={selected.has(row.dev_eui)}
                          disabled={busy}
                          onChange={e => {
                            setSelected(prev => {
                              const next = new Set(prev);
                              if (e.target.checked && next.size < 50) next.add(row.dev_eui);
                              else next.delete(row.dev_eui);
                              return next;
                            });
                          }}
                        />
                      )}
                    </td>
                    <td>
                      <strong>{row.device_id}</strong>
                      <small>DevEUI: {row.dev_eui}</small>
                      {row.join_eui && <small>JoinEUI: {row.join_eui}</small>}
                      {row.local_device_id && (
                        <small>
                          <Link href={`/device-capabilities-manager?device_id=${encodeURIComponent(row.local_device_id)}`}>
                            Open device
                          </Link>
                        </small>
                      )}
                    </td>
                    <td>
                      <div>{row.gateway_id || 'Gateway unavailable'}</div>
                      <small>{signalParts.length ? signalParts.join(' / ') : 'Signal unavailable'}</small>
                    </td>
                    <td>
                      <div>{formatDate(row.last_seen_at)}</div>
                      <small>{row.seen_count} observed join request(s)</small>
                      <small>First seen: {formatDate(row.first_seen_at)}</small>
                    </td>
                    <td>
                      <span className="pill" data-enrollment-state={row.status}>
                        {STATUS_NAMES[row.status] || row.status}
                      </span>
                      {row.status === 'online' && row.connection_state && (
                        <small>Current connectivity: {row.connection_state.replaceAll('_', ' ')}</small>
                      )}
                      {row.status === 'awaiting_join' && (
                        <>
                          <small>Waiting {formatElapsed(row.waiting_seconds)} since approval</small>
                          {row.attention_required && (
                            <small className="provisioning-error">
                              No first uplink yet. Check power, antenna, frequency plan and credentials. Retry the join
                              on the node.
                            </small>
                          )}
                        </>
                      )}
                      {row.registration_error && (
                        <small className="provisioning-error">{row.registration_error}</small>
                      )}
                      {row.decided_by && (
                        <small>
                          {row.decided_by} · {formatDate(row.decided_at)}
                        </small>
                      )}
                      {check && (
                        <>
                          <small>TTN checked: {formatDate(row.ttn_checked_at)}</small>
                          {check.error ? (
                            <small className="provisioning-error">{check.error}</small>
                          ) : (
                            <>
                              {check.components && (
                                <small>
                                  {Object.entries(check.components)
                                    .map(([part, value]) => `${part.toUpperCase()}: ${value}`)
                                    .join(' · ')}
                                </small>
                              )}
                              <small>
                                {check.session_started_at
                                  ? `TTN session created: ${formatDate(check.session_started_at)}. Send an uplink; check webhook delivery if it does not appear.`
                                  : `No active TTN session observed.${row.status === 'awaiting_join' ? ' The device must retry its join.' : ''}`}
                              </small>
                            </>
                          )}
                        </>
                      )}
                    </td>
                    <td>
                      {['pending', 'registration_failed'].includes(row.status) && (
                        <>
                          <button
                            type="button"
                            className="btn"
                            aria-label={`${row.status === 'pending' ? 'Accept' : 'Retry registration'} ${row.device_id}`}
                            disabled={busy || !status?.enabled}
                            onClick={() => void runAction('accept', row.dev_eui)}
                          >
                            {row.status === 'pending' ? 'Accept' : 'Retry registration'}
                          </button>
                          <button
                            type="button"
                            className="btn secondary"
                            aria-label={`${row.status === 'pending' ? 'Reject' : 'Reject and clean up TTN'} ${row.device_id}`}
                            disabled={busy}
                            onClick={() => void runAction('reject', row.dev_eui)}
                          >
                            {row.status === 'pending' ? 'Reject' : 'Reject and clean up TTN'}
                          </button>
                        </>
                      )}
                      {['awaiting_join', 'revocation_failed'].includes(row.status) && (
                        <button
                          type="button"
                          className="btn secondary"
                          aria-label={`${row.status === 'revocation_failed' ? 'Retry revocation' : 'Revoke approval'} ${row.device_id}`}
                          disabled={busy}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Revoke approval for ${row.device_id}? This deletes its TTN registration and blocks admission until you explicitly reconsider and accept it again.`,
                              )
                            ) {
                              void runAction('revoke', row.dev_eui);
                            }
                          }}
                        >
                          {row.status === 'revocation_failed' ? 'Retry revocation' : 'Revoke approval'}
                        </button>
                      )}
                      {row.status === 'rejected' && (
                        <button
                          type="button"
                          className="btn secondary"
                          aria-label={`Return to review ${row.device_id}`}
                          disabled={busy}
                          onClick={() => void runAction('reconsider', row.dev_eui)}
                        >
                          Return to review
                        </button>
                      )}
                      {!['registering', 'revoking', 'revocation_failed'].includes(row.status) && (
                        <button
                          type="button"
                          className="btn secondary"
                          aria-label={`Check TTN ${row.device_id}`}
                          disabled={busy}
                          onClick={() => void runAction('check', row.dev_eui)}
                        >
                          Check TTN
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
