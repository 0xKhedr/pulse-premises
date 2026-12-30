import { ttsUrl } from './config.mjs';
import { ready } from './db.mjs';
import { sessionFromCookie } from './auth.mjs';
import { ApiError, json } from './errors.mjs';
import { ID_PATTERN } from './ids.mjs';
import { TtsError } from './tts.mjs';
import { premisesRoutes } from './premises.mjs';
import { endDeviceRoutes } from './end-devices.mjs';
import { gatewayRoutes } from './gateways.mjs';
import { profileRoutes } from './profiles.mjs';
import { alarmRoutes } from './alarms.mjs';
import { uplinkRoutes } from './uplinks.mjs';
import { enrollmentRoutes } from './enrollment.mjs';
import { bleRoutes } from './ble.mjs';
import { bleControlRoutes } from './ble-control.mjs';
import { eventRoutes } from './events.mjs';
import { dashboardRoutes } from './dashboards.mjs';
import { assistantRoutes } from './assistant.mjs';
import { operationsRoutes } from './operations.mjs';

// Everything under /api/v3 is The Things Stack's API. Requests to /api/v3/pulse/*
// are Pulse's own component, written in TTS's conventions; every other path is
// proxied to TTS with the signed-in user's OAuth token.

const routes = [];
/** Registers a Pulse route; path is relative to /api/v3/pulse, e.g. '/applications/{application_id}/buildings'. */
function add(method, path, handler, { public: isPublic = false } = {}) {
  const names = [];
  const pattern = path.split('/').map(part => {
    if (!part.startsWith('{')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    names.push(part.slice(1, -1));
    return '([^/]+)';
  }).join('/');
  // Literal segments win over parameters: /devices/import before /devices/{device_id}.
  const literal = path.split('/').filter(part => part && !part.startsWith('{')).length;
  routes.push({ method, names, regex: new RegExp(`^${pattern}$`), handler, isPublic, literal });
  routes.sort((a, b) => b.literal - a.literal);
}
for (const register of [premisesRoutes, endDeviceRoutes, gatewayRoutes, profileRoutes, alarmRoutes, uplinkRoutes, enrollmentRoutes, bleRoutes, bleControlRoutes, eventRoutes, dashboardRoutes, assistantRoutes, operationsRoutes]) register(add);

// Path parameters holding TTS-style identifiers are validated here, once.
const IDENTIFIERS = new Set(['application_id', 'building_id', 'floor_id', 'zone_id', 'asset_id', 'device_id', 'gateway_id', 'profile_id']);
const MAX_BODY = 32 * 1024 * 1024;

function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;
  try {
    const url = new URL(request.url);
    return new URL(origin).host === (request.headers.get('host') || url.host);
  } catch {
    return false;
  }
}

function failure(error, request) {
  if (error instanceof ApiError || error instanceof TtsError) return json(error.toJSON(), error.status);
  if (error?.code === '23505') return json(new ApiError('already_exists', 'already_exists', 'An entity with this identifier already exists').toJSON(), 409);
  console.error('Pulse API request failed:', request.method, new URL(request.url).pathname, error?.message);
  return json(new ApiError('internal', 'internal', 'The server could not complete this request').toJSON(), 500);
}

/** The route handler for /api/v3/[...path]. */
export async function handleApi(request) {
  try {
    const url = new URL(request.url);
    if (!sameOrigin(request)) throw new ApiError('permission_denied', 'cross_origin', 'Requests must come from the same origin');
    if (url.pathname.startsWith('/api/v3/pulse/')) return await handlePulse(request, url);
    const session = await sessionFromCookie(request.headers.get('cookie'));
    if (!session) throw new ApiError('unauthenticated', 'no_session', 'Sign in to continue');
    return await proxy(request, url, session);
  } catch (error) {
    return failure(error, request);
  }
}

async function handlePulse(request, url) {
  const path = url.pathname.slice('/api/v3/pulse'.length);
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  let route, match;
  for (const candidate of routes) {
    if (candidate.method !== method) continue;
    match = candidate.regex.exec(path);
    if (match) { route = candidate; break; }
  }
  if (!route) throw new ApiError('not_found', 'route_not_found', 'Not found');
  const params = Object.fromEntries(route.names.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
  for (const [name, value] of Object.entries(params)) {
    if (IDENTIFIERS.has(name) && !ID_PATTERN.test(value)) throw new ApiError('invalid_argument', 'invalid_identifier', `Invalid ${name}`);
  }
  await ready();
  const session = route.isPublic ? null : await sessionFromCookie(request.headers.get('cookie'));
  if (!route.isPublic && !session) throw new ApiError('unauthenticated', 'no_session', 'Sign in to continue');
  let body = {};
  const type = request.headers.get('content-type') || '';
  if (!['GET', 'DELETE'].includes(method) && type.includes('application/json')) {
    const text = await request.text();
    if (text.length > MAX_BODY) throw new ApiError('resource_exhausted', 'body_too_large', 'Request body exceeds 32 MB');
    try { body = text ? JSON.parse(text) : {}; } catch { throw new ApiError('invalid_argument', 'invalid_json', 'Request body must be valid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid_argument', 'invalid_body', 'Request body must be a JSON object');
  }
  const context = { request, url, query: url.searchParams, params, body, session };
  const result = await route.handler(context);
  return result instanceof Response ? result : json(result ?? {});
}

/** Relays a request to TTS as the signed-in user, streaming both bodies (this carries TTS's SSE event stream too). */
async function proxy(request, url, session) {
  const headers = new Headers({ authorization: `Bearer ${session.access_token}` });
  for (const name of ['accept', 'content-type']) if (request.headers.get(name)) headers.set(name, request.headers.get(name));
  const hasBody = !['GET', 'HEAD'].includes(request.method);
  let upstream;
  try {
    upstream = await fetch(`${ttsUrl()}${url.pathname}${url.search}`, { method: request.method, headers, body: hasBody ? request.body : undefined, duplex: 'half', signal: request.signal, redirect: 'manual' });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    throw new ApiError('unavailable', 'tts_unavailable', 'The Things Stack is unreachable');
  }
  const responseHeaders = new Headers({ 'cache-control': 'no-store' });
  for (const name of ['content-type', 'x-total-count', 'x-warning']) if (upstream.headers.get(name)) responseHeaders.set(name, upstream.headers.get(name));
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
