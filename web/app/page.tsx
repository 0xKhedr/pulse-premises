import { redirect } from 'next/navigation';
import { currentUser } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export default async function Home() {
  // Signing in stays reachable during a backend outage.
  const user = await currentUser().catch(() => null);
  redirect(user ? '/admin' : '/login');
}
