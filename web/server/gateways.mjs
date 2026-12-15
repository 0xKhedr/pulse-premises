import { open, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, integer, journalDirectory } from './config.mjs';
import { insert, one, query, transaction, update } from './db.mjs';
import { check, notFound, number } from './errors.mjs';
import { validId } from './ids.mjs';
import { maskPaths, placementMessage, premisesIndex, resolvePlacement } from './premises.mjs';
import { enc, isNotFound, tts } from './tts.mjs';

// Pulse's part of a gateway: the site (application) and floor it is placed on.
// TTS keeps the gateway itself (name, EUI, frequency plan, antennas, status).
// The inbox lists gateways that tried to connect without being registered,
// read from the stack's connection journal (see linux/stack-journal.awk).

function gatewayMessage(row, index) {
  return {
    ids: { gateway_id: row.gateway_id },
    created_at: row.created_at,
    updated_at: row.updated_at,
    application_ids: { application_id: row.application_id },
    placement: placementMessage(row, index),
  };
}

async function requireGateway(context, gatewayId) {
  try {
    return await tts(context.session, 'GET', `/api/v3/gateways/${enc(gatewayId)}?field_mask=ids`);
  } catch (error) {
    if (isNotFound(error)) throw notFound('gateway');
    throw error;
  }
}

// --- Connection journal ---
const collector = (globalThis[Symbol.for('pulse.gateway.collector')] ||= { last_checked_at: null, error: null });
const gatewayIdPattern = /^[a-z0-9](?:[a-z0-9-]{1,34}[a-z0-9])$/;

