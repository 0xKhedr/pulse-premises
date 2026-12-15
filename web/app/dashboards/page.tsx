import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import DashboardsClient from '@/components/dashboards/dashboards-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Statistics & Dashboards | Smart Building' };

export default async function DashboardsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const user = await requireUser('/dashboards');
  const params = await searchParams;
  return (
    <Workspace user={user} title="Statistics">
      <DashboardsClient initialTab={params.tab} />
    </Workspace>
  );
}
