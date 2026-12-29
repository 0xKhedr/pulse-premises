import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import DashboardsClient from '@/components/dashboards/dashboards-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Statistics & Dashboards | Pulse Premises' };

export default async function DashboardsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; site?: string }>;
}) {
  const user = await requireUser('/dashboards');
  const params = await searchParams;
  return (
    <Workspace user={user} title="Statistics" siteId={params.site || null}>
      <DashboardsClient initialTab={params.tab} />
    </Workspace>
  );
}
