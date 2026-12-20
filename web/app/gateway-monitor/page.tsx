import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import GatewayMonitorClient from '@/components/gateways/gateway-monitor-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Gateways | Pulse Premises' };

export default async function GatewayMonitorPage() {
  const user = await requireUser('/gateway-monitor');
  return (
    <Workspace user={user} title="Gateways">
      <GatewayMonitorClient />
    </Workspace>
  );
}
