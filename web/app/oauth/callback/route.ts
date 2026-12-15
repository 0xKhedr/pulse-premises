import { finishLogin } from '@/server/auth.mjs';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    return await finishLogin(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Sign-in failed';
    return Response.redirect(new URL(`/login?error=${encodeURIComponent(message)}`, request.url), 302);
  }
}
