import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import SensorCatalogClient from '@/components/profiles/sensor-catalog-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sensor catalog | Smart Building' };

export default async function SensorCatalogPage() {
  const user = await requireUser('/sensor-catalog-manager');
  return (
    <Workspace user={user} title="Sensor catalog">
      <SensorCatalogClient />
    </Workspace>
  );
}
