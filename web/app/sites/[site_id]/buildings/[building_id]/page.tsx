import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { readAsUser } from '@/lib/auth';
import { one } from '@/server/db.mjs';
import Workspace from '@/components/layout/workspace';
import BuildingClient from '@/components/premises/building-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Building | Smart Building' };

export default async function BuildingPage({
  params,
  searchParams,
}: {
  params: Promise<{ site_id: string; building_id: string }>;
  searchParams: Promise<{ floor?: string; zone?: string }>;
}) {
  const { site_id, building_id } = await params;
  const query = await searchParams;
  const { user } = await readAsUser(`/sites/${site_id}/buildings/${building_id}`, `/api/v3/applications/${encodeURIComponent(site_id)}?field_mask=name`);
  const building = (await one('SELECT name FROM pulse.buildings WHERE application_id=$1 AND building_id=$2', [site_id, building_id])) as { name: string } | null;
  if (!building) notFound();
  return (
    <Workspace user={user} title={building.name} variant="frame" siteId={site_id}>
      <BuildingClient siteId={site_id} buildingId={building_id} initialFloorId={query.floor} initialZoneId={query.zone} />
    </Workspace>
  );
}
