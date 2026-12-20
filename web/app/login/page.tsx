import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { currentUser } from '@/lib/auth';
import LoginForm from '@/components/auth/login-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sign in | Pulse Premises' };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  if (!error && (await currentUser().catch(() => null))) redirect(next?.startsWith('/') && !next.startsWith('//') ? next : '/admin');
  return <LoginForm next={next} error={error} />;
}
