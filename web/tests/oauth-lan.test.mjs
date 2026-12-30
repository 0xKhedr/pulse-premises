import assert from 'node:assert/strict';
import test from 'node:test';
import { lanOrigins, reconcile } from '../server/sync-oauth-lan.mjs';
import { browserOrigins } from '../server/oauth-origins.mjs';
import { startLogin, finishLogin, logout } from '../server/auth.mjs';
import pg from 'pg';

const wifi = 'http://192.168.43.49:8000';
const wired = 'http://10.44.0.210:8000';
const fixed = 'http://192.168.8.8:8000';
const mdns = 'http://raspberrypi-210.local:8000';
const local = 'http://localhost:8000';

test('localhost works offline without enabling mDNS or arbitrary loopback hosts', () => {
  assert.deepEqual(lanOrigins({ lo: [{ address: '127.0.0.1', internal: true }] }, 'raspberrypi-210.local'), [local]);
});

test('LAN addresses are limited to private physical interfaces and configured mDNS name', () => {
  const interfaces = {
    eth0: [{ address: '10.44.0.210' }, { address: '2001:db8::1' }],
    wlan0: [{ address: '192.168.43.49' }, { address: '8.8.8.8' }],
    docker0: [{ address: '172.17.0.1' }],
  };
  assert.deepEqual(lanOrigins(interfaces, 'raspberrypi-210.local'), [wired, wifi, local, mdns]);
  assert.deepEqual(lanOrigins({ wlan0: [{ address: '172.16.5.2' }] }, 'evil.example.com'), ['http://172.16.5.2:8000', local]);
});

test('moving networks removes only previously managed redirects', () => {
  const manual = [fixed, local];
  const initial = reconcile(manual, [], [fixed, wifi, local]);
  assert.deepEqual(initial.added, [wifi]);
  const moved = reconcile([...initial.all, mdns], initial.added, [wired, mdns]);
  assert.deepEqual(moved, { all: [...manual, mdns, wired], added: [wired] });
  assert.deepEqual(reconcile(moved.all, moved.added, [wired, mdns]), moved);
  assert.deepEqual(reconcile(moved.all, moved.added, []).all, [...manual, mdns]);
});

test('login, exchange and logout use the approved browser address, not forwarded headers', async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, { PULSE_DYNAMIC_OAUTH: 'true', PREVIEW_MODE: 'false', PULSE_URL: fixed, TTS_PUBLIC_URL: 'http://192.168.8.8:1885', TTS_URL: 'http://stack:1885' });
  t.mock.method(pg.Pool.prototype, 'query', async (sql, [origin]) => {
    assert.match(sql, /refreshed_at/);
    return { rows: [wifi, wired, mdns, local].includes(origin) ? [{}] : [] };
  });
  const req = (host, path = '/oauth/login', cookie = '') => new Request('http://internal:8000' + path, { headers: { host, cookie, 'x-forwarded-host': 'untrusted.example:8000' } });
  for (const origin of [wifi, wired, mdns, fixed, local]) {
    const host = new URL(origin).host;
    const response = await startLogin(req(host));
    const destination = new URL(response.headers.get('location'));
    assert.equal(destination.origin, origin.replace(':8000', ':1885'));
    assert.equal(destination.searchParams.get('redirect_uri'), origin + '/oauth/callback');
    const loggedOut = new URL((await logout(req(host))).headers.get('location'));
    assert.equal(loggedOut.origin, destination.origin);
    assert.equal(loggedOut.searchParams.get('post_logout_redirect_uri'), origin);
  }
  for (const host of ['localhost:3000', 'localhost.example:8000', 'bad.example:8000', '192.168.43.50:8000', '192.168.43.49:80', 'attacker@192.168.43.49:8000']) {
    assert.equal((await startLogin(req(host))).status, 421);
    assert.equal((await finishLogin(req(host))).status, 421);
    assert.equal((await logout(req(host))).status, 421);
  }
  const token = t.mock.method(globalThis, 'fetch', async () => { throw new Error('stop before exchange'); });
  for (const origin of [wifi, local]) {
    const host = new URL(origin).host;
    const login = await startLogin(req(host));
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await assert.rejects(finishLogin(req(host, '/oauth/callback?state=' + state + '&code=test', cookie)), /stop before exchange/);
    const [url, options] = token.mock.calls.at(-1).arguments;
    assert.equal(url, 'http://stack:1885/oauth/token');
    assert.equal(options.body.get('redirect_uri'), origin + '/oauth/callback');
  }
  const host = new URL(wifi).host;
  process.env.PREVIEW_MODE = 'true';
  assert.equal((await browserOrigins(req(host))).pulse, fixed);
  process.env.PREVIEW_MODE = 'false';
  process.env.PULSE_DYNAMIC_OAUTH = 'false';
  assert.equal((await browserOrigins(req(host))).pulse, fixed);
});
