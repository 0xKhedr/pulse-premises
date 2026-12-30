import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import Operations from '@/components/operations';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Operations | Pulse Premises' };

export default async function OperationsPage({ searchParams }: {
  searchParams: Promise<{ site?: string; asset?: string }>;
}) {
  const user = await requireUser('/operations');
  const { site, asset } = await searchParams;
  return <Workspace user={user} title="Operations" siteId={site || null}>
    <Operations initialAsset={asset} />
  </Workspace>;
}
