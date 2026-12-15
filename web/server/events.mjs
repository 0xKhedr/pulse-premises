import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { RIGHTS, requireRights } from './auth.mjs';
import { check } from './errors.mjs';

// Pulse events use TTS's event shape (name, time, identifiers, data, unique_id)
// and reach browsers over Server-Sent Events, like TTS's own event stream.
// One process serves the app, so an in-memory emitter is the whole bus.

const key = Symbol.for('pulse.events');
const bus = () => (globalThis[key] ||= new EventEmitter().setMaxListeners(0));

export const deviceIds = (applicationId, deviceId) => ({ device_ids: { device_id: deviceId, application_ids: { application_id: applicationId } } });

/** Publishes an event, e.g. publish('pulse.alarm.raise', deviceIds(app, dev), {...}). */
export function publish(name, identifiers, data = {}) {
  bus().emit('event', { name, time: new Date().toISOString(), identifiers: [identifiers], data, unique_id: randomUUID() });
}

const applicationOf = identifier => identifier.application_ids?.application_id ?? identifier.device_ids?.application_ids?.application_id;

/**
 * An SSE response streaming events about the given applications until the
 * client disconnects. Each message is "data: {"result": <event>}", like TTS.
 */
export function eventStream(request, applicationIds) {
  const wanted = new Set(applicationIds);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = text => {
        try { controller.enqueue(encoder.encode(text)); } catch { cleanup(); }
      };
      const listener = event => {
        if (event.identifiers.some(identifier => wanted.has(applicationOf(identifier)))) send(`data: ${JSON.stringify({ result: event })}\n\n`);
      };
      // A comment line every 30 s keeps proxies from closing an idle stream.
      const heartbeat = setInterval(() => send(': heartbeat\n\n'), 30000);
      cleanup = () => {
        clearInterval(heartbeat);
        bus().off('event', listener);
      };
      bus().on('event', listener);
      request.signal.addEventListener('abort', () => {
        cleanup();
        try { controller.close(); } catch {}
      });
      send(': connected\n\n');
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}

/**
 * POST /api/v3/pulse/events, like TTS's POST /api/v3/events:
 * { identifiers: [{ application_ids: { application_id } }, ...] }.
 */
export function eventRoutes(add) {
  add('POST', '/events', async context => {
    const identifiers = Array.isArray(context.body.identifiers) ? context.body.identifiers : [];
    const applications = [...new Set(identifiers.map(applicationOf).filter(Boolean))];
    check(applications.length, 'identifiers must name at least one application');
    for (const application of applications) await requireRights(context, application, RIGHTS.read);
    return eventStream(context.request, applications);
  });
}
