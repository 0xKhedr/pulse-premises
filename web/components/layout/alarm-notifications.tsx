'use client';

import { useState } from 'react';
import { eventDevice, usePulseEvents } from '@/lib/use-events';

type AlarmToast = { id: string; site: string; device: string; rule: string };

/** Toasts for alarms raised on the user's sites (pulse.alarm.raise events). */
export default function AlarmNotifications({ siteIds }: { siteIds: string[] }) {
  const [alarms, setAlarms] = useState<AlarmToast[]>([]);

  usePulseEvents(siteIds, event => {
    if (event.name !== 'pulse.alarm.raise') return;
    const device = eventDevice(event);
    const toast = {
      id: event.unique_id || `${Date.now()}`,
      site: device?.application_id || '',
      device: device?.device_id || 'Device',
      rule: String(event.data?.alarm_message || 'Alarm triggered'),
    };
    setAlarms(previous => [...previous.slice(-4), toast]);
  });

  return (
    <div className="alarm-notifications" aria-live="polite" aria-label="Live alarms">
      {alarms.map(alarm => (
        <article className="alarm-notification" key={alarm.id}>
          <button
            className="icon-button"
            type="button"
            aria-label={`Dismiss alarm for ${alarm.device}`}
            onClick={() => setAlarms(previous => previous.filter(item => item.id !== alarm.id))}
          >
            ×
          </button>
          <strong>Alarm triggered</strong>
          <p>
            {alarm.device}: {alarm.rule}
          </p>
          <a href={`/admin/alarms?site=${encodeURIComponent(alarm.site)}`}>Review alarms</a>
        </article>
      ))}
    </div>
  );
}
