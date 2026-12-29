import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enrollmentRoutes, closeEnrollment } from '../server/enrollment.mjs';

test('discovered nodes use the candidate fields consumed by the deployed enrollment list', async () => {
  const applicationId = 'enrollment-list-test';
  const created = new Date('2026-12-19T13:00:00Z');
  const checkedAt = '2026-12-19T13:05:00.000Z';
  const rows = [
    { application_id: applicationId, device_id: 'node-pending', dev_eui: '0102030405060708', join_eui: '1112131415161718', status: 'pending', created_at: created, last_seen_at: created, seen_count: 3, verified_key_hash: 'private', ttn_check: { complete: false, checked_at: checkedAt } },
    { application_id: applicationId, device_id: 'node-online', dev_eui: '2122232425262728', status: 'online', created_at: created, last_seen_at: created, seen_count: 1 },
    { application_id: 'other-application', device_id: 'node-other', dev_eui: '3132333435363738', status: 'pending' },
  ];
  const databaseKey = Symbol.for('pulse.database');
  const previousDatabase = globalThis[databaseKey];
  globalThis[databaseKey] = { pool: { async query(sql, params) {
    assert.match(sql, /WHERE application_id=\$1/);
    if (sql.includes('pulse.enrollment_candidates')) return { rows: rows.filter(row => row.application_id === params[0]) };
    assert.match(sql, /SELECT device_id, last_seen_at, placed FROM pulse.end_devices/);
    return { rows: params[0] === applicationId ? [{ device_id: 'node-online', last_seen_at: new Date(), placed: true }] : [] };
  } } };
  const windows = (globalThis[Symbol.for('pulse.enrollment')] ||= new Map());
  windows.set(applicationId, { expires: Date.now() + 600000, opened_by: 'admin', discovered: ['0102030405060708'], rejected: [], running: true });
  const routes = new Map();
  enrollmentRoutes((method, path, handler) => routes.set(`${method} ${path}`, handler));
  const getStatus = routes.get('GET /applications/{application_id}/enrollment');
  const context = id => ({ params: { application_id: id }, session: { is_admin: true } });
  try {
    const status = await getStatus(context(applicationId));
    assert.equal(status.quota_used, 1);
    const pending = status.candidates.filter(row => ['pending', 'registration_failed', 'registering'].includes(row.status));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].dev_eui, '0102030405060708');
    assert.equal(pending[0].device_id, 'node-pending');
    assert.equal(pending[0].join_eui, '1112131415161718');
    assert.equal(pending[0].first_seen_at, created);
    assert.equal(pending[0].local_device_id, null);
    assert.equal(pending[0].connection_state, null);
    assert.equal(pending[0].ttn_checked_at, checkedAt);
    assert.equal(pending[0].ids.dev_eui, pending[0].dev_eui);
    assert.equal(Object.hasOwn(pending[0], 'verified_key_hash'), false);
    assert.deepEqual(status.candidates, status.enrollment_candidates);
    const online = status.candidates.find(row => row.device_id === 'node-online');
    assert.equal(online.local_device_id, 'node-online');
    assert.equal(online.connection_state, 'online');
    assert.equal(online.ttn_checked_at, null);
    assert.equal(status.candidates.some(row => row.device_id === 'node-other'), false);
    const empty = await getStatus(context('empty-application'));
    assert.deepEqual(empty.candidates, []);
    assert.deepEqual(empty.enrollment_candidates, []);
  } finally {
    closeEnrollment(applicationId);
    windows.delete(applicationId);
    windows.delete('empty-application');
    if (previousDatabase === undefined) delete globalThis[databaseKey];
    else globalThis[databaseKey] = previousDatabase;
  }
});
