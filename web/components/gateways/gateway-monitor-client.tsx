'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { pulse, requestJson, tts } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { useSite } from '@/components/layout/site-context';
import type { TtsGateway } from '@/components/premises/data';
import { PageHeader } from '@/components/ui/resource';
import {
  ActiveFilterTags,
  ConditionCell,
  ConnectionBanner,
  EmptyState,
  ErrorState,
  FreshnessStamp,
  InventoryPagination,
  LoadingState,
  ResourceIdentity,
  SignalStrip,
  evaluateResourceStatus,
  type ActiveFilter,
} from '@/components/ui/pulse-inventory';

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
  const [gatewaySearch, setGatewaySearch] = useState('');
  const [gatewayPage, setGatewayPage] = useState(1);
  const [gatewayPageSize, setGatewayPageSize] = useState(25);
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
      let stats: Record<string, TtsConnectionStats> | null = {};
      if (list.length) {
        stats = await requestJson<{ entries?: Record<string, TtsConnectionStats> }>(tts('gs', 'gateways', 'connection', 'stats'), {
          method: 'POST',
          json: {
            gateway_ids: list.map(g => ({ gateway_id: g.ids.gateway_id })),
            field_mask: {
              paths: ['connected_at', 'disconnected_at', 'protocol', 'last_status_received_at', 'last_uplink_received_at', 'last_downlink_received_at', 'uplink_count', 'downlink_count', 'last_status'],
            },
          },
        }).then(resp => resp.entries ?? {}).catch(() => null);
      }
      setGateways(
        list.map(gw => {
          const id = gw.ids.gateway_id;
          const s = stats?.[id];
          const connectionStatus = !s
            ? 'unknown'
            : s.connected_at && (!s.disconnected_at || Date.parse(s.connected_at) > Date.parse(s.disconnected_at))
              ? 'online'
              : 'offline';
          return {
            gateway_id: id,
            name: gw.name || id,
            connection_status: connectionStatus,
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
        ? 'Connection monitoring is waiting for events. Check that the TTN stack has PULSE_URL and PULSE_WEBHOOK_SECRET configured.'
        : 'Connection monitoring is not configured. Set PULSE_WEBHOOK_SECRET in Pulse and the TTN stack to enable it.';
    return c.error ? `${base} ${c.error}` : base;
  }, [inbox, collectorError]);

  const isRetryLocked = Boolean(reviewItem?.gateway_id);

  const visibleGateways = useMemo(() => {
    const q = gatewaySearch.trim().toLowerCase();
    if (!q) return gateways;
    return gateways.filter(gw =>
      [gw.name, gw.gateway_id, gw.protocol, gw.ip, gw.connection_status].some(val =>
        String(val || '').toLowerCase().includes(q),
      ),
    );
  }, [gateways, gatewaySearch]);

  const pagedGateways = useMemo(() => {
    const start = (gatewayPage - 1) * gatewayPageSize;
    return visibleGateways.slice(start, start + gatewayPageSize);
  }, [visibleGateways, gatewayPage, gatewayPageSize]);

  const gatewayFilters = useMemo<ActiveFilter[]>(() => {
    const list: ActiveFilter[] = [];
    if (selectedSiteId) {
      const siteLabel = sites.find(s => s.id === selectedSiteId)?.name || selectedSiteId;
      list.push({ key: 'site', label: `Site: ${siteLabel}`, onRemove: () => setSelectedSiteId('') });
    }
    return list;
  }, [selectedSiteId, sites]);

  return (
    <>
      <PageHeader
        title="Gateways"
        count={gatewaysLoading ? null : gateways.length}
        description="Live TTN physical gateway connectivity, traffic counters, protocol, IP and approval requests."
        actions={
          <>
            <button type="button" className="btn secondary" onClick={() => void loadGateways(selectedSiteId)}>
              <Icon name="refresh" />
              Refresh health
            </button>
            <Link className="btn primary" href="/premises">
              <Icon name="pin" />
              Gateway placement
            </Link>
          </>
        }
      />

      {/* Physical Gateways Inventory (Pulse Inventory DataTable + 1b Condition first) */}
      <section className="pi-inventory" style={{ marginBottom: 24 }}>
        <div className="pi-inventory-header">
          <div>
            <h2>Physical gateways</h2>
            <p>
              {gatewayStats.online} online · {gatewayStats.offline} offline · {gatewayStats.total} total
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <label htmlFor="siteSelect" className="muted" style={{ fontSize: 12 }}>
              Site
            </label>
            <select
              id="siteSelect"
              value={selectedSiteId}
              onChange={e => {
                setSelectedSiteId(e.target.value);
                setGatewayPage(1);
              }}
            >
              <option value="">All sites</option>
              {sites.map(site => (
                <option key={site.id} value={String(site.id)}>
                  {site.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="pi-toolbar-bar">
          <div className="pi-toolbar-search">
            <Icon name="search" size={16} className="pi-tone-muted" />
            <input
              type="search"
              placeholder="Search by gateway name, ID, protocol or IP"
              aria-label="Search gateways"
              value={gatewaySearch}
              onChange={e => {
                setGatewaySearch(e.target.value);
                setGatewayPage(1);
              }}
            />
          </div>
          <div className="pi-toolbar-actions">
            <button
              type="button"
              className="pi-toolbar-icon-btn"
              aria-label="Refresh gateways"
              title="Refresh"
              onClick={() => void loadGateways(selectedSiteId)}
            >
              <Icon name="refresh" size={16} />
            </button>
          </div>
        </div>

        <ActiveFilterTags filters={gatewayFilters} />

        {gatewaysLoading ? (
          <div style={{ padding: 16 }}>
            <LoadingState label="Loading gateways" lines={4} />
          </div>
        ) : gatewaysError ? (
          <div style={{ padding: 16 }}>
            <ErrorState
              title="Couldn't load gateways"
              description={`${gatewaysError}. The Things Stack didn't respond. Nothing was changed.`}
              onRetry={() => void loadGateways(selectedSiteId)}
            />
          </div>
        ) : visibleGateways.length === 0 ? (
          <div style={{ padding: 16 }}>
            <EmptyState
              icon="gateway"
              title={gateways.length ? 'No gateways match this search' : 'No gateways found for this site'}
              description={
                gateways.length
                  ? 'Clear the search query or switch site filter to see all registered gateways.'
                  : 'Register a gateway in The Things Stack or accept an incoming connection request below.'
              }
            />
          </div>
        ) : (
          <>
            <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
              <table>
                <thead>
                  <tr>
                    <th>Gateway</th>
                    <th>Condition</th>
                    <th style={{ width: 112 }}>Signals</th>
                    <th>Protocol &amp; IP</th>
                    <th className="num">Uplinks / Downlinks</th>
                    <th>Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedGateways.map(gw => {
                    const status = evaluateResourceStatus({
                      connectionState: gw.connection_status,
                      lastSeenAt: gw.last_seen,
                      operatingLabel: gw.connection_status === 'online' ? 'Connected' : null,
                      alarmActive: Boolean(gw.error_message),
                      alarmMessage: gw.error_message,
                    });
                    return (
                      <tr key={gw.gateway_id}>
                        <td>
                          <ResourceIdentity
                            name={gw.name || gw.gateway_id}
                            technology="gateway"
                            identifier={gw.gateway_id}
                          />
                        </td>
                        <td>
                          <ConditionCell status={status} />
                        </td>
                        <td>
                          <SignalStrip signals={status.signals} />
                        </td>
                        <td>
                          <div>{gw.protocol || '—'}</div>
                          <span className="pi-identity-code">{gw.ip || 'No IP reported'}</span>
                        </td>
                        <td className="num">
                          {(gw.uplink_count ?? 0).toLocaleString()} / {(gw.downlink_count ?? 0).toLocaleString()}
                        </td>
                        <td>
                          <FreshnessStamp
                            freshness={status.freshness}
                            lastSeenAt={gw.last_seen}
                            reason="No gateway status received"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <InventoryPagination
              total={visibleGateways.length}
              page={gatewayPage}
              pageSize={gatewayPageSize}
              onPageChange={setGatewayPage}
              onPageSizeChange={setGatewayPageSize}
              noun="gateways"
            />
          </>
        )}
      </section>

      {/* Gateway Connection Requests / Approvals */}
      <section className="pi-inventory" aria-labelledby="approvalTitle" style={{ marginBottom: 24 }}>
        <div className="pi-inventory-header">
          <div>
            <h2 id="approvalTitle" style={{ margin: 0 }}>
              Gateway connection requests{' '}
              <span id="approvalCount" style={{ fontWeight: 400, fontSize: 12, color: 'var(--text2)' }}>
                {inbox ? `(${pendingCount} to review)` : ''}
              </span>
            </h2>
            <p>
              Review gateways refused by TTN. Requests stay blocked until you accept and register them.
            </p>
          </div>
          <button type="button" className="btn secondary" disabled={busy} onClick={() => void loadApprovals()}>
            <Icon name="refresh" />
            Refresh requests
          </button>
        </div>

        <div style={{ padding: '0 16px' }}>
          <ConnectionBanner
            tone={collectorError ? 'err' : inbox?.collector.active ? 'ok' : 'info'}
            title={inbox?.collector.active ? 'Connection monitoring active.' : 'Connection monitoring.'}
          >
            {collectorStatusText}
          </ConnectionBanner>
          {approvalMessage && (
            <ConnectionBanner
              tone={approvalError ? 'err' : 'ok'}
              onDismiss={() => setApprovalMessage('')}
            >
              {approvalMessage}
            </ConnectionBanner>
          )}
          <p className="muted" style={{ fontSize: 12, margin: '0 0 12px' }}>
            Requests cover all sites. UDP gateway EUIs are self-reported; verify the hardware before accepting. Rejection keeps an unregistered gateway blocked and records repeat attempts.
          </p>
        </div>

        <div className="pi-toolbar-bar" style={{ padding: '0 16px', alignItems: 'center', gap: 12 }}>
          <label htmlFor="approvalFilter" style={{ fontSize: 13, color: 'var(--text2)' }}>
            Show requests
          </label>
          <select
            id="approvalFilter"
            value={approvalFilter}
            onChange={e => setApprovalFilter(e.target.value as 'pending' | 'rejected' | 'accepted' | 'all')}
            style={{ height: 32, minHeight: 32 }}
          >
            <option value="pending">Needs review</option>
            <option value="rejected">Rejected</option>
            <option value="accepted">Accepted</option>
            <option value="all">All requests</option>
          </select>
        </div>

        <div className="table-wrap" style={{ border: 0, borderTop: '1px solid var(--border)' }}>
          <table>
            <thead>
              <tr>
                <th>Gateway identity</th>
                <th>Connection</th>
                <th>Attempts</th>
                <th>Last seen</th>
                <th>Status / decision</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {!inbox ? (
                <tr className="empty-row">
                  <td colSpan={6}>Loading connection requests…</td>
                </tr>
              ) : filteredCandidates.length === 0 ? (
                <tr className="empty-row">
                  <td colSpan={6}>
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
                      <td>
                        <code>{item.eui || item.observed_gateway_id || '—'}</code>
                        <small style={{ display: 'block', color: 'var(--text2)' }}>
                          {item.gateway_id || item.observed_gateway_id || 'Not registered yet'}
                        </small>
                        {item.reason && (
                          <small style={{ display: 'block', color: 'var(--text2)' }}>{item.reason}</small>
                        )}
                      </td>
                      <td>
                        <div>{item.protocol === 'udp' ? 'Semtech UDP' : 'Basics Station'}</div>
                        <small style={{ display: 'block', color: 'var(--text2)' }}>
                          {item.source_ip || 'Source IP not exposed by TTN'}
                        </small>
                      </td>
                      <td>
                        <div>{Number(item.seen_count ?? 0)}</div>
                        <small style={{ display: 'block', color: 'var(--text2)' }}>
                          First: {formatWhen(item.first_seen_at)}
                        </small>
                      </td>
                      <td>{formatWhen(item.last_seen_at)}</td>
                      <td>
                        <span className={statusPillClass(item.status)}>
                          {APPROVAL_LABELS[item.status] || item.status}
                        </span>
                        {item.decided_by && (
                          <small style={{ display: 'block', color: 'var(--text2)', marginTop: 4 }}>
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
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {canAccept && item.eui && (
                            <button
                              type="button"
                              className="btn primary small"
                              disabled={busy}
                              onClick={() => openReviewDialog(item)}
                            >
                              {item.status === 'registration_failed' || item.status === 'registering' ? 'Retry' : 'Accept'}
                            </button>
                          )}
                          {canReject && (
                            <button
                              type="button"
                              className="btn secondary small"
                              disabled={busy}
                              onClick={() => void handleReject(item)}
                            >
                              Reject
                            </button>
                          )}
                          {canKey && (
                            <button
                              type="button"
                              className="btn secondary small"
                              disabled={busy}
                              onClick={() => void handleCreateKey(item)}
                            >
                              Create connection key
                            </button>
                          )}
                        </div>
                        {!item.eui && canAccept && (
                          <small style={{ display: 'block', color: 'var(--text2)', marginTop: 4 }}>
                            No EUI available. Register manually in TTN.
                          </small>
                        )}
                        {item.status === 'registering' && (
                          <small style={{ display: 'block', color: 'var(--text2)', marginTop: 4 }}>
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

              <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                {reviewItem.protocol === 'udp'
                  ? 'UDP has no authentication. Requiring authentication means you must switch the gateway to Basics Station and configure a connection key before it can connect.'
                  : 'After acceptance, create a connection key here and configure it on your gateway. TTN will continue to refuse connections without valid credentials.'}
              </p>

              {formError && (
                <p role="alert" style={{ color: 'var(--red-text)', margin: 0, fontSize: 12 }}>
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
            <p className="muted" style={{ margin: '0 0 12px', fontSize: 12 }}>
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
              <p role="status" style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--green-text)' }}>
                {keyCopyMessage}
              </p>
            )}
          </div>
        </div>
      )}
    </>
  );
}
