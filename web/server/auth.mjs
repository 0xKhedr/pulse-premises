import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { env, flag, ttsUrl } from './config.mjs';
import { browserOrigins } from './oauth-origins.mjs';
import { insert, one, query, ready, transaction, update } from './db.mjs';
import { ApiError } from './errors.mjs';
import { tts } from './tts.mjs';

// Sign-in goes through The Things Stack's OAuth server with the "pulse" client,
// created by the stack on start (thethingsnetwork/scripts/stack-init.sh). The access and refresh
// tokens stay on the server, in pulse.user_sessions; the browser only holds a
// session cookie.

export const SESSION_COOKIE = flag('PREVIEW_MODE') ? 'pulse_preview_session' : 'pulse_session';
const STATE_COOKIE = flag('PREVIEW_MODE') ? 'pulse_preview_oauth_state' : 'pulse_oauth_state';
const CLIENT_ID = 'pulse';
const SESSION_DAYS = 30;
const hash = value => createHash('sha256').update(value).digest('hex');
const unknownHost = () => new Response('This address is not registered for Pulse sign-in. Check the device address or retry in 15 seconds.', { status: 421, headers: { 'cache-control': 'no-store' } });

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${flag('COOKIE_SECURE') ? '; Secure' : ''}`;
}
function readCookie(header, name) {
  return (header || '').split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}
/** A same-site path to return to after sign-in. */
function safeNext(value) {
  return typeof value === 'string' && value.startsWith('/') && !/^\/[/\\]/.test(value) && !/[\r\n\\]/.test(value) ? value : '/admin';
}

async function tokenRequest(parameters) {
  const response = await fetch(`${ttsUrl()}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${env('PULSE_OAUTH_CLIENT_SECRET', 'pulse')}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(parameters),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) throw new ApiError('unauthenticated', 'token_exchange_failed', body.error_description || body.message || 'The Things Stack refused the sign-in');
  return { access_token: body.access_token, refresh_token: body.refresh_token, expires_at: new Date(Date.now() + (Number(body.expires_in) || 3600) * 1000) };
}

/** GET /oauth/login: sends the browser to TTS to sign in. */
export async function startLogin(request) {
  const origins = await browserOrigins(request);
  if (!origins) return unknownHost();
  const state = randomBytes(24).toString('base64url');
  const next = safeNext(new URL(request.url).searchParams.get('next'));
  const authorize = new URL(`${origins.tts}/oauth/authorize`);
  authorize.search = new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', redirect_uri: origins.pulse + '/oauth/callback', state }).toString();
  return new Response(null, { status: 302, headers: [['location', authorize.toString()], ['set-cookie', cookie(STATE_COOKIE, `${state}.${Buffer.from(next).toString('base64url')}`, 600)], ['cache-control', 'no-store']] });
}

/** GET /oauth/callback: exchanges the code for tokens and opens a session. */
export async function finishLogin(request) {
  const origins = await browserOrigins(request);
  if (!origins) return unknownHost();
  const url = new URL(request.url);
  const [state, encodedNext] = readCookie(request.headers.get('cookie'), STATE_COOKIE).split('.');
  const given = url.searchParams.get('state') || '';
  if (url.searchParams.get('error') || !state || given.length !== state.length || !timingSafeEqual(Buffer.from(given), Buffer.from(state))) {
    return new Response(null, { status: 302, headers: { location: `/login?error=${encodeURIComponent(url.searchParams.get('error_description') || 'Sign-in was cancelled or expired. Try again.')}` } });
  }
  const tokens = await tokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: origins.pulse + '/oauth/callback' });
  const info = await tts(tokens, 'GET', '/api/v3/auth_info');
  const userId = info.oauth_access_token?.user_ids?.user_id;
  if (!userId) throw new ApiError('permission_denied', 'user_required', 'Sign in with a TTS user account');
  await ready();
  const secret = randomBytes(32).toString('base64url');
  const session = await insert('user_sessions', { user_id: userId, is_admin: !!info.is_admin, session_secret: hash(secret), ...tokens });
  await query("DELETE FROM pulse.user_sessions WHERE updated_at < now() - interval '30 days'");
  const next = safeNext(Buffer.from(encodedNext || '', 'base64url').toString());
  return new Response(null, { status: 302, headers: [['location', next], ['set-cookie', cookie(SESSION_COOKIE, `${session.id}.${secret}`, SESSION_DAYS * 86400)], ['set-cookie', cookie(STATE_COOKIE, '', 0)], ['cache-control', 'no-store']] });
}

