import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import BleBridgesClient from '@/components/devices/ble-bridges-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Intermediate gateways | Smart Building' };

export default async function BleBridgesPage() {
  const user = await requireUser('/admin/ble-bridges');
  return (
    <Workspace user={user} title="Intermediate gateways">
      <BleBridgesClient />
    </Workspace>
  );
}
