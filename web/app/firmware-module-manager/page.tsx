import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import FirmwareModuleManagerClient from '@/components/profiles/firmware-module-manager-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Firmware modules | Smart Building' };

export default async function FirmwareModuleManagerPage() {
  const user = await requireUser('/firmware-module-manager');
  return (
    <Workspace user={user} title="Firmware modules">
      <FirmwareModuleManagerClient />
    </Workspace>
  );
}
