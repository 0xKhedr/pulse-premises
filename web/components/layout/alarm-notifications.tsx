'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ToastNotification } from '@carbon/react';
import { eventDevice, usePulseEvents } from '@/lib/use-events';

type AlertToast = {
  id: string;
  site: string;
  device: string;
  rule: string;
  kind: 'error' | 'warning' | 'info';
  time: string;
};

function severityToKind(severity: unknown): AlertToast['kind'] {
  const s = String(severity || '').toLowerCase();
  if (s === 'info' || s === 'low') return 'info';
  if (s === 'warning' || s === 'warn' || s === 'medium') return 'warning';
  return 'error';
}

/** Carbon ToastNotifications for live alerts raised on the user's sites (pulse.alarm.raise events). */
export default function AlarmNotifications({ siteIds }: { siteIds: string[] }) {
  const [alerts, setAlerts] = useState<AlertToast[]>([]);

  usePulseEvents(siteIds, event => {
    if (event.name !== 'pulse.alarm.raise') return;
    const device = eventDevice(event);
    const toast: AlertToast = {
      id: event.unique_id || `${Date.now()}`,
      site: device?.application_id || '',
      device: device?.device_id || 'Device',
      rule: String(event.data?.alarm_message || 'Alert triggered'),
      kind: severityToKind(event.data?.severity),
      time: new Date().toLocaleTimeString(),
    };
    setAlerts(previous => [...previous.slice(-4), toast]);
  });

  if (!alerts.length) return null;

  return (
    <div className="alarm-notifications" aria-live="polite" aria-label="Live alerts">
      {alerts.map(alert => (
        <ToastNotification
          key={alert.id}
          kind={alert.kind}
          lowContrast
          role="alert"
          title="Alert triggered"
          subtitle={`${alert.device}: ${alert.rule}`}
          caption={alert.time}
          aria-label={`Dismiss alert for ${alert.device}`}
          onClose={() => {
            setAlerts(previous => previous.filter(item => item.id !== alert.id));
            return false;
          }}
        >
          <div className="carbon-toast-action">
            <Link
              href={`/admin/alarms?site=${encodeURIComponent(alert.site)}`}
              onClick={() => setAlerts(previous => previous.filter(item => item.id !== alert.id))}
            >
              Review alerts
            </Link>
          </div>
        </ToastNotification>
      ))}
    </div>
  );
}
