import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import ProvisionOptionsClient from '@/components/admin/provision-options-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Provisioning options | Smart Building' };

export default async function ProvisionOptionsPage() {
  const user = await requireUser('/admin/provision-options');
  return (
    <Workspace user={user} title="Provisioning">
      <ProvisionOptionsClient />
    </Workspace>
  );
}
