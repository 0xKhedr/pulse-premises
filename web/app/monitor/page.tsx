import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import MonitorClient from '@/components/premises/monitor-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Monitor | Smart Building' };

export default async function MonitorPage({ searchParams }: { searchParams: Promise<{ site?: string }> }) {
  const user = await requireUser('/monitor');
  const siteId = (await searchParams).site || null;
  return (
    <Workspace user={user} title="Monitor" variant="frame" siteId={siteId}>
      <MonitorClient key={siteId ?? 'current'} />
    </Workspace>
  );
}
