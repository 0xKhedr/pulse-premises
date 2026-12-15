import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { sessionFromCookie } from '@/server/auth.mjs';
import { tts, TtsError } from '@/server/tts.mjs';
import { handleApi } from '@/server/api.mjs';

/** The signed-in TTS user. */
export type User = { id: string; name: string; is_admin: boolean };

type Session = { user_id: string; is_admin: boolean; access_token: string };

async function session(): Promise<Session | null> {
  return (await sessionFromCookie((await cookies()).toString())) as Session | null;
}

export async function currentUser(): Promise<User | null> {
  const current = await session();
  return current ? { id: current.user_id, name: current.user_id, is_admin: current.is_admin } : null;
}

/** The signed-in user; otherwise a redirect to sign in, returning to nextPath. */
export async function requireUser(nextPath: string): Promise<User> {
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  return user;
}

/**
 * Reads a TTS (or Pulse) API path as the signed-in user, for page titles.
 * A path the user cannot see renders the 404 page.
 */
export async function readAsUser<T>(nextPath: string, path: string): Promise<{ user: User; value: T }> {
  const current = await session();
  if (!current) redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  try {
    if (path.startsWith('/api/v3/pulse/')) {
      const response = await handleApi(new Request(`http://pulse.internal${path}`, { headers: { cookie: (await cookies()).toString() } }));
      if ([403, 404].includes(response.status)) notFound();
      if (!response.ok) throw new Error(`Unable to read the Pulse resource (${response.status})`);
      return { user: { id: current.user_id, name: current.user_id, is_admin: current.is_admin }, value: await response.json() as T };
    }
    return { user: { id: current.user_id, name: current.user_id, is_admin: current.is_admin }, value: (await tts(current, 'GET', path)) as T };
  } catch (error) {
    if (error instanceof TtsError && [403, 404].includes(error.status)) notFound();
    throw error;
  }
}
