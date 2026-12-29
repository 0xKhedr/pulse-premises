import { flag, pulseUrl, ttsPublicUrl } from './config.mjs';
import { one } from './db.mjs';

// Only the host-side synchronizer adds origins. Never register a request's
// Host or trust forwarded headers from a browser.
export async function browserOrigins(request, lookup = one) {
  const fixed = { pulse: pulseUrl(), tts: ttsPublicUrl() };
  if (!flag('PULSE_DYNAMIC_OAUTH') || flag('PREVIEW_MODE')) return fixed;
  const host = request.headers.get('host')?.toLowerCase();
  if (host === new URL(fixed.pulse).host) return fixed;
  if (!host || !/^[a-z0-9.-]+:8000$/.test(host)) return null;
  const origin = 'http://' + host;
  const approved = await lookup(
    'SELECT 1 FROM pulse.oauth_lan WHERE $1 = ANY(origins) AND refreshed_at > now() - interval \'1 minute\'',
    [origin],
  );
  return approved ? { pulse: origin, tts: origin.slice(0, -4) + '1885' } : null;
}
