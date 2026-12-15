'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import type { TtsGateway } from '@/components/premises/data';

type TtsConnectionStats = {
  connected_at?: string;
  disconnected_at?: string;
  protocol?: string;
  last_status_received_at?: string;
  last_uplink_received_at?: string;
  last_downlink_received_at?: string;
  uplink_count?: string | number;
  downlink_count?: string | number;
  last_status?: { ip?: string[] };
};

type GatewayHealth = {
  gateway_id: string;
  name?: string | null;
  connection_status?: string | null;
  protocol?: string | null;
  ip?: string | null;
  uplink_count?: number | null;
  downlink_count?: number | null;
  last_seen?: string | null;
  last_status_received_at?: string | null;
  last_uplink_received_at?: string | null;
  last_downlink_received_at?: string | null;
  error_message?: string | null;
};

type ApprovalStatus = 'pending' | 'registering' | 'registration_failed' | 'accepted' | 'rejected';

type GatewayApprovalCandidate = {
  id: string;
  eui?: string | null;
  observed_gateway_id?: string | null;
  gateway_id?: string | null;
  name?: string | null;
  frequency_plan_id?: string | null;
  require_authenticated_connection?: boolean | null;
  protocol?: string | null;
  source_ip?: string | null;
  seen_count?: number | null;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  status: ApprovalStatus | string;
  reason?: string | null;
  decided_by?: string | null;
  decided_at?: string | null;
  registration_error?: string | null;
};

type GatewayApprovalInbox = {
  collector: {
    active: boolean;
    enabled: boolean;
    error?: string | null;
  };
  default_frequency_plan_id?: string | null;
  gateway_candidates: GatewayApprovalCandidate[];
};

type ConnectionKeyResponse = {
  key?: string | null;
  gateway_id?: string | null;
};

const APPROVAL_LABELS: Record<string, string> = {
  pending: 'Pending approval',
  registering: 'Registering',
  registration_failed: 'Registration failed',
  accepted: 'Accepted',
  rejected: 'Rejected',
};

const REVIEW_STATES = new Set(['pending', 'registering', 'registration_failed']);

