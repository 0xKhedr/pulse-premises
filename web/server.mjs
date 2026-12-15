import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import next from 'next';
import nextEnv from '@next/env';
import { parse as parseEnv } from 'dotenv';

// Loads web/.env* and, from the run scripts (or repo root ../.env), the repository's .env,
// whose relative paths are resolved from that file's folder.
nextEnv.loadEnvConfig(process.cwd());
const envFile = process.env.SBMS_ENV_FILE || (existsSync(path.resolve('..', '.env')) ? path.resolve('..', '.env') : '');
if (envFile) {
  const filename = path.resolve(envFile);
  for (const [name, value] of Object.entries(parseEnv(readFileSync(filename)))) {
    if (process.env[name] !== undefined) continue;
    process.env[name] = name === 'TTN_GATEWAY_ATTEMPT_LOG_DIR' && value && !path.isAbsolute(value) ? path.resolve(path.dirname(filename), value) : value;
  }
}

const { startRuntime, stopRuntime } = await import('./server/runtime.mjs');
const { closeDatabase } = await import('./server/db.mjs');
const dev = process.argv.includes('--dev');
const index = process.argv.findIndex(arg => arg === '--port' || arg === '-p');
const port = Number(index >= 0 ? process.argv[index + 1] : process.env.PORT || process.env.SBMS_HTTP_PORT || 8000);
const hostname = process.env.HOSTNAME || '0.0.0.0';

const app = next({ dev, hostname, port });
await app.prepare();
const handler = app.getRequestHandler();
const server = http.createServer(async (request, response) => {
  if (request.url?.split('?')[0] === '/healthz') {
    try {
      const { ready, query } = await import('./server/db.mjs');
      await ready();
      await query('SELECT 1');
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ status: 'ok', runtime: 'nodejs', database: 'postgresql' }));
    } catch {
      response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ status: 'unavailable' }));
    }
    return;
  }
  return handler(request, response);
});
startRuntime();
server.listen(port, hostname, () => console.log(`Pulse ready at http://localhost:${port}`));

function shutdown() {
  stopRuntime();
  server.close(() => void app.close().then(closeDatabase).finally(() => process.exit(0)));
  // Open SSE streams keep connections alive; do not wait for them.
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 5000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
