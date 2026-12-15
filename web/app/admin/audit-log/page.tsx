import type { Metadata } from 'next';
import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import AuditLogClient from '@/components/admin/audit-log-client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Audit log | Smart Building' };

export default async function AuditLogPage() {
  const user = await requireUser('/admin/audit-log');
  return (
    <Workspace user={user} title="Audit log">
      <AuditLogClient />
    </Workspace>
  );
}
