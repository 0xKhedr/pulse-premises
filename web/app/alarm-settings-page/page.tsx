import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import AlarmSettingsClient from '@/components/alarms/alarm-settings-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Alarm settings | Smart Building' };

export default async function AlarmSettingsPage() {
  const user = await requireUser('/alarm-settings-page');
  return (
    <Workspace user={user} title="Alarm settings">
      <AlarmSettingsClient />
    </Workspace>
  );
}
