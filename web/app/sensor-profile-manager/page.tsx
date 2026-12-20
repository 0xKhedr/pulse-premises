import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import SensorProfileManagerClient from '@/components/profiles/sensor-profile-manager-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sensor profiles | Pulse Premises' };

export default async function SensorProfileManagerPage() {
  const user = await requireUser('/sensor-profile-manager');
  return (
    <Workspace user={user} title="Sensor profiles">
      <SensorProfileManagerClient />
    </Workspace>
  );
}
