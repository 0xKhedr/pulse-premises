import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import PremisesEditor from '@/components/premises/premises-editor';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Premises Monitor | Pulse Premises' };

export default async function PremisesPage({
  searchParams,
}: {
  searchParams: Promise<{ site?: string; select?: string; new_site?: string }>;
}) {
  const user = await requireUser('/premises');
  const params = await searchParams;
  const siteId = params.site || null;
  return (
    <Workspace user={user} title="Premises Monitor" variant="frame" siteId={siteId}>
      <PremisesEditor key={siteId ?? 'current'} initialSelect={params.select} newSite={params.new_site === '1'} />
    </Workspace>
  );
}
