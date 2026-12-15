'use client';

import { useEffect, useRef } from 'react';
import { applicationIdentifiers, streamEvents, type StreamEvent } from './api-client';

/**
 * Follows Pulse events (alarms, telemetry) of the given sites over SSE.
 * The handler may change between renders without reconnecting.
 */
export function usePulseEvents(siteIds: string[], onEvent: (event: StreamEvent) => void) {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const key = [...new Set(siteIds)].sort().join(',');
  useEffect(() => {
    if (!key) return;
    return streamEvents('/api/v3/pulse/events', applicationIdentifiers(key.split(',')), event => handler.current(event));
  }, [key]);
}

/** The device an event is about: { application_id, device_id } or null. */
export function eventDevice(event: StreamEvent): { application_id: string; device_id: string } | null {
  const ids = event.identifiers?.[0]?.device_ids as { device_id?: string; application_ids?: { application_id?: string } } | undefined;
  return ids?.device_id && ids.application_ids?.application_id ? { application_id: ids.application_ids.application_id, device_id: ids.device_id } : null;
}
