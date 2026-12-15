import { ttsUrl } from './config.mjs';
import { ApiError } from './errors.mjs';

/** An error response from The Things Stack, relayed to the client unchanged. */
export class TtsError extends Error {
  constructor(status, body) {
    super(typeof body?.message === 'string' ? body.message : `The Things Stack returned HTTP ${status}`);
    this.status = status;
    this.body = body ?? { code: 2, message: this.message };
  }
  toJSON() { return this.body; }
}

/**
 * Calls the TTS API as the signed-in user (session.access_token).
 * Returns the parsed JSON body; throws TtsError for error responses.
 */
export async function tts(session, method, path, body, { timeout = 20000 } = {}) {
  let response;
  try {
    response = await fetch(`${ttsUrl()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${session.access_token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new ApiError('unavailable', 'tts_unavailable', 'The Things Stack is unreachable or did not answer in time');
  }
  const text = await response.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text }; }
  if (!response.ok) throw new TtsError(response.status, parsed);
  return parsed;
}

/** True when a TTS call failed because the entity does not exist. */
export const isNotFound = error => error instanceof TtsError && error.status === 404;

export const enc = encodeURIComponent;
export const devicePath = (applicationId, deviceId, component = '') => `/api/v3/${component ? `${component}/` : ''}applications/${enc(applicationId)}/devices/${enc(deviceId)}`;
