import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { readAsUser } from '@/lib/auth';
import { one } from '@/server/db.mjs';
import Workspace from '@/components/layout/workspace';
import AssetClient from '@/components/premises/asset-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Asset | Smart Building' };

export default async function AssetPage({ params }: { params: Promise<{ site_id: string; asset_id: string }> }) {
  const { site_id, asset_id } = await params;
  const { user } = await readAsUser(`/sites/${site_id}/assets/${asset_id}`, `/api/v3/applications/${encodeURIComponent(site_id)}?field_mask=name`);
  const asset = (await one('SELECT name FROM pulse.assets WHERE application_id=$1 AND asset_id=$2', [site_id, asset_id])) as { name: string } | null;
  if (!asset) notFound();
  return (
    <Workspace user={user} title={asset.name} variant="frame" siteId={site_id}>
      <AssetClient siteId={site_id} assetId={asset_id} />
    </Workspace>
  );
}
