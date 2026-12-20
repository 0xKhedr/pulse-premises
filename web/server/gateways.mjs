import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { env, integer, ttsUrl } from './config.mjs';
import { insert, one, query, transaction, update } from './db.mjs';
import { ApiError, check, notFound, number } from './errors.mjs';
import { validId } from './ids.mjs';
import { maskPaths, placementMessage, premisesIndex, resolvePlacement } from './premises.mjs';
import { enc, isNotFound, tts } from './tts.mjs';

// Pulse's part of a gateway: the site (application) and floor it is placed on.
// TTS keeps the gateway itself (name, EUI, frequency plan, antennas, status).
// The inbox lists gateways that tried to connect without being registered,
// pushed over HTTP from the stack (see thethingsnetwork/scripts/gateway-discovery-webhook.sh).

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

// --- Connection attempt webhook ---
const SECRET_HEADER = 'X-Pulse-Webhook-Secret';
const collector = (globalThis[Symbol.for('pulse.gateway.collector')] ||= { last_seen_at: 0, last_checked_at: null, error: null });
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

function requireWebhookSecret(request) {
  const expected = env('PULSE_WEBHOOK_SECRET');
  const given = request.headers.get(SECRET_HEADER) || '';
  if (!expected) throw new ApiError('unavailable', 'webhook_disabled', 'PULSE_WEBHOOK_SECRET is not configured');
  if (Buffer.byteLength(given) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    throw new ApiError('unauthenticated', 'invalid_webhook_secret', 'Invalid webhook secret');
  }
}

async function recordGatewayAttempt(entry) {
  const failure = parseGatewayFailure(entry || {});
  if (!failure) return false;
  const parsed = entry.time ? new Date(entry.time) : null;
  const seen = parsed && Number.isFinite(parsed.getTime()) ? parsed : new Date();
  await transaction(async () => {
    const existing = await one('SELECT * FROM pulse.gateway_candidates WHERE identity=$1', [failure.identity]);
    if (existing) {
      await update('gateway_candidates', existing.id, { last_seen_at: seen > existing.last_seen_at ? seen : existing.last_seen_at, seen_count: existing.seen_count + 1, source_ip: failure.source_ip ?? existing.source_ip, reason: failure.reason, protocol: failure.protocol });
    } else if ((await one('SELECT count(*)::int AS n FROM pulse.gateway_candidates')).n < integer('GATEWAY_APPROVAL_MAX_CANDIDATES', 500)) {
      await insert('gateway_candidates', { ...failure, first_seen_at: seen, last_seen_at: seen, seen_count: 1, status: 'pending' });
    }
  });
  return true;
}

function collectorStatus() {
  const enabled = Boolean(env('PULSE_WEBHOOK_SECRET'));
  const active = enabled && Boolean(collector.last_seen_at && Date.now() - collector.last_seen_at < 45000);
  return { enabled, active, last_checked_at: collector.last_checked_at, error: collector.error };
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

  add('POST', '/webhooks/gateway-attempt', async context => {
    requireWebhookSecret(context.request);
    collector.last_seen_at = Date.now();
    collector.last_checked_at = new Date().toISOString();
    collector.error = null;
    if (context.body?.heartbeat === true) return { ok: true };
    return { recorded: await recordGatewayAttempt(context.body) };
  }, { public: true });

  add('GET', '/gateway_candidates', async () => ({
    collector: collectorStatus(),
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
          gateway_server_address: new URL(ttsUrl()).hostname,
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
