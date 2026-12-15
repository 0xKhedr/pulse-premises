import { requireUser } from '@/lib/auth';
import Workspace from '@/components/layout/workspace';
import Dashboard from '@/components/dashboard/dashboard';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const user = await requireUser('/admin');
  return (
    <Workspace user={user} title="Overview" variant="dashboard">
      <Dashboard />
    </Workspace>
  );
}
