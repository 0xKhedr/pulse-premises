'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from '@/components/layout/site-context';
import { loadPremises } from '@/components/premises/data';

/** A place a new node can be assigned to: a site, a floor or a zone. */
type ProvisionLocation = {
  level: 'site' | 'floor' | 'zone';
  site_id: string;
  site: string;
  building?: string | null;
  floor_id?: string | null;
  floor?: string | null;
  zone_id?: string | null;
  zone?: string | null;
};

type ProvisionProfile = {
  ids: { profile_id: string };
  profile_code: string;
  profile_name: string;
  profile_version?: number;
  node_type?: string;
  payload_encoder_key?: string;
  uplink_interval_seconds?: number;
  status?: string;
  enabled?: boolean;
};

type ProvisionOptionsResponse = {
  profile_count?: number;
  profiles?: ProvisionProfile[];
  node_types?: string[];
  locations?: ProvisionLocation[];
};

type BulkImportResponse = {
  imported?: number;
  errors?: Array<{ row?: number; error?: string } | string>;
  message?: string;
};

export default function ProvisionOptionsClient() {
  const { siteId } = useSite();
  const [data, setData] = useState<ProvisionOptionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [showRawJson, setShowRawJson] = useState(false);
  const [copied, setCopied] = useState(false);

  // Bulk import modal state
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<{
    tone: 'info' | 'good' | 'warn' | 'bad';
    text: string;
  } | null>(null);
  const [bulkUploading, setBulkUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadProvisionOptions = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [profilesResp, premises] = await Promise.all([
        requestJson<{ profiles?: ProvisionProfile[] }>(`${pulse('profiles')}?active=true`),
        siteId ? loadPremises(siteId, 'dashboard') : Promise.resolve(null),
      ]);
      const profiles = profilesResp.profiles ?? [];
      const nodeTypes = [...new Set(profiles.map(p => p.node_type).filter((v): v is string => Boolean(v)))].sort();
      const locations: ProvisionLocation[] = [];
      if (premises) {
        const buildings = new Map(premises.buildings.map(b => [b.id, b.name]));
        const floors = new Map(premises.floors.map(f => [f.id, f]));
        locations.push({ level: 'site', site_id: premises.site.id, site: premises.site.name });
        for (const floor of premises.floors) {
          locations.push({
            level: 'floor',
            site_id: premises.site.id,
            site: premises.site.name,
            building: buildings.get(floor.building_id) ?? null,
            floor_id: floor.id,
            floor: floor.name,
          });
        }
        for (const zone of premises.zones) {
          const floor = zone.floor_id ? floors.get(zone.floor_id) : null;
          locations.push({
            level: 'zone',
            site_id: premises.site.id,
            site: premises.site.name,
            building: floor ? buildings.get(floor.building_id) ?? null : null,
            floor_id: zone.floor_id ?? null,
            floor: floor?.name ?? null,
            zone_id: zone.id,
            zone: zone.name,
          });
        }
      }
      setData({ profile_count: profiles.length, profiles, node_types: nodeTypes, locations });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load provisioning options.');
    } finally {
      setLoading(false);
    }
  }, [siteId]);

  useEffect(() => {
    void loadProvisionOptions();
  }, [loadProvisionOptions]);

  useEffect(() => {
    if (!bulkOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBulkOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bulkOpen]);

  const counts = useMemo(() => {
    const locations = data?.locations || [];
    return {
      nodeTypeCount: (data?.node_types || []).length,
      profileCount: data?.profile_count ?? (data?.profiles || []).length,
      siteCount: locations.filter(l => l.level === 'site').length,
      floorCount: locations.filter(l => l.level === 'floor').length,
      zoneCount: locations.filter(l => l.level === 'zone').length,
    };
  }, [data]);

  const filteredLocations = useMemo(() => {
    const q = search.trim().toLowerCase();
    const locations = data?.locations || [];
    if (!q) return locations;
    return locations.filter(l => [l.site, l.building, l.floor, l.zone, l.site_id, l.floor_id, l.zone_id].some(v => String(v ?? '').toLowerCase().includes(q)));
  }, [data, search]);

  const rawJsonText = useMemo(() => (data ? JSON.stringify(data, null, 2) : ''), [data]);

  async function handleCopyJson() {
    if (!rawJsonText) return;
    try {
      await navigator.clipboard.writeText(rawJsonText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  function openBulkModal() {
    setBulkStatus(null);
    setBulkOpen(true);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleBulkSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!siteId) {
      setBulkStatus({ tone: 'bad', text: 'Select a site in the sidebar first.' });
      return;
    }
    const file = fileInputRef.current?.files?.[0];
    if (!file) {
      setBulkStatus({ tone: 'bad', text: 'Please select a CSV file first.' });
      return;
    }

    const formData = new FormData();
    formData.append('file', file);

    setBulkUploading(true);
    setBulkStatus({ tone: 'info', text: 'Uploading CSV…' });
    try {
      const result = await requestJson<BulkImportResponse>(pulse('applications', siteId, 'devices', 'import'), {
        method: 'POST',
        body: formData,
      });
      const errs = (result.errors || []).map(item => (typeof item === 'string' ? item : `Row ${item.row}: ${item.error}`));
      if (!errs.length) {
        setBulkStatus({
          tone: 'good',
          text: `Successfully imported ${result.imported ?? 0} device(s).`,
        });
        await loadProvisionOptions();
      } else if ((result.imported ?? 0) > 0) {
        setBulkStatus({
          tone: 'warn',
          text: `Imported ${result.imported ?? 0} device(s), ${errs.length} row(s) failed: ${errs.slice(0, 3).join('; ')}`,
        });
        await loadProvisionOptions();
      } else {
        setBulkStatus({ tone: 'bad', text: `Import failed: ${errs.slice(0, 3).join('; ')}` });
      }
    } catch (err) {
      setBulkStatus({ tone: 'bad', text: err instanceof Error ? err.message : 'Error uploading file.' });
    } finally {
      setBulkUploading(false);
    }
  }

  return (
    <>
      <section className="header">
        <p className="eyebrow">Device setup &amp; LoRaWAN provisioning</p>
        <h1>Provisioning options</h1>
        <p>
          Admin-readable view of the node types, active sensor profiles and premises locations
          (sites, floors and zones) offered to LILYGO devices during provisioning.
        </p>
      </section>

      <div className="toolbar">
        <button type="button" onClick={() => void loadProvisionOptions()} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
        <button type="button" className="success" onClick={openBulkModal}>
          Bulk Import CSV
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => setShowRawJson(prev => !prev)}
        >
          {showRawJson ? 'Hide Raw JSON' : 'Show Raw JSON'}
        </button>
        {data && (
          <button type="button" className="secondary" onClick={() => void handleCopyJson()}>
            {copied ? 'Copied JSON' : 'Copy JSON'}
          </button>
        )}
        <input
          type="search"
          placeholder="Filter site, building, floor, zone…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          style={{ marginLeft: 'auto', minWidth: 240 }}
        />
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 16,
          marginBottom: 22,
        }}
      >
        <div className="summary-card">
          <div className="label">Node Types</div>
          <div className="value">
            {loading ? '—' : counts.nodeTypeCount}
          </div>
          <div className="hint">Available LILYGO firmware categories</div>
        </div>

        <div className="summary-card">
          <div className="label">Active Profiles</div>
          <div className="value">
            {loading ? '—' : counts.profileCount}
          </div>
          <div className="hint">Provisionable sensor profiles</div>
        </div>

        <div className="summary-card">
          <div className="label">Sites</div>
          <div className="value">{loading ? '—' : counts.siteCount}</div>
          <div className="hint">One per TTN application</div>
        </div>

        <div className="summary-card">
          <div className="label">Floors</div>
          <div className="value">{loading ? '—' : counts.floorCount}</div>
          <div className="hint">Floors nodes can be assigned to</div>
        </div>

        <div className="summary-card">
          <div className="label">Zones</div>
          <div className="value">{loading ? '—' : counts.zoneCount}</div>
          <div className="hint">Site and floor zones</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 22 }}>
        <h2>Available Node Types</h2>
        <p className="muted">These are the node categories that LILYGO devices can register as.</p>
        {loading ? (
          <div className="empty-state">Loading…</div>
        ) : !(data?.node_types || []).length ? (
          <div className="empty-state">No node types found.</div>
        ) : (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
            {(data?.node_types || []).map(type => (
              <span key={type} className="status-pill info">
                {type}
              </span>
            ))}
          </div>
        )}
      </div>

      {data?.profiles && data.profiles.length > 0 && (
        <div className="card" style={{ marginBottom: 22 }}>
          <h2>Provisionable Sensor Profiles</h2>
          <p className="muted">
            Active sensor profiles advertised in <code>/provision-options</code>.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Profile</th>
                  <th>Code</th>
                  <th>Node Type</th>
                  <th>Encoder</th>
                  <th>Uplink Interval</th>
                </tr>
              </thead>
              <tbody>
                {data.profiles.map(p => (
                  <tr key={p.ids.profile_id}>
                    <td><code>{p.ids.profile_id}</code></td>
                    <td>
                      <strong>{p.profile_name}</strong>
                      {p.profile_version ? (
                        <span className="muted"> v{p.profile_version}</span>
                      ) : null}
                    </td>
                    <td>
                      <code>{p.profile_code}</code>
                    </td>
                    <td>{p.node_type || '—'}</td>
                    <td>
                      <code>{p.payload_encoder_key || '—'}</code>
                    </td>
                    <td>
                      {p.uplink_interval_seconds ? `${p.uplink_interval_seconds}s` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card" style={{ marginBottom: 22 }}>
        <h2>Provisioning locations</h2>
        <p className="muted">
          A provisioning request names one of <code>site_id</code>, <code>floor_id</code>,{' '}
          <code>zone_id</code> or <code>asset_id</code>; the node is placed there.
        </p>

        {loading ? (
          <div className="empty-state">Loading provisioning options…</div>
        ) : error ? (
          <div className="status bad">{error}</div>
        ) : filteredLocations.length === 0 ? (
          <div className="empty-state">
            {search.trim() ? 'No locations match your filter.' : 'No sites yet. Create one in Premises, then refresh this page.'}
          </div>
        ) : (
          <div className="table-wrap" style={{ marginTop: 14 }}>
            <table>
              <thead>
                <tr>
                  <th>Location</th>
                  <th>Level</th>
                  <th>Send</th>
                </tr>
              </thead>
              <tbody>
                {filteredLocations.map(l => (
                  <tr key={`${l.level}-${l.zone_id ?? l.floor_id ?? l.site_id}`}>
                    <td>{[l.site, l.building, l.floor, l.zone].filter(Boolean).join(' › ')}</td>
                    <td>
                      <span className="status-pill info">{l.level}</span>
                    </td>
                    <td>
                      <code>{l.level === 'zone' ? `zone_id=${l.zone_id}` : l.level === 'floor' ? `floor_id=${l.floor_id}` : `site_id=${l.site_id}`}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showRawJson && (
        <div className="card">
          <h2>Raw API Data</h2>
          <p className="muted">
            Original JSON returned by <code>GET /provision-options</code> for LILYGO provisioning.
          </p>
          <pre id="rawJson" style={{ maxHeight: 460, overflow: 'auto' }}>
            {rawJsonText || 'No data loaded.'}
          </pre>
        </div>
      )}

      {bulkOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Bulk Provision Devices"
          onClick={event => {
            if (event.target === event.currentTarget) setBulkOpen(false);
          }}
        >
          <div className="modal-card" style={{ maxWidth: 480, width: '92vw' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 10,
              }}
            >
              <h2 style={{ margin: 0 }}>Bulk Provision Devices</h2>
              <button
                type="button"
                className="secondary"
                aria-label="Close bulk import"
                onClick={() => setBulkOpen(false)}
              >
                ×
              </button>
            </div>
            <p className="muted">
              Upload a CSV with headers:{' '}
              <code>dev_eui, profile_id, building, floor, zone, app_key, name</code> (zone, app_key and name optional)
            </p>
            <form onSubmit={handleBulkSubmit} style={{ display: 'grid', gap: 14 }}>
              <input ref={fileInputRef} type="file" accept=".csv" />
              {bulkStatus && (
                <div
                  role="status"
                  className={`status ${bulkStatus.tone === 'warn' ? 'bad' : bulkStatus.tone}`}
                >
                  {bulkStatus.text}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setBulkOpen(false)}
                  disabled={bulkUploading}
                >
                  Cancel
                </button>
                <button type="submit" className="success" disabled={bulkUploading}>
                  {bulkUploading ? 'Uploading…' : 'Upload'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