function formatWhen(value?: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function statusPillClass(status?: string | null): string {
  const s = (status || 'unknown').toLowerCase();
  if (s === 'online' || s === 'accepted') return 'status-pill online';
  if (s === 'offline' || s === 'error' || s === 'rejected' || s === 'registration_failed') return 'status-pill offline';
  if (s === 'pending' || s === 'registering') return 'status-pill pending';
  return 'status-pill';
}

export default function GatewayMonitorClient() {
  const { sites } = useSite();
  const [selectedSiteId, setSelectedSiteId] = useState('');
  const [gateways, setGateways] = useState<GatewayHealth[]>([]);
  const [gatewaysLoading, setGatewaysLoading] = useState(true);
  const [gatewaysError, setGatewaysError] = useState('');

  const [inbox, setInbox] = useState<GatewayApprovalInbox | null>(null);
  const [approvalFilter, setApprovalFilter] = useState<'pending' | 'rejected' | 'accepted' | 'all'>('pending');
  const [approvalMessage, setApprovalMessage] = useState('');
  const [approvalError, setApprovalError] = useState(false);
  const [collectorError, setCollectorError] = useState(false);
  const [busy, setBusy] = useState(false);

  // Accept dialog state
  const [reviewItem, setReviewItem] = useState<GatewayApprovalCandidate | null>(null);
  const [formGatewayId, setFormGatewayId] = useState('');
  const [formName, setFormName] = useState('');
  const [formPlan, setFormPlan] = useState('');
  const [formSiteId, setFormSiteId] = useState('');
  const [formRequireAuth, setFormRequireAuth] = useState(false);
  const [formError, setFormError] = useState('');

  // Connection key dialog state
  const [keyModal, setKeyModal] = useState<{ gatewayId: string; key: string } | null>(null);
  const [keyCopyMessage, setKeyCopyMessage] = useState('');

  const loadGateways = useCallback(async (siteId: string) => {
    try {
      const [allResp, placedResp] = await Promise.all([
        requestJson<{ gateways?: TtsGateway[] }>(`${tts('gateways')}?field_mask=name&limit=1000`),
        siteId
          ? requestJson<{ gateways?: Array<{ ids: { gateway_id: string } }> }>(pulse('applications', siteId, 'gateways'))
          : Promise.resolve(null),
      ]);
      let list = allResp.gateways ?? [];
      if (placedResp) {
        const allowed = new Set((placedResp.gateways ?? []).map(g => g.ids.gateway_id));
        list = list.filter(g => allowed.has(g.ids.gateway_id));
      }
      let stats: Record<string, TtsConnectionStats> = {};
      if (list.length) {
        const statsResp = await requestJson<{ entries?: Record<string, TtsConnectionStats> }>(tts('gs', 'gateways', 'connection', 'stats'), {
          method: 'POST',
          json: {
            gateway_ids: list.map(g => ({ gateway_id: g.ids.gateway_id })),
            field_mask: {
              paths: ['connected_at', 'disconnected_at', 'protocol', 'last_status_received_at', 'last_uplink_received_at', 'last_downlink_received_at', 'uplink_count', 'downlink_count', 'last_status'],
            },
          },
        }).catch(() => ({ entries: {} }));
        stats = statsResp.entries ?? {};
      }
      setGateways(
        list.map(gw => {
          const id = gw.ids.gateway_id;
          const s = stats[id];
          const online = Boolean(s?.connected_at && !s?.disconnected_at);
          return {
            gateway_id: id,
            name: gw.name || id,
            connection_status: online ? 'online' : 'offline',
            protocol: s?.protocol ?? null,
            ip: s?.last_status?.ip?.[0] ?? null,
            uplink_count: s?.uplink_count != null ? Number(s.uplink_count) : 0,
            downlink_count: s?.downlink_count != null ? Number(s.downlink_count) : 0,
            last_seen: s?.last_status_received_at || s?.last_uplink_received_at || s?.connected_at || null,
            last_status_received_at: s?.last_status_received_at ?? null,
            last_uplink_received_at: s?.last_uplink_received_at ?? null,
            last_downlink_received_at: s?.last_downlink_received_at ?? null,
          };
        }),
      );
      setGatewaysError('');
    } catch (err) {
      setGatewaysError(err instanceof Error ? err.message : 'Failed to load gateway health');
    } finally {
      setGatewaysLoading(false);
    }
  }, []);

  const loadApprovals = useCallback(async (): Promise<GatewayApprovalInbox | null> => {
    try {
      const data = await requestJson<GatewayApprovalInbox>(pulse('gateway_candidates'));
      setInbox(data);
      setCollectorError(false);
      return data;
    } catch (err) {
      setApprovalMessage(err instanceof Error ? err.message : 'Connection monitoring status could not be loaded.');
      setApprovalError(true);
      setCollectorError(true);
      return null;
    }
  }, []);

  useEffect(() => {
    void loadApprovals();
  }, [loadApprovals]);

  useEffect(() => {
    void loadGateways(selectedSiteId);
    const timer = setInterval(() => {
      if (!document.hidden) {
        void loadGateways(selectedSiteId);
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [selectedSiteId, loadGateways]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !busy) {
        void loadApprovals();
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [busy, loadApprovals]);

  const pendingCount = useMemo(() => {
    if (!inbox) return 0;
    return inbox.gateway_candidates.filter(item => REVIEW_STATES.has(item.status)).length;
  }, [inbox]);

  const filteredCandidates = useMemo(() => {
    if (!inbox) return [];
    return inbox.gateway_candidates.filter(item => {
      if (approvalFilter === 'all') return true;
      if (approvalFilter === 'pending') return REVIEW_STATES.has(item.status);
      return item.status === approvalFilter;
    });
  }, [inbox, approvalFilter]);

  const gatewayStats = useMemo(() => {
    const total = gateways.length;
    const online = gateways.filter(g => (g.connection_status || '').toLowerCase() === 'online').length;
    const offline = gateways.filter(g => (g.connection_status || '').toLowerCase() === 'offline').length;
    return { total, online, offline };
  }, [gateways]);

  function openReviewDialog(item: GatewayApprovalCandidate) {
    const eui = item.eui || '';
    setReviewItem(item);
    setFormGatewayId(item.gateway_id || item.observed_gateway_id || `eui-${eui.toLowerCase()}`);
    setFormName(item.name || item.gateway_id || `Gateway ${eui.slice(-6)}`);
    setFormPlan(item.frequency_plan_id || inbox?.default_frequency_plan_id || '');
    setFormSiteId('');
    setFormRequireAuth(
      item.require_authenticated_connection === null || item.require_authenticated_connection === undefined
        ? item.protocol !== 'udp'
        : Boolean(item.require_authenticated_connection),
    );
    setFormError('');
  }

  async function handleAcceptSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reviewItem || busy) return;
    setBusy(true);
    setFormError('');
    try {
      await requestJson(pulse('gateway_candidates', reviewItem.id, 'accept'), {
        method: 'POST',
        json: {
          gateway: {
            ids: { gateway_id: formGatewayId.trim() },
            name: formName.trim(),
            frequency_plan_ids: [formPlan.trim()],
            require_authenticated_connection: formRequireAuth,
          },
          ...(formSiteId ? { application_ids: { application_id: formSiteId } } : {}),
        },
      });
      setReviewItem(null);
      setApprovalMessage('Gateway accepted and registered. Configure its connection settings, then check its health below.');
      setApprovalError(false);
      setApprovalFilter('accepted');
      void loadGateways(selectedSiteId);
      await loadApprovals();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'The request could not be completed.');
      const latestInbox = await loadApprovals();
      const latestItem = latestInbox?.gateway_candidates.find(item => item.id === reviewItem.id);
      if (latestItem?.gateway_id) {
        setReviewItem(latestItem);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleReject(item: GatewayApprovalCandidate) {
    if (busy) return;
    setBusy(true);
    try {
      await requestJson(pulse('gateway_candidates', item.id, 'reject'), { method: 'POST', json: {} });
      setApprovalMessage('Gateway rejected. Future attempts will update its record under Rejected.');
      setApprovalError(false);
    } catch (err) {
      setApprovalMessage(err instanceof Error ? err.message : 'Failed to reject gateway.');
      setApprovalError(true);
    } finally {
      setBusy(false);
      await loadApprovals();
    }
  }

  async function handleCreateKey(item: GatewayApprovalCandidate) {
    if (busy || !item.gateway_id) return;
    setBusy(true);
    try {
      const result = await requestJson<ConnectionKeyResponse>(tts('gateways', item.gateway_id, 'api-keys'), {
        method: 'POST',
        json: {
          name: `pulse-lns-${Date.now()}`,
          rights: ['RIGHT_GATEWAY_LINK'],
        },
      });
      if (!result.key) {
        throw new Error('TTS returned no connection key. Check its API keys in the TTS Console.');
      }
      setKeyModal({ gatewayId: item.gateway_id, key: result.key });
      setKeyCopyMessage('');
    } catch (err) {
      setApprovalMessage(err instanceof Error ? err.message : 'Failed to create connection key.');
      setApprovalError(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyKey() {
    if (!keyModal) return;
    try {
      await navigator.clipboard.writeText(keyModal.key);
      setKeyCopyMessage('Key copied.');
    } catch {
      setKeyCopyMessage('Select the key text and press Ctrl+C to copy.');
    }
  }

  const collectorStatusText = useMemo(() => {
    if (collectorError) return 'Connection monitoring status could not be loaded.';
    if (!inbox) return 'Checking connection monitoring…';
    const c = inbox.collector;
    const base = c.active
      ? '● Connection monitoring is active — new attempts appear automatically.'
      : c.enabled
        ? 'Connection monitoring is unavailable. Check that the updated TTN stack is running and sharing its journal.'
        : 'Connection monitoring is not configured. The bundled Docker deployment enables it; external TTN servers require access to their gateway failure logs.';
    return c.error ? `${base} ${c.error}` : base;
  }, [inbox, collectorError]);

  const isRetryLocked = Boolean(reviewItem?.gateway_id);

  return (
    <>
      <section className="header">
        <h1>Gateways</h1>
        <p>Live TTN gateway health, uplinks, downlinks, protocol, IP, and last-seen status.</p>
      </section>

      <div className="toolbar" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 20 }}>
        <label htmlFor="siteSelect">Select Site:</label>
        <select
          id="siteSelect"
          value={selectedSiteId}
          onChange={e => setSelectedSiteId(e.target.value)}
        >
          <option value="">All Sites</option>
          {sites.map(site => (
            <option key={site.id} value={String(site.id)}>
              {site.name}
            </option>
          ))}
        </select>

        <button type="button" className="btn secondary" onClick={() => void loadGateways(selectedSiteId)}>
          Refresh health
        </button>

        <Link className="btn secondary" href="/premises">
          Gateway placement
        </Link>

        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <span className="status-pill">Total: {gatewayStats.total}</span>
          <span className="status-pill online">Online: {gatewayStats.online}</span>
          <span className="status-pill offline">Offline: {gatewayStats.offline}</span>
        </span>
      </div>

      {/* Gateway Connection Requests / Approvals */}
      <section className="card" aria-labelledby="approvalTitle" style={{ marginBottom: 24 }}>
        <div className="card-header-line" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 id="approvalTitle" style={{ margin: 0 }}>
              Gateway connection requests{' '}
              <span id="approvalCount" style={{ fontWeight: 500, fontSize: '0.9rem', color: 'var(--muted)' }}>
                {inbox ? `(${pendingCount} to review)` : ''}
              </span>
            </h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Review gateways refused by TTN. Requests stay blocked until you accept and register them.
            </p>
          </div>
          <button type="button" className="btn secondary" disabled={busy} onClick={() => void loadApprovals()}>
            Refresh requests
          </button>
        </div>

        <p role="status" style={{ margin: '12px 0 4px', fontSize: '0.9rem' }}>
          {collectorStatusText}
        </p>
        <p className="muted" style={{ fontSize: '0.85rem', margin: '8px 0 12px' }}>
          Requests cover all sites. UDP gateway EUIs are self-reported; verify the hardware before accepting. Rejection keeps an unregistered gateway blocked and records repeat attempts.
        </p>

        <div className="toolbar" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <label htmlFor="approvalFilter">Show requests</label>
          <select
            id="approvalFilter"
            value={approvalFilter}
            onChange={e => setApprovalFilter(e.target.value as 'pending' | 'rejected' | 'accepted' | 'all')}
          >
            <option value="pending">Needs review</option>
            <option value="rejected">Rejected</option>
            <option value="accepted">Accepted</option>
            <option value="all">All requests</option>
          </select>
        </div>

        {approvalMessage && (
          <p
            role="status"
            aria-live="polite"
            style={{
              margin: '0 0 12px',
              fontSize: '0.9rem',
              color: approvalError ? 'var(--red-text)' : 'var(--green-text)',
            }}
          >
            {approvalMessage}
          </p>
        )}

        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
            <thead>
              <tr>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Gateway identity</th>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Connection</th>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Attempts</th>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Last seen</th>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Status / decision</th>
                <th style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {!inbox ? (
                <tr>
                  <td colSpan={6} style={{ padding: 14 }}>
                    Loading connection requests…
                  </td>
                </tr>
              ) : filteredCandidates.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ padding: 14 }}>
                    {inbox.collector.active
                      ? 'No matching gateway connection requests.'
                      : 'No matching requests recorded. Monitoring is currently unavailable.'}
                  </td>
                </tr>
              ) : (
                filteredCandidates.map(item => {
                  const canAccept = ['pending', 'rejected', 'registration_failed'].includes(item.status);
                  const canReject = item.status === 'pending';
                  const canKey = item.status === 'accepted' && Boolean(item.gateway_id);

                  return (
                    <tr key={item.id}>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <code>{item.eui || item.observed_gateway_id || '—'}</code>
                        <small style={{ display: 'block', color: 'var(--muted)' }}>
                          {item.gateway_id || item.observed_gateway_id || 'Not registered by SBMS'}
                        </small>
                        {item.reason && (
                          <small style={{ display: 'block', color: 'var(--muted)' }}>{item.reason}</small>
                        )}
                      </td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <div>{item.protocol === 'udp' ? 'Semtech UDP' : 'Basics Station'}</div>
                        <small style={{ display: 'block', color: 'var(--muted)' }}>
                          {item.source_ip || 'Source IP not exposed by TTN'}
                        </small>
                      </td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <div>{Number(item.seen_count ?? 0)}</div>
                        <small style={{ display: 'block', color: 'var(--muted)' }}>
                          First: {formatWhen(item.first_seen_at)}
                        </small>
                      </td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        {formatWhen(item.last_seen_at)}
                      </td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <span className={statusPillClass(item.status)}>
                          {APPROVAL_LABELS[item.status] || item.status}
                        </span>
                        {item.decided_by && (
                          <small style={{ display: 'block', color: 'var(--muted)', marginTop: 4 }}>
                            {item.decided_by}
                            <br />
                            {formatWhen(item.decided_at)}
                          </small>
                        )}
                        {item.registration_error && (
                          <small style={{ display: 'block', color: 'var(--red-text)', marginTop: 4 }}>
                            {item.registration_error}
                          </small>
                        )}
                      </td>
                      <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {canAccept && item.eui && (
                            <button
                              type="button"
                              className="btn"
                              disabled={busy}
                              onClick={() => openReviewDialog(item)}
                            >
                              {item.status === 'registration_failed' || item.status === 'registering' ? 'Retry' : 'Accept'}
                            </button>
                          )}
                          {canReject && (
                            <button
                              type="button"
                              className="btn secondary"
                              disabled={busy}
                              onClick={() => void handleReject(item)}
                            >
                              Reject
                            </button>
                          )}
                          {canKey && (
                            <button
                              type="button"
                              className="btn secondary"
                              disabled={busy}
                              onClick={() => void handleCreateKey(item)}
                            >
                              Create connection key
                            </button>
                          )}
                        </div>
                        {!item.eui && canAccept && (
                          <small style={{ display: 'block', color: 'var(--muted)', marginTop: 4 }}>
                            No EUI available. Register manually in TTN.
                          </small>
                        )}
                        {item.status === 'registering' && (
                          <small style={{ display: 'block', color: 'var(--muted)', marginTop: 4 }}>
                            Waiting for TTN confirmation.
                          </small>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Gateway Health Cards */}
      {gatewaysLoading ? (
        <div className="loading">Loading gateways…</div>
      ) : gatewaysError ? (
        <div className="card" role="alert" style={{ color: 'var(--red-text)' }}>
          Error loading gateway health: {gatewaysError}
        </div>
      ) : gateways.length === 0 ? (
        <div className="empty-state card">No gateways found for this site.</div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: 18,
          }}
        >
          {gateways.map(gw => {
            const status = (gw.connection_status || 'unknown').toLowerCase();
            return (
              <article key={gw.gateway_id} className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14 }}>
                  <h3 className="gateway-name" style={{ margin: 0, fontSize: '1.15rem' }}>
                    {gw.name || gw.gateway_id}
                  </h3>
                  <span className={statusPillClass(status)}>{status.toUpperCase()}</span>
                </div>

                <div style={{ display: 'grid', gap: 8 }}>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Gateway ID</span>
                    <span className="value" style={{ textAlign: 'right', wordBreak: 'break-word' }}>{gw.gateway_id}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Protocol</span>
                    <span className="value">{gw.protocol || '--'}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">IP Address</span>
                    <span className="value">{gw.ip || '--'}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Uplink Count</span>
                    <span className="value">{gw.uplink_count ?? 0}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Downlink Count</span>
                    <span className="value">{gw.downlink_count ?? 0}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Last Seen</span>
                    <span className="value">{gw.last_seen || '--'}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Last Status</span>
                    <span className="value">{gw.last_status_received_at || '--'}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Last Uplink</span>
                    <span className="value">{gw.last_uplink_received_at || '--'}</span>
                  </div>
                  <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                    <span className="label">Last Downlink</span>
                    <span className="value">{gw.last_downlink_received_at || '--'}</span>
                  </div>
                  {gw.error_message && (
                    <div className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, paddingBottom: 6 }}>
                      <span className="label">Error</span>
                      <span className="value" style={{ color: 'var(--red-text)', textAlign: 'right' }}>{gw.error_message}</span>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Accept & Register Gateway Modal */}
      {reviewItem && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="acceptGatewayTitle"
          onClick={e => {
            if (e.target === e.currentTarget && !busy) setReviewItem(null);
          }}
        >
          <div className="modal-card" style={{ maxWidth: 500, width: '92vw' }}>
            <h2 id="acceptGatewayTitle" style={{ marginTop: 0 }}>Accept gateway</h2>
            <p className="muted" style={{ marginTop: 0 }}>
              EUI: {reviewItem.eui} · {reviewItem.protocol === 'udp' ? 'Semtech UDP' : 'Basics Station'}
            </p>
            <form onSubmit={e => void handleAcceptSubmit(e)} style={{ display: 'grid', gap: 12 }}>
              <div className="form-field">
                <label htmlFor="approvalGatewayId">Gateway ID</label>
                <input
                  id="approvalGatewayId"
                  required
                  minLength={3}
                  maxLength={36}
                  pattern="[a-z0-9][a-z0-9-]{1,34}[a-z0-9]"
                  readOnly={isRetryLocked}
                  value={formGatewayId}
                  onChange={e => setFormGatewayId(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label htmlFor="approvalName">Name</label>
                <input
                  id="approvalName"
                  required
                  maxLength={100}
                  value={formName}
                  onChange={e => setFormName(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label htmlFor="approvalPlan">TTN frequency plan ID</label>
                <input
                  id="approvalPlan"
                  required
                  maxLength={100}
                  pattern="[A-Za-z0-9_-]+"
                  readOnly={isRetryLocked}
                  value={formPlan}
                  onChange={e => setFormPlan(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label htmlFor="approvalSite">Assign to site</label>
                <select
                  id="approvalSite"
                  value={formSiteId}
                  onChange={e => setFormSiteId(e.target.value)}
                >
                  <option value="">Unassigned</option>
                  {sites.map(site => (
                    <option key={site.id} value={site.id}>
                      {site.name}
                    </option>
                  ))}
                </select>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  checked={formRequireAuth}
                  disabled={isRetryLocked || reviewItem.protocol !== 'udp'}
                  onChange={e => setFormRequireAuth(e.target.checked)}
                />
                Require authenticated connection
              </label>

              <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                {reviewItem.protocol === 'udp'
                  ? 'UDP has no authentication. Requiring authentication means you must switch the gateway to Basics Station and configure a connection key before it can connect.'
                  : 'After acceptance, create a connection key here and configure it on your gateway. TTN will continue to refuse connections without valid credentials.'}
              </p>

              {formError && (
                <p role="alert" style={{ color: 'var(--red-text)', margin: 0, fontSize: '0.9rem' }}>
                  {formError}
                </p>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
                <button
                  type="button"
                  className="btn secondary"
                  disabled={busy}
                  onClick={() => setReviewItem(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn" disabled={busy}>
                  {busy ? 'Registering…' : 'Accept and register'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* One-time Gateway Connection Key Modal */}
      {keyModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="gatewayKeyTitle"
          onClick={e => {
            if (e.target === e.currentTarget) setKeyModal(null);
          }}
        >
          <div className="modal-card" style={{ maxWidth: 500, width: '92vw' }}>
            <h2 id="gatewayKeyTitle" style={{ marginTop: 0 }}>Gateway connection key</h2>
            <p style={{ margin: '0 0 8px', fontWeight: 600 }}>{keyModal.gatewayId}</p>
            <p className="muted" style={{ margin: '0 0 12px', fontSize: '0.9rem' }}>
              Copy this key into your gateway’s Basics Station LNS authentication settings. It is shown once here. Manage or revoke keys in the TTN Console.
            </p>
            <textarea
              readOnly
              rows={4}
              aria-label="Gateway connection key"
              spellCheck={false}
              value={keyModal.key}
              style={{ width: '100%', fontFamily: 'monospace', marginBottom: 12 }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button type="button" className="btn secondary" onClick={() => void handleCopyKey()}>
                Copy key
              </button>
              <button type="button" className="btn" onClick={() => setKeyModal(null)}>
                Done
              </button>
            </div>
            {keyCopyMessage && (
              <p role="status" style={{ margin: '10px 0 0', fontSize: '0.875rem', color: 'var(--green-text)' }}>
                {keyCopyMessage}
              </p>
            )}
          </div>
        </div>
      )}
    </>
  );
}
