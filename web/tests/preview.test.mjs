import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewDatabaseUrl, startPreviewStack } from '../server/preview.mjs';

test('preview database selection preserves credentials and refuses live database names', () => {
  const source = 'postgres://demo:secret@localhost:5544/ttn_lorawan';
  assert.equal(previewDatabaseUrl(undefined, source), 'postgres://demo:secret@localhost:5544/pulse_preview');
  assert.throws(() => previewDatabaseUrl(source), /own database/);
  assert.throws(() => previewDatabaseUrl('postgres://localhost/postgres'), /own database/);
  assert.throws(() => previewDatabaseUrl('http://localhost/pulse_preview'), /own database/);
  assert.equal(new URL(previewDatabaseUrl('postgres://localhost/pulse_preview_test')).pathname, '/pulse_preview_test');
});

test('local preview OAuth signs in only to the preview callback and rejects radio writes', async t => {
  const pulseUrl = 'http://localhost:3001';
  const { server, url } = await startPreviewStack(pulseUrl);
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const callback = `${pulseUrl}/oauth/callback`;
  const authorize = new URL(`${url}/oauth/authorize`);
  authorize.search = new URLSearchParams({ client_id: 'pulse', redirect_uri: callback, state: 'test-state' });
  const redirect = await fetch(authorize, { redirect: 'manual' });
  const location = new URL(redirect.headers.get('location'));
  assert.equal(redirect.status, 302);
  assert.equal(location.origin, pulseUrl);
  assert.equal(location.searchParams.get('state'), 'test-state');
  authorize.searchParams.set('redirect_uri', 'https://example.com/oauth/callback');
  assert.equal((await fetch(authorize, { redirect: 'manual' })).status, 400);
  const tokenRequest = { method: 'POST', headers: { Authorization: `Basic ${Buffer.from('pulse:pulse-preview').toString('base64')}` }, body: new URLSearchParams({ grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: callback }) };
  const tokens = await (await fetch(`${url}/oauth/token`, tokenRequest)).json();
  assert.ok(tokens.access_token);
  assert.equal((await fetch(`${url}/oauth/token`, tokenRequest)).status, 400, 'authorization codes cannot be replayed');
  const headers = { Authorization: `Bearer ${tokens.access_token}` };
  const applications = await (await fetch(`${url}/api/v3/applications`, { headers })).json();
  assert.equal(applications.applications[0].ids.application_id, 'preview-campus');
  assert.equal((await fetch(`${url}/api/v3/applications`)).status, 401);
  const devices = await (await fetch(`${url}/api/v3/applications/preview-campus/devices`, { headers })).json();
  assert.equal(devices.end_devices.length, 5);
  assert.equal((await fetch(`${url}/api/v3/as/applications/preview-campus/devices/preview-sensor-1/down/push`, { method: 'POST', headers })).status, 403);
  const stats = await (await fetch(`${url}/api/v3/gs/gateways/connection/stats`, { method: 'POST', headers })).json();
  assert.equal(Object.keys(stats.entries).length, 2);
});
