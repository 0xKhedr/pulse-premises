import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import AdminAlarmsClient from '@/components/alarms/admin-alarms-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Alarms | Pulse Premises' };

export default async function AdminAlarmsPage() {
  const user = await requireUser('/admin/alarms');
  return (
    <Workspace user={user} title="Alarms">
      <AdminAlarmsClient />
    </Workspace>
  );
}
