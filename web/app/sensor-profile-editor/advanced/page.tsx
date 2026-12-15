import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import SensorProfileEditorClient from '@/components/profiles/sensor-profile-editor-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Advanced profile editor | Smart Building' };

export default async function SensorProfileAdvancedEditorPage({
  searchParams,
}: {
  searchParams: Promise<{ profile_id?: string }>;
}) {
  const user = await requireUser('/sensor-profile-editor/advanced');
  const params = await searchParams;
  return (
    <Workspace user={user} title="Advanced profile editor">
      <SensorProfileEditorClient initialProfileId={params.profile_id} initialAdvanced={true} />
    </Workspace>
  );
}
