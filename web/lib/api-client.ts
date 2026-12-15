import { EventSourceParserStream } from 'eventsource-parser/stream';

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

/**
 * The readable message of an error body. TTS (and Pulse) errors read
 * { code, message: "error:<namespace>:<name> (<text>)", details: [...] }.
 */
export function extractErrorMessage(payload: unknown, fallback = 'Request failed'): string {
  if (!payload || typeof payload !== 'object') return typeof payload === 'string' && payload.trim() ? payload : fallback;
  const record = payload as { message?: unknown; details?: Array<{ message_format?: string; attributes?: Record<string, unknown> }> };
  const detail = record.details?.find(item => item?.message_format);
  if (detail?.message_format) {
    // TTS message formats use ICU placeholders: "device `{device_id}` not found".
    return detail.message_format.replace(/\{(\w+)\}/g, (match, key) => (detail.attributes?.[key] != null ? String(detail.attributes[key]) : match));
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    const wrapped = /^error:[^ ]+ \((.*)\)$/s.exec(record.message);
    return wrapped ? wrapped[1] : record.message;
  }
  return fallback;
}

export async function requestJson<T = unknown>(url: string, options: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json: bodyJson, headers: customHeaders, ...rest } = options;
  const headers = new Headers(customHeaders);
  headers.set('Accept', 'application/json');

  let body = rest.body;
  if (bodyJson !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(bodyJson);
  }

  const response = await fetch(url, { cache: 'no-store', ...rest, headers, body });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (response.status === 401 && typeof window !== 'undefined') {
    window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  }
  if (!response.ok) throw new ApiError(extractErrorMessage(parsed, `Request failed (${response.status})`), response.status, parsed);
  return parsed as T;
}

const enc = encodeURIComponent;
/** A TTS API path: tts('applications', app, 'devices') -> /api/v3/applications/<app>/devices. */
export const tts = (...parts: string[]) => `/api/v3/${parts.map(enc).join('/')}`;
/** A Pulse API path: pulse('applications', app, 'buildings') -> /api/v3/pulse/applications/<app>/buildings. */
export const pulse = (...parts: string[]) => `/api/v3/pulse/${parts.map(enc).join('/')}`;

/** A TTS-style event: { name, time, identifiers, data, unique_id }. */
export type StreamEvent = {
  name: string;
  time: string;
  identifiers?: Array<Record<string, unknown>>;
  data?: Record<string, unknown> & { '@type'?: string };
  unique_id?: string;
};

/**
 * Follows a TTS-style event stream (POST, Server-Sent Events) until stopped:
 * '/api/v3/events' for TTS events, '/api/v3/pulse/events' for Pulse events.
 * Reconnects after 5 s when the stream drops. Returns a stop function.
 */
export function streamEvents(url: string, body: unknown, onEvent: (event: StreamEvent) => void): () => void {
  const controller = new AbortController();
  let retry: number | undefined;
  const connect = async () => {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`Event stream failed (${response.status})`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        try {
          const result = (JSON.parse(value.data) as { result?: StreamEvent }).result;
          if (result?.name) onEvent(result);
        } catch {
          // Ignore malformed messages.
        }
      }
    } catch {
      if (controller.signal.aborted) return;
    }
    if (!controller.signal.aborted) retry = window.setTimeout(() => void connect(), 5000);
  };
  void connect();
  return () => {
    controller.abort();
    window.clearTimeout(retry);
  };
}

/** Application identifiers for an event subscription. */
export const applicationIdentifiers = (applicationIds: string[]) => ({ identifiers: applicationIds.map(application_id => ({ application_ids: { application_id } })) });