export function parseGatewayFailure(entry) {
  const namespace = String(entry.namespace || '');
  const entryPath = String(entry['http.path'] || entry.path || '');
  const station = namespace.includes('semtechws') || entryPath.includes('/traffic/') || entryPath === '/router-info';
  if (namespace !== 'gatewayserver/io/udp' && !station) return null;
  const error = String(entry.error || '').toLowerCase();
  let reason;
  if (['gateway_not_found', 'gateway_eui_not_found', 'not_registered'].some(code => error.includes(code))) reason = 'Gateway is not registered in TTS';
  else if (['unauthenticated', 'no_auth_provided', 'invalid_authorization', 'invalid_api_key', 'permission_denied', 'require_authenticated', 'not_authorized', 'no_gateway_rights'].some(code => error.includes(code))) reason = 'TTS refused gateway authentication or access';
  else return null;
  let eui = String(entry.gateway_eui || '').replace(/[:-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{16}$/.test(eui)) eui = entryPath.match(/eui-([a-f0-9]{16})(?:\/|$)/i)?.[1]?.toUpperCase() || '';
  let observed = String(entry.gateway_uid || '').split('@')[0];
  if (!gatewayIdPattern.test(observed)) observed = '';
  if (!eui && !observed) return null;
  const address = String(entry.remote_addr || entry['http.remote_addr'] || '');
  const source = address.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return { identity: eui ? `eui:${eui}` : `id:${observed}`, eui: eui || null, observed_gateway_id: observed || null, protocol: station ? 'basic_station' : 'udp', source_ip: isIP(address) ? address : isIP(source) ? source : null, reason };
}

/** Reads new journal lines into gateway candidates (runs every 3 s). */
export async function collectGatewayAttempts() {
  const directory = journalDirectory();
  if (!directory) return;
  try {
    for (const name of ['attempts.previous', 'attempts.current']) {
      let handle;
      try { handle = await open(path.join(directory, name), 'r'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      let content;
      try {
        const buffer = Buffer.alloc(2 * 1024 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        content = buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await handle.close(); }
      const lines = content.split('\n');
      lines.pop();
      const cursors = new Map((await query('SELECT boot_id, sequence FROM pulse.gateway_journal_cursors')).map(row => [row.boot_id, Number(row.sequence)]));
      await transaction(async () => {
        for (const line of lines) {
          if (line.length > 65536) continue;
          const [boot, seq, epoch, ...parts] = line.split('\t');
          const sequence = Number(seq);
          if (!/^[a-z0-9-]{1,80}$/i.test(boot) || !Number.isSafeInteger(sequence) || sequence < 1 || (cursors.get(boot) ?? 0) >= sequence) continue;
          let entry, seen;
          try { entry = JSON.parse(parts.join('\t')); seen = new Date(Number(epoch) * 1000); } catch { continue; }
          const failure = parseGatewayFailure(entry);
          if (failure) {
            const existing = await one('SELECT * FROM pulse.gateway_candidates WHERE identity=$1', [failure.identity]);
            if (existing) await update('gateway_candidates', existing.id, { last_seen_at: seen > existing.last_seen_at ? seen : existing.last_seen_at, seen_count: existing.seen_count + 1, source_ip: failure.source_ip ?? existing.source_ip, reason: failure.reason, protocol: failure.protocol });
            else if ((await one('SELECT count(*)::int AS n FROM pulse.gateway_candidates')).n < integer('GATEWAY_APPROVAL_MAX_CANDIDATES', 500)) await insert('gateway_candidates', { ...failure, first_seen_at: seen, last_seen_at: seen, seen_count: 1, status: 'pending' });
          }
          cursors.set(boot, sequence);
          await query('INSERT INTO pulse.gateway_journal_cursors (created_at, updated_at, boot_id, sequence) VALUES (now(), now(), $1, $2) ON CONFLICT (boot_id) DO UPDATE SET sequence=excluded.sequence, updated_at=now()', [boot, sequence]);
        }
      });
    }
    collector.error = null;
    collector.last_checked_at = new Date().toISOString();
  } catch {
    collector.error = 'Cannot read the stack connection journal. Check TTN_GATEWAY_ATTEMPT_LOG_DIR and the stack volume.';
  }
}

async function collectorStatus() {
  const directory = journalDirectory();
  let active = false;
  if (directory) try { active = Date.now() - (await stat(path.join(directory, 'heartbeat'))).mtimeMs < 45000; } catch {}
  return { enabled: !!directory, active, ...collector };
}

export function gatewayRoutes(add) {
  const base = '/applications/{application_id}/gateways';
  add('GET', base, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.read);
    const index = await premisesIndex(applicationId);
    return { gateways: (await query('SELECT * FROM pulse.gateways WHERE application_id=$1 ORDER BY gateway_id', [applicationId])).map(row => gatewayMessage(row, index)) };
  });
  // Places a gateway on the site, optionally on a floor at x/y (pixels).
  add('PUT', `${base}/{gateway_id}`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.write);
    await requireGateway(context, context.params.gateway_id);
    maskPaths(context.body, ['placement']);
    const placement = context.body.gateway?.placement || {};
    const resolved = await resolvePlacement(applicationId, { floor_ids: placement.floor_ids });
    const values = { application_id: applicationId, building_id: resolved.building_id, floor_id: resolved.floor_id, x: resolved.floor_id ? number(placement.x, 'placement.x', { optional: true }) : null, y: resolved.floor_id ? number(placement.y, 'placement.y', { optional: true }) : null };
    const existing = await one('SELECT id FROM pulse.gateways WHERE gateway_id=$1', [context.params.gateway_id]);
    const row = existing ? await update('gateways', existing.id, values) : await insert('gateways', { gateway_id: context.params.gateway_id, ...values });
    await audit(context, 'gateway_placed', 'gateway', row.gateway_id, {}, applicationId);
    return gatewayMessage(row, await premisesIndex(applicationId));
  });
  add('DELETE', `${base}/{gateway_id}`, async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.write);
    await query('DELETE FROM pulse.gateways WHERE gateway_id=$1 AND application_id=$2', [context.params.gateway_id, applicationId]);
    await audit(context, 'gateway_unplaced', 'gateway', context.params.gateway_id, {}, applicationId);
    return {};
  });

  add('GET', '/gateway_candidates', async () => ({
    collector: await collectorStatus(),
    default_frequency_plan_id: env('LORAWAN_FREQUENCY_PLAN_ID', 'EU_863_870_TTN'),
    gateway_candidates: await query('SELECT * FROM pulse.gateway_candidates ORDER BY last_seen_at DESC'),
  }));
  // Registers the gateway in TTS for the user, and optionally places it on a site.
  add('POST', '/gateway_candidates/{candidate_id}/accept', async context => {
    const candidate = await one('SELECT * FROM pulse.gateway_candidates WHERE id::text=$1', [context.params.candidate_id]);
    if (!candidate) throw notFound('gateway candidate');
    if (candidate.status === 'accepted') return candidate;
    check(candidate.eui, 'Only gateways that reported an EUI can be registered here', 'failed_precondition', 'no_eui');
    const message = context.body.gateway || {};
    const gatewayId = validId(message.ids?.gateway_id || candidate.observed_gateway_id || `eui-${candidate.eui.toLowerCase()}`, 'gateway_id');
    const frequencyPlan = message.frequency_plan_ids?.[0] || env('LORAWAN_FREQUENCY_PLAN_ID', 'EU_863_870_TTN');
    check(/^[A-Za-z0-9_-]{1,100}$/.test(frequencyPlan), 'Invalid frequency plan');
    const authenticated = message.require_authenticated_connection ?? candidate.protocol === 'basic_station';
    check(candidate.protocol !== 'basic_station' || authenticated, 'LoRa Basics Station gateways require an authenticated connection');
    const applicationId = context.body.application_ids?.application_id;
    if (applicationId) await requireRights(context, applicationId, RIGHTS.write);
    await update('gateway_candidates', candidate.id, { status: 'registering', gateway_id: gatewayId, decided_by: context.session.user_id, decided_at: new Date(), registration_error: null });
    try {
      await tts(context.session, 'POST', `/api/v3/users/${enc(context.session.user_id)}/gateways`, {
        gateway: {
          ids: { gateway_id: gatewayId, eui: candidate.eui },
          name: String(message.name || gatewayId).slice(0, 100),
          frequency_plan_ids: [frequencyPlan],
          gateway_server_address: env('TTS_HOST', 'localhost'),
          require_authenticated_connection: !!authenticated,
          status_public: false,
          location_public: false,
          enforce_duty_cycle: true,
        },
      });
    } catch (error) {
      await update('gateway_candidates', candidate.id, { status: 'registration_failed', registration_error: error.body?.message || error.message });
      throw error;
    }
    if (applicationId) await query('INSERT INTO pulse.gateways (created_at, updated_at, gateway_id, application_id) VALUES (now(), now(), $1, $2) ON CONFLICT (gateway_id) DO UPDATE SET application_id=excluded.application_id, updated_at=now()', [gatewayId, applicationId]);
    await audit(context, 'gateway_accepted', 'gateway', gatewayId, { eui: candidate.eui }, applicationId ?? null);
    return update('gateway_candidates', candidate.id, { status: 'accepted' });
  });
  add('POST', '/gateway_candidates/{candidate_id}/reject', async context => {
    const candidate = await one('SELECT * FROM pulse.gateway_candidates WHERE id::text=$1', [context.params.candidate_id]);
    if (!candidate) throw notFound('gateway candidate');
    check(['pending', 'rejected', 'registration_failed'].includes(candidate.status), 'Only unregistered gateways can be rejected', 'failed_precondition', 'already_registered');
    await audit(context, 'gateway_rejected', 'gateway_candidate', candidate.identity);
    return update('gateway_candidates', candidate.id, { status: 'rejected', decided_by: context.session.user_id, decided_at: new Date() });
  });
}
