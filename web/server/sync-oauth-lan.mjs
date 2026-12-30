import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function lanOrigins(interfaces, hostname) {
  const hosts = new Set();
  for (const name of ['eth0', 'wlan0']) {
    for (const { address, internal } of interfaces[name] ?? []) {
      if (internal || !isIPv4(address)) continue;
      if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) hosts.add(address);
    }
  }
  if (hosts.size && /^[a-z0-9][a-z0-9-]*\.local$/.test(hostname ?? '')) hosts.add(hostname);
  // A browser on the Pi can sign in even when both LAN interfaces are down.
  hosts.add('localhost');
  return [...hosts].sort().map(host => 'http://' + host + ':8000');
}

// Track exactly which entries we added, independently for login and logout.
export function reconcile(current, managed, desired) {
  const manual = (current ?? []).filter(uri => !managed.includes(uri));
  const added = desired.filter(uri => !manual.includes(uri));
  return { all: [...manual, ...added], added };
}

export async function sync(client, origins) {
  await client.query('BEGIN');
  try {
    const { rows: [app] } = await client.query(
      "SELECT id, redirect_uris, logout_redirect_uris FROM public.clients WHERE client_id='pulse' AND deleted_at IS NULL FOR UPDATE",
    );
    if (!app) throw new Error('Pulse OAuth client missing');
    const { rows: [prior] } = await client.query('SELECT * FROM pulse.oauth_lan WHERE singleton');
    const sameClient = prior?.client_uuid === app.id;
    const login = reconcile(app.redirect_uris, sameClient ? prior.login : [], origins.map(origin => origin + '/oauth/callback'));
    const logout = reconcile(app.logout_redirect_uris, sameClient ? prior.logout : [], origins);
    const changed = await client.query(
      `UPDATE public.clients SET redirect_uris=$1, logout_redirect_uris=$2, updated_at=now()
       WHERE id=$3 AND (redirect_uris IS DISTINCT FROM $1 OR logout_redirect_uris IS DISTINCT FROM $2)`,
      [login.all, logout.all, app.id],
    );
    await client.query(
      `INSERT INTO pulse.oauth_lan(singleton,client_uuid,origins,login,logout,refreshed_at)
       VALUES(true,$1,$2,$3,$4,now()) ON CONFLICT(singleton) DO UPDATE SET
       client_uuid=$1, origins=$2, login=$3, logout=$4, refreshed_at=now()`,
      [app.id, origins, login.added, logout.added],
    );
    await client.query('COMMIT');
    if (changed.rowCount) console.log('Pulse LAN redirects updated:', origins);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function run() {
  const client = new pg.Client({ connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS pulse.oauth_lan (
      singleton boolean PRIMARY KEY CHECK (singleton), client_uuid uuid NOT NULL,
      origins text[] NOT NULL, login text[] NOT NULL, logout text[] NOT NULL,
      refreshed_at timestamptz NOT NULL)`);
    do {
      const clear = process.argv.includes('--clear');
      await sync(client, clear ? [] : lanOrigins(networkInterfaces(), process.env.PULSE_MDNS_NAME));
      if (clear || process.argv.includes('--once')) break;
      await sleep(15000);
    } while (true);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => { console.error('Pulse LAN sync failed:', error.message); process.exitCode = 1; });
}
