import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import SensorProfileEditorClient from '@/components/profiles/sensor-profile-editor-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sensor profile editor | Pulse Premises' };

export default async function SensorProfileEditorPage({
  searchParams,
}: {
  searchParams: Promise<{ profile_id?: string }>;
}) {
  const user = await requireUser('/sensor-profile-editor');
  const params = await searchParams;
  return (
    <Workspace user={user} title="Sensor profile editor">
      <SensorProfileEditorClient initialProfileId={params.profile_id} initialAdvanced={false} />
    </Workspace>
  );
}
