import type { Metadata } from 'next';
import { readAsUser, requireUser } from '@/lib/auth';
import { one } from '@/server/db.mjs';
import Workspace from '@/components/layout/workspace';
import DeviceClient from '@/components/premises/device-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Device | Pulse Premises' };

export default async function DevicePage({ params }: { params: Promise<{ site_id: string; device_id: string }> }) {
  const { site_id, device_id } = await params;
  const nextPath = `/sites/${site_id}/devices/${device_id}`;
  await requireUser(nextPath);
  const pulseRow = (await one(
    'SELECT transport FROM pulse.end_devices WHERE application_id=$1 AND device_id=$2',
    [site_id, device_id],
  )) as { transport?: string } | null;
  const component = pulseRow?.transport === 'ble' ? '/pulse' : '';
  const path = `/api/v3${component}/applications/${encodeURIComponent(site_id)}/devices/${encodeURIComponent(device_id)}?field_mask=name`;
  const { user, value } = await readAsUser<{ name?: string }>(nextPath, path);
  return (
    <Workspace user={user} title={value.name || device_id} variant="frame" siteId={site_id}>
      <DeviceClient siteId={site_id} deviceId={device_id} />
    </Workspace>
  );
}
