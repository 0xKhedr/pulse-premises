# Pulse Web Application

Fullstack Next.js application serving the Pulse premises interface, `/api/v3/pulse/*` backend, OAuth proxy to The Things Stack (`/api/v3/*`), Server-Sent Events (`/api/v3/pulse/events`), and background offline watchdog in a single Node.js process.

Pulse shares PostgreSQL with The Things Stack (`../thethingsnetwork/docker-compose.yml`), storing its own tables in schema `pulse` and authenticating users through The Things Stack's `pulse` OAuth client.

## Run

Requires Node.js 22.13+ (Node.js 24 recommended) and a running stack from `../thethingsnetwork`.

```powershell
cd web
Copy-Item .env.example .env.local
npm ci
npm run dev
```

On Linux/macOS, use `cp .env.example .env.local`. By default the server listens on `http://localhost:8000` and loads `web/.env.local` (and any other Next.js `web/.env*` files); process environment variables take precedence.

Production:

```sh
npm ci
npm run build
npm start
```

Use these scripts rather than `next start`: `server.mjs` loads `web/.env*`, serves `/healthz`, starts the offline watchdog, and runs the Next.js request handler.

## Configuration

See [`.env.example`](.env.example) for all settings. Key variables:

- `TTS_URL` / `TTS_PUBLIC_URL`: server-side and browser-facing URLs of The Things Stack.
- `PULSE_URL` / `PULSE_OAUTH_CLIENT_SECRET`: browser URL and secret for the `pulse` OAuth client registered in The Things Stack.
- `PULSE_DATABASE_URL`: PostgreSQL connection string (tables are initialized automatically in schema `pulse`).
- `PULSE_WEBHOOK_URL` / `PULSE_WEBHOOK_SECRET`: webhook target and shared `X-Pulse-Webhook-Secret` used by The Things Stack for uplinks and gateway discovery.
- `DEVEUI_NAMESPACE`, `JOIN_EUI`, `LORAWAN_APP_KEY`, `BLE_RELAY_KEY`: radio enrollment and BLE relay credentials (server-only; never expose in `NEXT_PUBLIC_` variables).

## Structure

- `app/` and `components/`: Next.js App Router pages and React/TSX UI (`layout/`, `auth/`, `dashboard/`, `dashboards/`, `premises/`, `devices/`, `gateways/`, `alarms/`, `profiles/`, `admin/`, `ui/`).
- `lib/`: server-side OAuth guards (`auth.ts`), typed API client (`api-client.ts`), SSE hook (`use-events.ts`), and formatting helpers (`format.ts`).
- `server/`: PostgreSQL access, schema/seeds, OAuth sessions, TTS proxy, premises, devices, gateways, profiles, uplinks, alarms, enrollment, BLE relay/tracking, analytics, and SSE events.
- `server.mjs`: single-process HTTP entry point.

## Preview and validation

```sh
npm run preview -- --port 3001
```

Start PostgreSQL first (`docker compose -f ../thethingsnetwork/docker-compose.yml up -d postgres` from `web/`). Preview creates a separate `pulse_preview` database using the credentials in `web/.env.local`, loads sample premises, devices, gateways, alarms, and telemetry, and runs a local read-only TTS stub so live data is untouched. Override the preview database with `SBMS_PREVIEW_DATABASE_URL` (database name must start with `pulse_preview_`).

## Mock data

Populate the configured PostgreSQL database (including The Things Stack Identity Server tables when present) with rich mock data covering multiple sites, buildings, architectural floor plans, zones, assets, sensor profiles, gateways, LoRaWAN/BLE devices, indoor RSSI trackers, BLE downlinks, enrollment & gateway candidates, alarms, rule overrides, 60-day multi-resolution telemetry history, audit events, and dashboard settings:

```sh
npm run mock:seed
```

Remove all mock data cleanly without touching real sites, devices, gateways, sessions, or settings:

```sh
npm run mock:clear
```

```sh
npm test
npm run typecheck
npm run build
```

## Docker

Build from `web/`:

```sh
docker build -t pulse-web .
```

The image uses `node:24-alpine` and listens on port `8000`. Pass runtime settings via `--env-file .env.local` or environment variables.
