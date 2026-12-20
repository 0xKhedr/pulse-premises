import nextEnv from '@next/env';
import { previewDatabaseUrl, seedPreview, startPreviewStack } from './server/preview.mjs';

nextEnv.loadEnvConfig(process.cwd(), true);
const portArg = process.argv.findIndex(arg => arg === '--port' || arg === '-p');
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : process.env.SBMS_PREVIEW_PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a preview port between 1 and 65535.');
Object.assign(process.env, {
  PREVIEW_MODE: 'true', COOKIE_SECURE: 'false', HOSTNAME: '127.0.0.1', PORT: String(port),
  PULSE_URL: `http://localhost:${port}`, PULSE_OAUTH_CLIENT_SECRET: 'pulse-preview',
  PULSE_DATABASE_URL: previewDatabaseUrl(process.env.SBMS_PREVIEW_DATABASE_URL, process.env.PULSE_DATABASE_URL),
  PULSE_WEBHOOK_SECRET: '',
});
try {
  await seedPreview();
  const stack = await startPreviewStack(process.env.PULSE_URL);
  process.env.TTS_URL = process.env.TTS_PUBLIC_URL = stack.url;
  process.once('exit', () => stack.server.close());
  console.log(`Preview data ready at http://localhost:${port}. Click "Open preview" to sign in.`);
  await import('./server.mjs');
} catch (error) {
  console.error(`Preview failed: ${error.message}`);
  console.error('The PostgreSQL service must be running: docker compose -f ../thethingsnetwork/docker-compose.yml up -d postgres');
  process.exit(1);
}
