import type { Metadata } from 'next';
import { readAsUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import DeviceClient from '@/components/premises/device-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Device | Smart Building' };

export default async function DevicePage({ params }: { params: Promise<{ site_id: string; device_id: string }> }) {
  const { site_id, device_id } = await params;
  const component = device_id.startsWith('ble-') ? '/pulse' : '';
  const path = `/api/v3${component}/applications/${encodeURIComponent(site_id)}/devices/${encodeURIComponent(device_id)}?field_mask=name`;
  const { user, value } = await readAsUser<{ name?: string }>(`/sites/${site_id}/devices/${device_id}`, path);
  return (
    <Workspace user={user} title={value.name || device_id} variant="frame" siteId={site_id}>
      <DeviceClient siteId={site_id} deviceId={device_id} />
    </Workspace>
  );
}