/**
 * The session for a Cookie header, with a fresh access token, or null.
 * Shape: { id, user_id, is_admin, access_token }.
 */
export async function sessionFromCookie(header) {
  const [id, secret] = readCookie(header, SESSION_COOKIE).split('.');
  if (!id || !secret || !/^[0-9a-f-]{36}$/.test(id)) return null;
  await ready();
  const row = await one('SELECT * FROM pulse.user_sessions WHERE id=$1', [id]);
  if (!row || row.session_secret.length !== 64 || !timingSafeEqual(Buffer.from(row.session_secret), Buffer.from(hash(secret)))) return null;
  return fresh(row);
}

/** A session by id with a fresh access token, for work a user started (enrollment windows). */
export async function sessionById(id) {
  const row = await one('SELECT * FROM pulse.user_sessions WHERE id=$1', [id]);
  return row ? fresh(row) : null;
}

async function fresh(row) {
  if (row.expires_at > new Date(Date.now() + 60000)) return row;
  // TTS rotates refresh tokens: refresh under a row lock so concurrent requests
  // use the first refresh instead of presenting a spent token.
  try {
    return await transaction(async () => {
      const locked = await one('SELECT * FROM pulse.user_sessions WHERE id=$1 FOR UPDATE', [row.id]);
      if (!locked) return null;
      if (locked.expires_at > new Date(Date.now() + 60000)) return locked;
      return update('user_sessions', locked.id, await tokenRequest({ grant_type: 'refresh_token', refresh_token: locked.refresh_token }));
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    await query('DELETE FROM pulse.user_sessions WHERE id=$1', [row.id]);
    return null;
  }
}

/** GET /oauth/logout: ends the Pulse session and the TTS sign-in. */
export async function logout(request) {
  const origins = await browserOrigins(request);
  if (!origins) return unknownHost();
  const [id] = readCookie(request.headers.get('cookie'), SESSION_COOKIE).split('.');
  const row = id && /^[0-9a-f-]{36}$/.test(id) ? await one('DELETE FROM pulse.user_sessions WHERE id=$1 RETURNING access_token', [id]) : null;
  const target = new URL(`${origins.tts}/oauth/logout`);
  // TTS access tokens read "<prefix>.<token id>.<secret>".
  const tokenId = row?.access_token?.split('.')[1];
  target.search = new URLSearchParams({ ...(tokenId ? { access_token_id: tokenId } : {}), post_logout_redirect_uri: origins.pulse }).toString();
  return new Response(null, { status: 302, headers: { location: target.toString(), 'set-cookie': cookie(SESSION_COOKIE, '', 0), 'cache-control': 'no-store' } });
}

// Application rights, as TTS reports them for the signed-in user.
const ALL = 'RIGHT_APPLICATION_ALL';
export const RIGHTS = {
  read: 'RIGHT_APPLICATION_INFO',
  write: 'RIGHT_APPLICATION_SETTINGS_BASIC',
  devicesRead: 'RIGHT_APPLICATION_DEVICES_READ',
  devicesWrite: 'RIGHT_APPLICATION_DEVICES_WRITE',
  traffic: 'RIGHT_APPLICATION_TRAFFIC_READ',
};

/** Throws unless the user holds every listed right on the application. */
export async function requireRights(context, applicationId, ...needed) {
  if (context.session.is_admin) return;
  context.rights ??= new Map();
  if (!context.rights.has(applicationId)) {
    context.rights.set(applicationId, tts(context.session, 'GET', `/api/v3/applications/${encodeURIComponent(applicationId)}/rights`).then(body => body.rights || []));
  }
  const rights = await context.rights.get(applicationId);
  if (!rights.includes(ALL) && !needed.every(right => rights.includes(right))) {
    throw new ApiError('permission_denied', 'no_application_rights', `Insufficient rights on application ${applicationId}`, { application_id: applicationId, missing: needed.filter(right => !rights.includes(right)) });
  }
}

/** Throws unless the user is a TTS administrator. */
export function requireAdmin(context) {
  if (!context.session.is_admin) throw new ApiError('permission_denied', 'admin_required', 'Only TTS administrators can change this');
}
