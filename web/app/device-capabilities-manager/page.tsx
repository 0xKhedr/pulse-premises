import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import DeviceCapabilitiesClient from '@/components/devices/device-capabilities-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Devices | Smart Building' };

export default async function DeviceCapabilitiesManagerPage() {
  const user = await requireUser('/device-capabilities-manager');
  return (
    <Workspace user={user} title="Devices">
      <DeviceCapabilitiesClient />
    </Workspace>
  );
}
