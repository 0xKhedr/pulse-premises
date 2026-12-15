import { handleApi } from '@/server/api.mjs';

// The Things Stack API: /api/v3/pulse/* is served here, everything else is
// proxied to TTS with the signed-in user's OAuth token.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handleApi;
export const POST = handleApi;
export const PUT = handleApi;
export const PATCH = handleApi;
export const DELETE = handleApi;
export const HEAD = handleApi;
