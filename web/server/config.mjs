export const env = (key, fallback = '') => process.env[key] ?? fallback;
export const flag = (key, fallback = false) => /^(true|1|yes)$/i.test(env(key, String(fallback)));
export const integer = (key, fallback) => Number.parseInt(env(key, String(fallback)), 10) || fallback;

/** Where the app reaches The Things Stack (server side). */
export const ttsUrl = () => env('TTS_URL', 'http://localhost:80').replace(/\/$/, '');
/** Where browsers reach The Things Stack (OAuth pages). */
export const ttsPublicUrl = () => env('TTS_PUBLIC_URL', ttsUrl()).replace(/\/$/, '');
/** The app's own browser address, registered as the OAuth redirect. */
export const pulseUrl = () => env('PULSE_URL', `http://localhost:${env('PORT', env('SBMS_HTTP_PORT', '8000'))}`).replace(/\/$/, '');
export const databaseUrl = () => env('PULSE_DATABASE_URL', `postgres://root:root@localhost:${env('TTS_POSTGRES_PORT', '5432')}/ttn_lorawan`);
