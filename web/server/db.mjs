import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { databaseUrl } from './config.mjs';

// One pool per process; Next route bundles and server.mjs share it through globalThis.
const key = Symbol.for('pulse.database');

function state() {
  if (!globalThis[key]) {
    const pool = new pg.Pool({ connectionString: databaseUrl(), max: 10 });
    pool.on('error', error => console.error('PostgreSQL connection error:', error.message));
    globalThis[key] = { pool, ready: null };
  }
  return globalThis[key];
}

/** Creates the pulse schema and seeds the device library once. */
export function ready() {
  const current = state();
  current.ready ??= (async () => {
    const schema = readFileSync(path.join(process.cwd(), 'server/schema.sql'), 'utf8');
    await current.pool.query(schema);
    const { seed } = await import('./seeds.mjs');
    await seed();
  })().catch(error => {
    current.ready = null;
    throw error;
  });
  return current.ready;
}

/** The connection for the current transaction, if any (see transaction()). */
const transactionKey = Symbol.for('pulse.database.transaction');
const transactions = (globalThis[transactionKey] ||= new AsyncLocalStorage());

export async function query(sql, params = []) {
  const client = transactions.getStore() ?? state().pool;
  return (await client.query(sql, params)).rows;
}
export async function one(sql, params = []) {
  return (await query(sql, params))[0];
}

/** Runs callback in a transaction; query() inside it uses the same connection. */
export async function transaction(callback) {
  if (transactions.getStore()) return callback();
  const client = await state().pool.connect();
  try {
    await client.query('BEGIN');
    const result = await transactions.run(client, callback);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const identifier = value => {
  if (!/^[a-z_][a-z_0-9]*$/.test(value)) throw new Error(`Invalid SQL identifier ${value}`);
  return `"${value}"`;
};
const table = name => `pulse.${identifier(name)}`;
const hasColumn = { updated_at: name => !['uplink_messages', 'audit_events'].includes(name) };

/** Inserts a row (setting created_at/updated_at like TTS) and returns it. */
export async function insert(name, row) {
  const values = { created_at: new Date(), ...(hasColumn.updated_at(name) ? { updated_at: new Date() } : {}), ...row };
  const entries = Object.entries(values).filter(([, value]) => value !== undefined);
  return one(`INSERT INTO ${table(name)} (${entries.map(([column]) => identifier(column)).join(',')}) VALUES (${entries.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, entries.map(([, value]) => value));
}

/** Updates the row with the given id (setting updated_at) and returns it. */
export async function update(name, id, row) {
  const entries = Object.entries({ ...row, updated_at: new Date() }).filter(([, value]) => value !== undefined);
  return one(`UPDATE ${table(name)} SET ${entries.map(([column], index) => `${identifier(column)}=$${index + 1}`).join(',')} WHERE id=$${entries.length + 1} RETURNING *`, [...entries.map(([, value]) => value), id]);
}

export async function remove(name, id) {
  await query(`DELETE FROM ${table(name)} WHERE id=$1`, [id]);
}

export const pick = (data, keys) => Object.fromEntries(keys.filter(key => data != null && Object.hasOwn(data, key)).map(key => [key, data[key]]));

export async function closeDatabase() {
  const current = globalThis[key];
  delete globalThis[key];
  await current?.pool.end();
}
