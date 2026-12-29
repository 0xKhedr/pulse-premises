import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import AdminAlarmsClient from '@/components/alarms/admin-alarms-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Alerts | Pulse Premises' };

export default async function AdminAlarmsPage({
  searchParams,
}: {
  searchParams: Promise<{ site?: string }>;
}) {
  const user = await requireUser('/admin/alarms');
  const params = await searchParams;
  return (
    <Workspace user={user} title="Alerts" siteId={params.site || null}>
      <AdminAlarmsClient />
    </Workspace>
  );
}
