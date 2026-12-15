# Fullstack Smart Building Management System

Next.js runs the interface, API, authentication, SQLite database, alarm processing, enrollment, TTN/ThingsBoard integrations, uploads, email, background collectors and WebSocket broadcasts in one Node.js process. There is no FastAPI proxy, Python subprocess or separate API server.

## Run

Requires Node.js 22.13+ (Node.js 24 recommended).

```powershell
cd web
Copy-Item .env.example .env.local
npm.cmd ci
npm.cmd run dev
```

Open http://localhost:3000. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before first startup. Linux/macOS users can use `npm` and `cp .env.example .env.local`.

Production:

```sh
npm ci
npm run build
npm start
```

Use these scripts rather than `next start`: `server.mjs` serves Next.js and upgrades `/ws/alarms` to the native authenticated WebSocket service. It also starts the offline watchdog, journal collector, integration setup and session cleanup. Use a persistent Node server with writable data/upload storage; this application is not a static export or an ephemeral serverless deployment.

## Existing data and configuration

Copy the existing application settings into `web/.env.local` and set absolute `DB_FILE` and `UPLOAD_DIR` paths to the existing SQLite database and uploads directory. All original environment names are retained. Do not run the Python and Node applications as simultaneous writers during cutover. Back up the database and uploads before switching deployment runtimes.

The updated `windows/run.bat` and `linux/run.sh` launch Node.js on port 8000 and load the existing root `.env`. For a different existing environment file, set `SBMS_ENV_FILE` before starting; relative database/upload paths from that file resolve against its directory. Values in the process environment and `web/.env.local` take precedence.

Current databases with Python migrations 001–016 are opened in place without recreating records. Password hashing, session tokens, table/column names, existing profiles and configuration checksums remain compatible. A fresh database is initialized entirely by Node.js from the checked-in final SQL schema and system profile seeds. Databases older than migration 016 are refused rather than silently marked as upgraded. Development and tests use separate databases.

`SBMS_API_URL` is no longer used. TTN and ThingsBoard are optional external hardware integrations, not Python API dependencies. TTN webhook configuration must point at this Node application and include `X-Webhook-Secret`. Configure `LORAWAN_APP_KEY`, `JOIN_EUI` and gateway management permissions to use radio enrollment. Root keys and backend tokens remain server-only; never put them in `NEXT_PUBLIC_` variables.

## Application structure

- `app/` and `components/`: native Next.js App Router React/TSX pages and modular UI components (`layout/`, `auth/`, `dashboard/`, `devices/`, `gateways/`, `alarms/`, `profiles/`, `estate/`, `admin/`, `portal/`).
- `lib/`: server-side auth guards (`auth.ts`), typed browser API client (`api-client.ts`), and formatting helpers (`format.ts`).
- `server/api.mjs`: native route registration, authorization, validation and API documentation. The original route manifest is checked for coverage in tests.
- `server/`: SQLite, users/scopes, hierarchy, profiles, devices, telemetry, alarms, BLE, enrollment, provisioning, integration clients, files and background services.
- `public/static/`: shared CSS stylesheets, fonts, icons, and PWA assets.
- `server.mjs`: single-process HTTP and WebSocket entry point. Client WebSocket broadcasts are checked against current sessions and permissions for every event.

## Preview and validation

```sh
npm run preview -- --port 3001
```

Preview runs entirely in Node.js with a separate database at `../build/next-preview.db`. Accounts: `admin@preview.local`, `client1@preview.local`, `client2@preview.local`; password: `Preview123!`. Radio mutations and external integrations are disabled.

```sh
npm test
npm run typecheck
npm run build
npm run test:integration
npm run test:browser
```

Native API tests use disposable databases and mock only external hardware services. The interface is desktop-only (minimum width 1024px). Browser tests target the preview on port 3001 and save desktop screenshots in `build/web-review/`. On Windows the tests use installed Microsoft Edge; otherwise install Chromium with `npx playwright install chromium`. Override `SBMS_UI_BASE_URL` or `SBMS_CHROMIUM_EXECUTABLE` if needed.

## Docker

From the repository root:

```sh
docker compose up -d --build
```

The default `sbms-app` image now runs fullstack Next.js on the existing port 8000 and reuses the persistent `sbms-data` and `sbms-uploads` volumes. The Things Stack services retain their addresses. `web/Dockerfile` builds the same app with `web/` as its build context and port 3000.
