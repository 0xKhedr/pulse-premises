'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePulseEvents } from '@/lib/use-events';
import { loadPremises } from './data';
import type { Premises } from './types';

/**
 * Loads everything on one site. With `live`, it also refreshes every 60 s and
 * whenever Pulse streams a telemetry or alarm event for the site (SSE).
 */
export function usePremises(siteId: string | null, { live = false }: { live?: boolean } = {}) {
  const [premises, setPremises] = useState<Premises | null>(null);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const pending = useRef<number | undefined>(undefined);

  const reload = useCallback(async () => {
    if (!siteId) return;
    try {
      const data = await loadPremises(siteId);
      setPremises(current => (data.site.id === siteId || !current ? data : current));
      setUpdatedAt(new Date());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the site');
    }
  }, [siteId]);

  useEffect(() => {
    setPremises(null);
    setUpdatedAt(null);
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!live || !siteId) return;
    const poll = window.setInterval(() => void reload(), 60000);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(pending.current);
    };
  }, [live, siteId, reload]);

  usePulseEvents(live && siteId ? [siteId] : [], event => {
    if (!event.name.startsWith('pulse.end_device.') && !event.name.startsWith('pulse.alarm.')) return;
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => void reload(), 500);
  });

  return { premises, error, updatedAt, reload, setPremises };
}
