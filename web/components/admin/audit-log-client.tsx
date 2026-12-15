'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { pulse, requestJson } from '@/lib/api-client';

type AuditEvent = {
  id?: string;
  created_at: string;
  actor: string;
  action: string;
  target_type?: string | null;
  target_id?: string | null;
  application_id?: string | null;
  message?: string | null;
};

export default function AuditLogClient() {
  const [search, setSearch] = useState('');
  const [actor, setActor] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [rows, setRows] = useState<AuditEvent[]>([]);
  const [message, setMessage] = useState('Loading audit log…');
  const [loading, setLoading] = useState(false);

  const buildQuery = useCallback(
    (s = search, a = actor, f = fromDate, t = toDate, format?: string) => {
      const params = new URLSearchParams();
      if (s.trim()) params.set('search', s.trim());
      if (a.trim()) params.set('actor', a.trim());
      if (f) params.set('after', `${f}T00:00:00Z`);
      if (t) params.set('before', `${t}T23:59:59Z`);
      if (format) params.set('format', format);
      return params.toString();
    },
    [search, actor, fromDate, toDate],
  );

  const load = useCallback(async (queryString: string) => {
    setLoading(true);
    try {
      const base = pulse('audit_events');
      const data = await requestJson<{ audit_events?: AuditEvent[] }>(`${base}${queryString ? `?${queryString}` : ''}`);
      const records = Array.isArray(data.audit_events) ? data.audit_events : [];
      setRows(records);
      setMessage(`${records.length} events`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Unable to load audit log.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load('');
  }, [load]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void load(buildQuery());
  }

  function onReset() {
    setSearch('');
    setActor('');
    setFromDate('');
    setToDate('');
    void load('');
  }

  const exportQuery = buildQuery(search, actor, fromDate, toDate, 'csv');

  return (
    <>
      <section className="header">
        <p className="eyebrow">Management workspace</p>
        <h1>Audit log</h1>
        <p>Review changes to your buildings, devices and access settings.</p>
      </section>

      <form className="toolbar" id="auditFilters" onSubmit={onSubmit}>
        <label>
          Search{' '}
          <input
            name="search"
            placeholder="Action, target or message"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </label>
        <label>
          Actor{' '}
          <input name="actor" placeholder="Any actor" value={actor} onChange={e => setActor(e.target.value)} />
        </label>
        <label>
          From <input type="date" name="from_date" value={fromDate} onChange={e => setFromDate(e.target.value)} />
        </label>
        <label>
          To <input type="date" name="to_date" value={toDate} onChange={e => setToDate(e.target.value)} />
        </label>
        <button className="primary" type="submit" disabled={loading}>
          Apply filters
        </button>
        <button type="button" className="secondary" onClick={onReset} disabled={loading}>
          Reset
        </button>
        <a id="auditExport" className="btn secondary" href={`${pulse('audit_events')}?${exportQuery}`}>
          Export CSV
        </a>
      </form>

      <div className="card">
        <h2>Recent activity</h2>
        <p id="auditMessage" role="status">
          {message}
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody id="auditRows">
              {rows.length ? (
                rows.map((record, index) => (
                  <tr key={record.id ?? `${record.created_at}-${index}`}>
                    <td>{record.created_at ? new Date(record.created_at).toLocaleString() : '—'}</td>
                    <td>{record.actor}</td>
                    <td>{record.action}</td>
                    <td>
                      {record.target_type} {record.target_id}
                    </td>
                    <td>{record.message || '—'}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={5}>No activity matches these filters.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
