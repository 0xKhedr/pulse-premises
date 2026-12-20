# Pulse Premises: architecture and implementation guide

Source review date: **16 December 2026**.

This document explains the implementation in this checkout: the web application, database, radio integrations, firmware, deployment, and supporting tools. It describes checked-in source and configuration, not an inspection of a running production installation. Actual secrets, private firmware headers, database contents, and machine-specific backup files are deliberately outside the report.

The most important architectural fact is that **Pulse is a full-stack Next.js application backed by PostgreSQL and authenticated through The Things Stack (TTS)**. Several older documents and scripts still describe the previous Python/SQLite/local-password/WebSocket application. Those descriptions do not match the current runtime; [the compatibility notes](#19-legacy-material-and-confirmed-discrepancies) identify the differences.

## Contents

1. [System purpose and architecture](#1-system-purpose-and-architecture)
2. [Repository layout](#2-repository-layout)
3. [Technology stack](#3-technology-stack)
4. [Startup, process model, and background work](#4-startup-process-model-and-background-work)
5. [Frontend architecture and pages](#5-frontend-architecture-and-pages)
6. [API architecture and conventions](#6-api-architecture-and-conventions)
7. [Authentication and authorization](#7-authentication-and-authorization)
8. [Database design and ownership](#8-database-design-and-ownership)
9. [Premises, maps, and placement](#9-premises-maps-and-placement)
10. [Profiles, sensor catalog, and firmware modules](#10-profiles-sensor-catalog-and-firmware-modules)
11. [Telemetry ingestion and live updates](#11-telemetry-ingestion-and-live-updates)
12. [Alarms, email, auditing, and exports](#12-alarms-email-auditing-and-exports)
13. [Provisioning, enrollment, and gateway approval](#13-provisioning-enrollment-and-gateway-approval)
14. [BLE relay, tracking, and downlinks](#14-ble-relay-tracking-and-downlinks)
15. [Dashboards and the building assistant](#15-dashboards-and-the-building-assistant)
16. [Firmware architecture](#16-firmware-architecture)
17. [Configuration, deployment, and operations](#17-configuration-deployment-and-operations)
18. [Development and validation](#18-development-and-validation)
19. [Legacy material and confirmed discrepancies](#19-legacy-material-and-confirmed-discrepancies)
20. [Extension guide and architectural constraints](#20-extension-guide-and-architectural-constraints)

## 1. System purpose and architecture

Pulse manages physical premises and the connected devices that monitor them. An operator can create sites, buildings, floors, zones, and assets; upload floor plans; position equipment; enroll radio nodes; assign telemetry profiles; review live measurements and historical analytics; send commands; and acknowledge or resolve alarms.

A **site is a TTS application**. Pulse adds premises and monitoring behavior to that application. This choice makes TTS application identifiers and access rights the common boundary between the radio network and the building management interface.

```mermaid
flowchart LR
    User[Browser: React and OpenLayers] --> App[Pulse: Next.js and Node.js]
    User -->|OAuth sign-in redirect| TTS[The Things Stack]
    App -->|User OAuth token: API and events| TTS
    TTS -->|Authenticated uplink webhook| App
    App -->|pulse schema| PG[(PostgreSQL)]
    TTS -->|TTS tables| PG
    TTS --> Redis[(Redis: TTS state)]
    TTS --> Blob[TTS blob storage]
    Sensor[LoRaWAN sensor or display] --> Gateway[LoRaWAN packet forwarder]
    BLE[BLE environmental sensor or tracker] --> Bridge[LilyGO BLE bridge]
    Bridge --> Gateway
    Gateway -->|UDP 1700 or Basics Station 1887| TTS
    App -.->|Optional guide-answer fallback| LLM[Local Ollama server]
    TTS --> Journal[Bounded gateway failure journal]
    Journal --> App
```

Pulse is a **modular monolith**: HTTP pages, API handlers, PostgreSQL access, an in-memory event bus, enrollment listeners, and periodic background jobs run in one long-lived Node.js process. TTS, PostgreSQL, and Redis are separate services. Python is used for setup and migration utilities, not as a dependency of normal application requests.

The system has two distinct kinds of gateway:

- A **LoRaWAN gateway** forwards radio packets to TTS using UDP or LoRa Basics Station.
- A **BLE bridge**, called an intermediate gateway in the interface, is itself a LoRaWAN end device. It receives BLE advertisements and transmits their contents through a real LoRaWAN gateway.

Confusing those roles leads to incorrect registration, formatter, and placement assumptions.

## 2. Repository layout

| Path | Purpose and status |
| --- | --- |
| [`web/`](web/) | Current full-stack application, dependencies, frontend, server modules, and tests. |
| [`web/app/`](web/app/) | Next.js App Router pages, OAuth handlers, and the catch-all API route. |
| [`web/components/`](web/components/) | Interactive React features grouped by domain. |
| [`web/lib/`](web/lib/) | Browser API helpers, event subscriptions, server authentication guards, and formatting. |
| [`web/server/`](web/server/) | Current business logic and PostgreSQL persistence, implemented as ES modules. |
| [`web/public/static/`](web/public/static/) | Local fonts, icons, manifest, and service-worker source. |
| [`firmware/`](firmware/) | Arduino sketches for LoRaWAN devices, BLE sensors, bridges, trackers, and experiments. |
| [`firmware/tests/`](firmware/tests/) | C++ host regression tests for BLE relay and control protocols. |
| [`tools/`](tools/) | Configuration generators, credential generators, migration utilities, firmware helper, and older administrative scripts. |
| [`tools/archive/`](tools/archive/) | Historical Python application snapshots and one-off source injection/refactoring scripts. These are not the active backend. |
| [`linux/`](linux/) | Host launcher, installation wrappers, TTS bootstrap, and gateway journal collection scripts. |
| [`windows/`](windows/) | Windows launch and installation wrappers. |
| [`deploy/`](deploy/) | Deployment guides, TTS image wrapper, optional application Compose overlay, and BLE protocol documentation. |
| `deploy/stack/` | Generated, gitignored TTS configuration. |
| `deploy/state/` | Gitignored runtime state, including the host-mode gateway journal. |
| `build/` | Gitignored compiled firmware, screenshots, database snapshots, migration outputs, and local operational artifacts. It is not the source of application behavior. |
| `uploads/`, `floorplans/` | Existing/local image assets. The current floor-plan API stores new images in PostgreSQL. |
| `docs/`, `thethingsstack/` | Ancillary/local directories; neither is imported by the current application entry point. |
| [`docker-compose.yml`](docker-compose.yml) | Default TTS, PostgreSQL, and Redis deployment; Pulse runs on the host in this mode. |
| [`Dockerfile`](Dockerfile) | Root-context production image for Pulse. |
| [`.env.example`](.env.example) | Main configuration template for the current host-oriented deployment. |

Private generated headers, environment files, builds, uploads, and deployment state are excluded through [`.gitignore`](.gitignore). [`.dockerignore`](.dockerignore) also excludes private credential headers and local state from the root Docker build context.

## 3. Technology stack

The package manifests are [`web/package.json`](web/package.json) and [`web/package-lock.json`](web/package-lock.json). The versions below are the lockfile resolutions in this checkout, not claims about the latest upstream releases.

| Layer | Implementation |
| --- | --- |
| Application runtime | Node.js; package engine requires 22.13.0 or newer; Docker uses Node 24 on Debian Bookworm slim. |
| Web framework | Next.js 16.5.1, App Router, custom HTTP entry point. |
| UI | React and React DOM 19.3.1, TSX, custom global CSS and SVG icons. |
| Type checking | TypeScript 5.9.3, strict mode, `@/*` aliases resolved under `web/`. |
| Database | PostgreSQL through `pg` 8.23.1; explicit SQL, no ORM. |
| Maps | OpenLayers 10.11.0; OpenStreetMap tiles for site maps and static image projections for floor plans. |
| Image processing | `sharp` 0.35.6. |
| Streaming | Fetch-based POST SSE and `eventsource-parser`; Node `EventEmitter` for Pulse events. |
| Email | `nodemailer` 10.6.7. |
| Archive downloads | `fflate` for firmware-template ZIP files. |
| PDF export | Small internal PDF 1.4 generator in [`pdf.mjs`](web/server/pdf.mjs). |
| Configuration loading | Next environment loading plus `dotenv` for an additional root environment file. |
| Radio backend | The Things Stack Open Source; Compose defaults to image version 3.36.2. |
| Supporting services | PostgreSQL 16 Alpine and Redis 7.4 Alpine in Compose. |
| Tests | Node's built-in test runner; Playwright tooling is present, with legacy browser scripts discussed later. |

The frontend uses React hooks and context directly. There is no Redux or separate client cache framework in the dependency list. Charts in the statistics interface are implemented in React/SVG rather than through a charting package.

## 4. Startup, process model, and background work

Primary source: [`web/server.mjs`](web/server.mjs), [`runtime.mjs`](web/server/runtime.mjs), [`db.mjs`](web/server/db.mjs).

### 4.1 Startup sequence

1. Run from `web/`, normally through a repository launcher or an npm script.
2. `@next/env` loads Next's environment files for the working directory.
3. The entry point reads `SBMS_ENV_FILE`, or the repository's `../.env` when present, and fills variables that are not already set. Existing process/Next-loaded values take precedence.
4. A relative `TTN_GATEWAY_ATTEMPT_LOG_DIR` from this extra file is resolved relative to that file. The entry point does not perform equivalent normalization for every legacy path variable.
5. Server/runtime modules are imported after environment loading.
6. Next is prepared in development mode when `--dev` is supplied; otherwise it serves the production build.
7. A native Node HTTP server delegates requests to Next, with a special `/healthz` handler.
8. The runtime starts the offline watchdog and gateway journal collector, then the server listens.

Port selection is `--port`/`-p`, then `PORT`, then `SBMS_HTTP_PORT`, then `8000`. The bind hostname is `HOSTNAME`, defaulting to `0.0.0.0`. A root environment or `web/.env.local` can therefore change behavior independently of the launcher defaults.

### 4.2 Database initialization

Initialization is lazy through `ready()`, used by Pulse requests, sessions, health checks, and background work. It executes [`schema.sql`](web/server/schema.sql), then seeds the built-in profiles if the profile library is empty. A failed initialization clears its cached promise so a later call can retry.

`globalThis` entries keyed with `Symbol.for(...)` share the database pool, transactions, event bus, and runtime state between the entry point and Next route bundles in the same process. This avoids accidentally creating independent copies of process-wide services during bundling or development reloads.

### 4.3 Periodic and long-lived work

| Work | Schedule/lifetime | Behavior |
| --- | --- | --- |
| Offline watchdog | Every 30 seconds, and immediately on runtime start | Finds commissioned devices with a previous uplink that have crossed the offline threshold and have no open offline alarm. |
| Gateway failure collector | Every 3 seconds, and immediately on runtime start | Reads new records from the bounded TTS connection journal into PostgreSQL candidates. |
| Enrollment listener | While a user-opened enrollment window remains active | Follows TTS gateway events with that user's refreshed OAuth session. |
| Pulse SSE connection | Until disconnect/abort | Subscribes to the in-memory event bus; sends a heartbeat comment every 30 seconds. |
| Session cleanup | On successful OAuth callback | Deletes sessions whose `updated_at` is older than 30 days. There is no separate cleanup timer in `runtime.mjs`. |

Each periodic callback has a local guard against overlapping its own execution. Errors are logged and the next interval can retry. Timers are unreferenced so they do not keep an otherwise stopped process alive.

On `SIGTERM` or `SIGINT`, Pulse stops timers, closes enrollment streams, closes HTTP connections, closes Next and the PostgreSQL pool, and has a five-second forced-exit fallback.

### 4.4 Health semantics

`GET /healthz` waits for initialization and executes `SELECT 1`. A successful JSON response reports `runtime: nodejs` and `database: postgresql`; a failure returns HTTP 503. This checks application/database availability. It does not prove radio coverage, successful OAuth, or working webhooks.

## 5. Frontend architecture and pages

### 5.1 Server pages and interactive clients

App Router server pages generally authenticate through [`web/lib/auth.ts`](web/lib/auth.ts), then render the shared [`Workspace`](web/components/layout/workspace.tsx) and a domain client component. Pages are normally marked `force-dynamic`; user-specific data is not a static export.

`requireUser(nextPath)` redirects anonymous users to `/login?next=...`. `readAsUser()` loads a TTS or Pulse resource for detail-page titles and converts inaccessible/missing resources into a 404 view. The root page redirects to `/admin` for signed-in users or `/login` otherwise.

The workspace supplies navigation, breadcrumbs, the site selector, the page search palette, user identity, logout, alarm toasts, and the building assistant. [`navigation.ts`](web/components/layout/navigation.ts) is the shared navigation definition used by the sidebar and related UI.

### 5.2 Site state and data access

[`SiteContext`](web/components/layout/site-context.tsx) contains the signed-in user, visible sites, selected site, loading state, and site reload function. The selected identifier is remembered under `pulse.site` in browser local storage. A site fixed by a detail-page URL takes precedence over the remembered selection.

Visible sites are loaded from the TTS applications API. The browser does not hold OAuth bearer tokens: it sends its session cookie to the same-origin Pulse server.

[`api-client.ts`](web/lib/api-client.ts) provides:

- `requestJson()`: fetch with `cache: no-store`, optional JSON serialization, consistent error parsing, and redirect to login on HTTP 401.
- `tts(...parts)`: encoded `/api/v3/...` URLs.
- `pulse(...parts)`: encoded `/api/v3/pulse/...` URLs.
- `streamEvents()`: POST SSE parsing, abort support, and reconnection five seconds after a dropped stream.

[`components/premises/data.ts`](web/components/premises/data.ts) is the main adapter between API messages and frontend premises types. It loads independent resources concurrently, merges TTS devices with Pulse records by device ID, adds Pulse-only BLE devices, and separates commissioned equipment from the unplaced inbox.

### 5.3 Page inventory

| URL | Main purpose |
| --- | --- |
| `/` | Redirect based on current session. |
| `/login` | Link into TTS OAuth sign-in and display callback errors. |
| `/admin` | Portfolio overview: premises counts, device connectivity/alarm counts, gateway health, and management links. |
| `/dashboards` | Overview, energy, environment, occupancy, safety, reports, and global analytics settings. |
| `/monitor` | Live site map and floor-plan inspection. |
| `/premises` | Premises tree, entity editor, drawing tools, floor-plan uploads, and equipment placement. |
| `/sites/[site_id]/buildings/[building_id]` | Building and floor overview. |
| `/sites/[site_id]/assets/[asset_id]` | Asset details and associated devices/readings. |
| `/sites/[site_id]/devices/[device_id]` | Device details, configuration, and downlinks. |
| `/device-capabilities-manager` | Inventory, profile/capability management, and enrollment. |
| `/gateway-monitor` | TTS gateway status and connection-request inbox. |
| `/admin/ble-bridges` | Enable bridges, inspect BLE children, routing, and tracker mode. |
| `/sensor-profile-manager` | List, clone, enable, disable, or remove sensor profiles. |
| `/sensor-profile-editor` | Guided profile editing. |
| `/sensor-profile-editor/advanced` | Same editor with advanced mode enabled. |
| `/sensor-catalog-manager` | Physical sensor catalog. |
| `/firmware-module-manager` | Firmware driver metadata and template downloads. |
| `/admin/alarms` | Filter, acknowledge, and resolve alarms, plus notification settings and per-device rule overrides. |
| `/admin/provision-options` | Provisioning information and bulk import. |
| `/admin/audit-log` | Administrative event history and export. |

The `/admin` path prefix is a navigation convention, not a universal administrator-only page guard. Most pages require a user; the API decides whether a particular mutation also requires TTS administrator status or application rights.

### 5.4 Refresh and presentation

The portfolio overview aggregates data in the browser and refreshes every 30 seconds while visible, also reacting to connectivity and visibility changes. It can substitute empty collections when individual requests fail, so counts alone are not proof that every upstream query succeeded.

[`use-premises.ts`](web/components/premises/use-premises.ts) performs initial loading and, in live mode, refreshes every 60 seconds and after telemetry/alarm events. Bursts of live events are coalesced with a 500 ms delay. Statistics pages also reload on Pulse events.

The main layout is desktop oriented, with global styles in [`globals.css`](web/app/globals.css), local font assets, and reusable resource/status UI. Map code is dynamically loaded with server rendering disabled because OpenLayers needs browser APIs.

## 6. API architecture and conventions

Primary source: [`app/api/v3/[...path]/route.ts`](web/app/api/v3/%5B...path%5D/route.ts), [`server/api.mjs`](web/server/api.mjs), [`errors.mjs`](web/server/errors.mjs).

### 6.1 Two APIs behind one origin

All API traffic enters the Node-runtime App Router catch-all:

- **`/api/v3/pulse/*`** is implemented by Pulse's local route registry.
- **Other `/api/v3/*` paths** are streamed to `TTS_URL` using the signed-in user's bearer token.

The proxy forwards method, path, query, selected content headers, and streamed body. It preserves upstream status and selected response headers, including total counts and warnings. It also carries the TTS SSE stream. Cookies and arbitrary browser headers are not blindly passed upstream.

### 6.2 Local request pipeline

1. For a mutation with an `Origin` header, compare its host against the request host; reject a mismatch. Requests without `Origin` are accepted by this check.
2. Match a registered method/path. Literal path segments win over parameter segments, so paths such as `devices/import` are not mistaken for device IDs.
3. Decode parameters and validate recognized entity identifiers.
4. Initialize the database.
5. Require a valid session unless the route is explicitly public.
6. Parse JSON object bodies where applicable; reject malformed JSON, arrays, and bodies over the configured 32 MiB string-length check.
7. Invoke the domain handler, which performs rights checks and field validation.
8. Return a native `Response`, or serialize a JSON result with `Cache-Control: no-store`.

This is a custom registry, not Express or a generated REST framework. Unsupported Pulse paths return a structured not-found error. Multipart routes, such as CSV import, read form data in the handler.

### 6.3 Message and error style

Pulse follows TTS conventions: nested `ids`, `application_ids`, singular request wrappers such as `end_device`, and `field_mask.paths` for updates. Read masks select top-level fields while keeping identifiers. They are not a general nested projection engine.

Example placement mutation:

```http
PUT /api/v3/pulse/applications/example-site/devices/example-node
Content-Type: application/json

{
  "end_device": {
    "placement": {
      "floor_ids": { "floor_id": "first-floor" },
      "x": 320,
      "y": 180
    }
  },
  "field_mask": { "paths": ["placement"] }
}
```

Identifiers generally use 3–36 lowercase letters/digits with single internal hyphens, validated in [`ids.mjs`](web/server/ids.mjs). User-facing slugs are separate from internal UUIDs.

`ApiError` uses a gRPC-style numeric code and TTS-shaped `ErrorDetails`, mapped to HTTP status codes. TTS errors retain the upstream response body. PostgreSQL unique violations become HTTP 409, while unexpected server failures are logged and returned as a generic HTTP 500.

### 6.4 Pulse endpoint map

All paths below are relative to `/api/v3/pulse`. `{app}` abbreviates `{application_id}`. This groups related operations; the module is the authoritative source for exact message fields.

| Paths | Methods/operations | Module |
| --- | --- | --- |
| `/applications/{app}/buildings`, `/floors`, `/zones`, `/assets`, and `/{entity_id}` under each collection | GET list/detail, POST create, PUT field-mask update, DELETE | `premises.mjs` |
| `/applications/{app}/floors/{floor_id}/picture` | GET authenticated PNG | `premises.mjs` |
| `/applications/{app}/premises.csv` | GET premises export | `premises.mjs` |
| `/applications/{app}/devices` and `/{device_id}` | GET list/detail, PUT Pulse properties, DELETE Pulse record | `end-devices.mjs` |
| `/applications/{app}/devices/{device_id}/uplink_messages` | GET history with time bounds, order, and limit | `end-devices.mjs` |
| `/applications/{app}/devices/{device_id}/alarm_rules` and `/{rule_code}` | GET effective rules, PUT/DELETE override | `end-devices.mjs` |
| `/applications/{app}/provision` | POST derived-identity device registration | `end-devices.mjs` |
| `/applications/{app}/devices/import` | POST multipart CSV | `end-devices.mjs` |
| `/applications/{app}/devices.csv` | GET inventory export | `end-devices.mjs` |
| `/applications/{app}/gateways` and `/{gateway_id}` | GET placements, PUT place, DELETE unplace | `gateways.mjs` |
| `/gateway_candidates` and `/{candidate_id}/accept` or `/reject` | GET inbox; POST decision | `gateways.mjs` |
| `/profiles`, `/{profile_id}`, `/validate`, `/{profile_id}/clone` | GET, POST, PUT, DELETE as appropriate | `profiles.mjs` |
| `/sensors`, `/firmware_modules`, and their individual records | GET, POST, PUT, DELETE | `profiles.mjs` |
| `/firmware_modules/template?name=...` | GET generated C++ template ZIP | `profiles.mjs` |
| `/applications/{app}/alarms`, `/{alarm_id}/acknowledge`, `/{alarm_id}/resolve` | GET list/CSV; POST lifecycle action | `alarms.mjs` |
| `/alarm_recipients` and `/{recipient_id}` | GET, POST, PUT enabled state, DELETE | `alarms.mjs` |
| `/alarm_email_template` | GET, PUT | `alarms.mjs` |
| `/audit_events` | GET filtered JSON/CSV | `alarms.mjs` |
| `/applications/{app}/enrollment`, `/open`, `/close` | GET state; POST open/close | `enrollment.mjs` |
| `/applications/{app}/enrollment/candidates/{dev_eui}/{action}` | POST accept, reject, reconsider, revoke, or check | `enrollment.mjs` |
| `/applications/{app}/enrollment/candidates/bulk` | POST bulk accept/reject | `enrollment.mjs` |
| `/applications/{app}/ble_bridges`, `/{device_id}`, `/{device_id}/sensors` | GET bridges/children, PUT enable, POST register child | `ble.mjs` |
| `/applications/{app}/ble_sensors/{device_id}` | PUT route, enabled state, or role | `ble.mjs` |
| `/applications/{app}/ble_sensors/{device_id}/downlinks` | GET latest command; POST command/retry | `ble-control.mjs` |
| `/webhooks/uplink` | POST authenticated TTS delivery; no browser session required | `uplinks.mjs` |
| `/events` | POST application-scoped SSE subscription | `events.mjs` |
| `/applications/{app}/dashboards/{section}` | GET JSON, CSV, or PDF analytics | `dashboards.mjs` |
| `/dashboard_settings` | GET, PUT | `dashboards.mjs` |
| `/assistant/suggestions`, `/assistant/chat` | GET suggestions; POST question | `assistant.mjs` |

OAuth paths are `/oauth/login`, `/oauth/callback`, and `/oauth/logout`. The health path is `/healthz`. The current source does not generate an OpenAPI document.

## 7. Authentication and authorization

Primary source: [`auth.mjs`](web/server/auth.mjs), [`tts.mjs`](web/server/tts.mjs), [`linux/stack-init.sh`](linux/stack-init.sh).

### 7.1 Sign-in flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant P as Pulse
    participant T as TTS OAuth
    participant D as PostgreSQL
    B->>P: GET /oauth/login?next=...
    P-->>B: State cookie and redirect to TTS
    B->>T: Sign in and authorize pulse client
    T-->>B: Redirect /oauth/callback?code=...&state=...
    B->>P: OAuth callback
    P->>T: Exchange code with pulse client secret
    P->>T: Read auth_info
    P->>D: Save session and OAuth tokens
    P-->>B: HttpOnly session cookie and safe local redirect
```

The `pulse` OAuth client is created inside the TTS container during bootstrap. Pulse uses authorization code exchange with client authentication at `/oauth/token`. It obtains the TTS user ID and administrator flag from `/api/v3/auth_info`.

The temporary `pulse_oauth_state` cookie lasts ten minutes. Return paths are restricted to safe local paths. State and session-secret comparisons use timing-safe comparison.

### 7.2 Session storage and refresh

The browser holds `pulse_session=<uuid>.<random-secret>`. The database holds the SHA-256 hash of that secret and the OAuth access/refresh tokens. Cookies use `HttpOnly`, `SameSite=Lax`, `Path=/`, and optionally `Secure` through `COOKIE_SECURE`. The session cookie is issued for 30 days.

OAuth tokens stay server-side, but are stored as usable token strings in PostgreSQL; the application does not add encryption at rest to those columns. Database and backup access therefore include access to credentials.

When an access token expires within the next minute, Pulse refreshes it inside a transaction using `SELECT ... FOR UPDATE`. This serializes refresh-token rotation across concurrent requests. A token-exchange failure represented as `ApiError` removes the session. Logout deletes the local session and redirects to TTS logout.

The cookie duration is not a separately enforced sliding inactivity policy in `sessionFromCookie()`: old-row cleanup runs at login, and token refresh updates session timestamps. Do not infer the old `SESSION_TTL_SECONDS` behavior from the legacy template.

### 7.3 Rights model

| Pulse operation family | Typical TTS right |
| --- | --- |
| Read premises, subscribe to application events | `RIGHT_APPLICATION_INFO` |
| Change premises or gateway placement | `RIGHT_APPLICATION_SETTINGS_BASIC` |
| Read device inventory, alarms, or dashboards | `RIGHT_APPLICATION_DEVICES_READ` |
| Change devices, enroll, acknowledge/resolve alarms | `RIGHT_APPLICATION_DEVICES_WRITE` |
| Read individual uplink history | `RIGHT_APPLICATION_TRAFFIC_READ` |
| Queue BLE downlinks | Device write plus `RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE` |
| Change shared library, recipients/templates, analytics settings; read audit events | TTS administrator flag where explicitly required |

`RIGHT_APPLICATION_ALL` satisfies application checks. `requireRights()` bypasses local application-right checks for a session marked as administrator and otherwise caches each application's rights lookup within that request. Upstream TTS calls still execute with the user's token and retain upstream enforcement.

Some global read endpoints, such as catalogs, email recipients/templates, settings, and the gateway candidate inbox, require a session but do not apply per-application filtering. Gateway acceptance relies on TTS to authorize gateway creation; candidate rejection has no additional administrator guard. The UI's labels should not be treated as a stronger boundary than these actual handlers.

## 8. Database design and ownership

### 8.1 Ownership split

TTS remains authoritative for users, applications/sites, radio gateway identities, LoRaWAN device registration, root keys, network sessions, payload formatters, and registry locations. Pulse references those entities by TTS string identifiers and owns building-management data.

Both services default to the same PostgreSQL database, `ttn_lorawan`, but Pulse creates its own **`pulse` schema**. Redis is used by TTS; the Pulse application has no Redis client dependency or shared event bus backed by Redis.

BLE children are the exception to the shared device registry model: they exist only in `pulse.end_devices`, with transport `ble`, and are not registered individually in TTS.

### 8.2 SQL access model

[`db.mjs`](web/server/db.mjs) creates one `pg.Pool` with up to ten connections. `query()` returns rows, `one()` returns the first row, and helpers insert/update/delete rows under the `pulse` schema. Values are parameterized; dynamic helper identifiers are restricted to validated SQL identifier syntax.

`transaction(callback)` uses `AsyncLocalStorage` to send nested queries through the same connection. Nested transaction calls reuse the enclosing transaction; they do not create savepoints.

Tables use generated UUID primary keys, application-supplied `created_at`/`updated_at` timestamps, human-facing string IDs, and unique indexes. JSONB holds telemetry, geometry, profile configuration, snapshots, and audit details. Pictures use `bytea`; capabilities use PostgreSQL arrays.

There are **29 tables** in the checked-in Pulse schema:

| Group | Tables | Responsibility |
| --- | --- | --- |
| Sessions/images | `user_sessions`, `pictures` | OAuth-backed sessions and floor-plan image bytes. |
| Premises | `buildings`, `floors`, `zones`, `assets` | Hierarchy, names, building footprints, zone polygons, image dimensions. |
| Equipment | `end_devices`, `gateways` | Pulse device state and application/floor placement for TTS gateways. |
| Telemetry/tracking | `uplink_messages`, `ble_sightings` | Normalized history and latest sighting per tracker/bridge pair. |
| Device library | `sensors`, `firmware_modules`, `profiles`, `profile_fields`, `profile_rules`, `profile_sensors`, `profile_versions` | Hardware metadata, schema/decoder definitions, rules, associations, and version snapshots. |
| Configuration history | `end_device_configurations` | Profile assignment/version/checksum/status history. |
| Alarms | `alarms`, `alarm_rule_states`, `alarm_rule_overrides`, `alarm_recipients`, `alarm_email_templates` | Alarm lifecycle, debounce/cooldown state, per-device overrides, email destinations/template. |
| Audit | `audit_events` | Actor/action/target/application details. |
| Discovery | `enrollment_candidates`, `gateway_candidates`, `gateway_journal_cursors` | Verified join requests, unregistered gateway attempts, and journal progress. |
| Analytics | `dashboard_settings` | Global JSON settings keyed by name. |
| BLE control | `ble_downlinks` | Latest command per BLE child and its application status. |

### 8.3 Relationships and integrity

```mermaid
erDiagram
    TTS_APPLICATION ||--o{ BUILDING : identifies_site
    BUILDING ||--o{ FLOOR : contains
    FLOOR ||--o{ ZONE : optionally_contains
    ZONE ||--o{ ASSET : optionally_contains
    FLOOR ||--o{ ASSET : optionally_contains
    PROFILE ||--o{ PROFILE_FIELD : defines
    PROFILE ||--o{ PROFILE_RULE : defines
    PROFILE ||--o{ END_DEVICE : assigned_to
    END_DEVICE ||--o{ UPLINK_MESSAGE : records
    END_DEVICE ||--o{ ALARM : raises
    END_DEVICE ||--o{ BLE_SIGHTING : observed_as_tracker
    END_DEVICE ||--o| BLE_DOWNLINK : latest_command
```

These are conceptual relationships. **The SQL deliberately declares no foreign key constraints.** Application functions resolve references, derive ancestors, clean up children, and maintain consistency. Direct SQL or incomplete mutations can therefore leave dangling references.

Building/floor/zone/asset IDs are unique within an application. End devices are unique by `(application_id, device_id)`. Gateway IDs and BLE sensor identities have global unique indexes. Profile codes and identifiers are also global.

### 8.4 Schema evolution and seeding

Startup executes `CREATE ... IF NOT EXISTS` statements. There is no numbered current PostgreSQL migration runner or schema-version ledger in `db.mjs`. This initializes new tables/indexes but does not add changed columns to an existing table automatically. A schema change needs an explicit migration strategy.

[`seeds.mjs`](web/server/seeds.mjs) seeds profiles only if the library is empty. [`seeds.json`](web/server/seeds.json) currently contains `CAYENNE_LPP_V1` (Universal Cayenne LPP) and `ESPCAM_METER_V1` (ESP32-CAM Meter Reader), with their fields and rules. It is not a complete demo-premises generator or a migration that updates every existing profile.

No automatic retention, telemetry partitioning, or historical downsampling job is present. Device deletion removes selected runtime state but retains uplink history, configuration history, and resolved alarm history.

## 9. Premises, maps, and placement

Primary source: [`premises.mjs`](web/server/premises.mjs), [`premises/data.ts`](web/components/premises/data.ts), [`premises-map.tsx`](web/components/premises/premises-map.tsx).

### 9.1 Hierarchy

The usual hierarchy is site → building → floor → zone → asset → device. It is intentionally flexible: a zone may be on the site map without a floor, and an asset may belong directly to the site, to a floor, or to a zone. Devices may be commissioned to the site without a more specific placement.

`resolvePlacement()` resolves public identifiers to UUID references. The deepest supplied target determines the ancestors, and supplied floor/zone ancestors must agree. Devices attached to a moved asset follow its updated placement.

Deleting premises recursively removes contained premises, clears affected placement columns on devices/gateways, and removes floor images. Equipment identities remain. Removing a zone or asset can preserve higher placement levels; removing a building/floor clears affected floor coordinates. This cleanup is implemented in application transactions rather than database cascades.

### 9.2 Coordinates and maps

| Surface | Stored coordinate convention | Rendering |
| --- | --- | --- |
| Site map | `x = longitude`, `y = latitude` | OpenLayers converts lon/lat to/from its geographic map projection and uses OSM tiles. |
| Floor plan | Image pixels, origin at top left, Y increasing downward | Custom pixel projection and static floor image; rendering flips Y where needed. |

Buildings have GeoJSON polygon footprints. Zones have GeoJSON polygon geometry in the coordinate system of their surface. The handler validates a finite polygon ring with at least four coordinates; it is not a full topological geometry validator.

For registered LoRaWAN devices on the site map, position is TTS `locations.user`; Pulse owns floor-plan pixel positions. For BLE devices, Pulse owns site-map positions too. TTS gateway site locations are taken from antenna location; Pulse stores their floor-plan placements.

Site center/zoom are TTS application attributes (`pulse-latitude`, `pulse-longitude`, `pulse-zoom`). Optional `pulse-map-bounds` restricts the map view and makes the normal site-view save function reject changes for a locked campus.

The editor draws footprints/zones and translates device/gateway markers. The monitor uses the same premises representation for inspection and live readings. Assets act as logical containers; their associated devices provide measurements.

### 9.3 Floor-plan image lifecycle

Images arrive as base64 `picture.embedded.data` in a floor create/update message. Pulse accepts JPEG, PNG, or WebP, limits decoded input to 20 MiB and 40 million pixels, auto-rotates, converts to PNG through Sharp, stores bytes in `pulse.pictures`, and records width/height on the floor.

The authenticated picture URL includes a picture-ID version query. Responses are private, immutable PNGs cached for up to a year, with a restrictive content security policy. Replacing a floor picture deletes the old picture row. New floor plans do not depend on a filesystem upload directory.

## 10. Profiles, sensor catalog, and firmware modules

Primary source: [`profiles.mjs`](web/server/profiles.mjs), [`end-devices.mjs`](web/server/end-devices.mjs).

A sensor profile is the contract between a device payload, its decoder, monitoring UI, and alarm rules. It contains:

- Profile code/name/version, node type, capabilities, enabled state, and lifecycle status.
- Payload version, encoder key, FPort, expected interval, and TTS formatter selection/code.
- Telemetry field definitions: type, label/unit, payload metadata, bounds, precision, required/null behavior, and display visibility.
- Alarm rule definitions: field, operator, thresholds/expected values, severity, text, debounce, cooldown, and auto-resolution.
- Physical sensor and optional firmware-module associations, including role and bus/configuration metadata.

Validation normalizes values, enforces unique field/rule keys, validates references, checks numeric bounds/operators, and requires a `decodeUplink` function marker for JavaScript formatters. This checks the definition; it does not compile or execute arbitrary formatter code locally. TTS executes the assigned formatter.

The schema checksum is SHA-256 of a canonicalized definition, excluding enabled/status flags. Saving a definition replaces its child rows in one transaction and stores a version snapshot. Definition edits increment the profile version. Built-in profiles can have status/enabled changed but must be cloned before definition editing. Profiles assigned to devices and system profiles cannot be deleted.

Assigning a profile records an entry in `end_device_configurations`, updates capabilities/version/checksum, and resolves old profile alarms when the assignment changes. LoRaWAN assignments start as `formatter_pending`, attempt to update the TTS Application Server formatter, and become `applied` on success. A formatter failure records an error for review. BLE assignments can become applied without a child-device formatter because decoding is handled by the relay path.

The sensor catalog and firmware-module library are metadata registries. The template endpoint generates a ZIP containing C++ class/encoder skeletons and integration instructions. It does **not** compile firmware, distribute drivers to deployed boards, or perform firmware OTA updates. Template instructions mention a registry-based firmware layout that the standalone checked-in sketches do not universally implement.

## 11. Telemetry ingestion and live updates

Primary source: [`uplinks.mjs`](web/server/uplinks.mjs), [`events.mjs`](web/server/events.mjs).

### 11.1 Webhook installation and authentication

When Pulse lists an application's devices, it asynchronously calls `linkApplication()`. If `PULSE_WEBHOOK_SECRET` is configured, it creates/updates the TTS webhook named `pulse` with the user's token. Successful links are remembered once per process; a failed attempt removes that marker so a later device listing can retry.

The webhook points to:

```text
{PULSE_WEBHOOK_URL}/api/v3/pulse/webhooks/uplink
```

TTS sends **`X-Pulse-Webhook-Secret`**. Pulse compares this against `PULSE_WEBHOOK_SECRET` using a timing-safe comparison. Missing configuration disables delivery with a service-unavailable response. This route is public with respect to browser sessions, but requires the webhook secret.

There is no automatic old `/ttn-webhook` alias in the current route source. The fallback base URL inside `linkApplication()` uses `host.docker.internal` and port `PORT` or 3000, so explicitly setting `PULSE_WEBHOOK_URL` is important outside that arrangement.

### 11.2 Ingestion sequence

```mermaid
sequenceDiagram
    participant T as TTS Application Server
    participant U as Pulse uplink handler
    participant D as PostgreSQL
    participant E as Pulse event bus
    participant B as Browser SSE subscriber
    T->>U: ApplicationUp and webhook secret
    U->>D: Find/create device; update liveness
    U->>U: Dispatch FPort and validate/normalize payload
    U->>D: Transaction: rule state, alarms, latest telemetry, history
    U->>E: Publish alarm and telemetry events after commit
    E-->>B: Application-scoped SSE event
    B->>U: Reload current view data
    U-->>T: Successful webhook response
```

The concrete flow is:

1. Require TTS end-device/application identifiers and an uplink object.
2. Find the Pulse record. Unknown TTS devices are auto-discovered as unplaced, receive the default active profile, and create an audit event. A configurable global unplaced-device cap bounds discovery.
3. Update liveness and DevEUI, mark accepted enrollment candidates online, and resolve open `SYSTEM_OFFLINE` alarms.
4. Dispatch special ports: 10 nickname, 30 BLE relay, 31 BLE acknowledgment, and 32 bridge heartbeat. Other uplinks use the decoded payload supplied by TTS.
5. Load/default the assigned profile and reject inactive, outdated-version, or mismatched-checksum configurations.
6. Normalize and validate telemetry; add radio/battery metadata.
7. In a transaction, optionally learn display fields, evaluate profile/health alarms for placed devices, refresh the alarm summary, update latest device telemetry, and append historical telemetry.
8. Publish raised alarms and telemetry events after commit.

Liveness/special-port updates occur before the main sample transaction. A rejected measurement can therefore still update `last_seen_at`. The whole webhook is not one database transaction spanning external services.

### 11.3 Normalization and enrichment

Field keys are lowercased/trimmed and selected Cayenne names map to canonical keys: for example `relative_humidity_2` supplies `humidity`, `luminosity_*` supplies `lux`, and `presence_*` supplies `motion`. Valid nested Cayenne GPS values are flattened into latitude/longitude/altitude channel fields.

Profile fields validate required/nullability rules, number/integer/boolean/string conversion, ranges, and decimal precision. Reported profile code and payload version must agree when provided. System metadata and supported channel primitives are retained; the universal Cayenne profile also preserves additional primitive readings.

Field learning is enabled by default and limited to 40 auto-learned fields per profile. It only learns eligible scalar keys that survive normalization, skipping system keys and channel-suffixed fields. It is not arbitrary schema inference over the original webhook JSON.

Battery percentage can be estimated from voltage using a clamped linear 3.3–4.2 V range. External/USB/mains power is marked separately. Battery status is low at 20% or below and critical at 10% or below. Radio metadata uses the strongest received RSSI entry; signal quality considers both RSSI and SNR.

### 11.4 History and connectivity state

Latest readings live on `end_devices.telemetry`; normalized samples are appended to `uplink_messages.decoded_payload`. The history route supports `after`, `before`, ordering, and a limit capped at 5,000 rows.

Connectivity is derived from `last_seen_at`: `never_connected`, `online`, `stale`, or `offline`. Defaults are 300 seconds to stale and 86,400 seconds to offline. Placement/commissioning is a separate property. Alarm state can affect the displayed marker style without changing the underlying connectivity age.

The current uplink table has no general webhook-delivery idempotency key or unique frame-counter constraint. BLE samples have explicit replay checks; ordinary LoRaWAN webhook retries do not receive an equivalent history deduplication guarantee from this implementation.

### 11.5 Live events

Pulse emits TTS-shaped events with `name`, `time`, `identifiers`, `data`, and `unique_id`. Important names include `pulse.end_device.telemetry`, `pulse.alarm.raise`, and `pulse.alarm.update`.

`POST /api/v3/pulse/events` accepts application identifiers, checks application read rights, and streams only matching applications. The stream is in memory and has no durable replay cursor, backlog, or `Last-Event-ID` recovery. Clients reload database-backed views after events and reconnect after transport failure.

Authorization is checked when opening the SSE stream. The current listener does not re-check the session or application rights for every event. A live connection's behavior should not be inferred from older WebSocket revocation tests.

## 12. Alarms, email, auditing, and exports

### 12.1 Rule state machine

[`alarms.mjs`](web/server/alarms.mjs) evaluates effective profile rules after applying per-device threshold/enabled overrides. Supported operators include numeric comparisons, inclusive `between`, `outside`, equality/inequality, text `contains`, and boolean tests.

For each device/rule, `alarm_rule_states` tracks whether the condition is active, when it first matched, its last trigger/clear time, open alarm reference, and occurrence count. A rule raises an alarm after debounce has elapsed, only when it has no unresolved alarm and cooldown permits another trigger. Debounce advances when samples arrive; no independent rule timer synthesizes measurements.

Missing values leave an enabled rule's existing alarm latched. A cleared/disabled rule can auto-resolve its alarm if configured. Manual acknowledgment records who saw the alarm; it does not resolve the condition. Resolution closes it and recomputes the device summary. Profile changes resolve prior profile alarms and reset their runtime state.

Placed devices also receive system battery/signal checks. The 30-second watchdog raises an offline alarm for devices with prior telemetry once the offline threshold passes. Never-connected or unplaced devices do not receive watchdog offline alarms. A later uplink resolves `SYSTEM_OFFLINE` alarms.

The summary (`alarm_active`, `alarm_message`) is computed from unresolved alarms. Raised alarms and manual lifecycle changes publish events. Automatic resolutions do not all emit separate alarm-update events; telemetry reloads and polling expose the resulting stored state.

### 12.2 Email

Email controls are disabled placeholders. Pulse does not send messages or connect to an SMTP server. Saved recipients and templates remain available for future use.

Recipients/templates are global rather than stored per site. Their mutations require a TTS administrator, while their read routes require a session.

### 12.3 Audit and exports

[`audit.mjs`](web/server/audit.mjs) stores TTS user IDs or system actor strings, action, target type/ID, optional application, and details. Details are recursively redacted by sensitive key names before storage. Not every mutation/audit pair shares a transaction, and TTS operations sent directly through the generic proxy do not automatically create Pulse audit events.

[`exports.mjs`](web/server/exports.mjs) generates CSV, JSON-serializes structured cells, quotes CSV-sensitive characters, recursively redacts sensitive keys, and prefixes cells that could be interpreted as spreadsheet formulas. Inventory export merges TTS names with Pulse placement/profile/state; premises and alarm exports use their corresponding tables. Audit exports are administrator-only.

[`pdf.mjs`](web/server/pdf.mjs) writes simple multi-page A4 PDF objects directly in JavaScript. Reports contain textual metadata, KPIs, and notes; they are not screenshots of the dashboard or a browser-based print pipeline. Text conversion is largely ASCII-oriented.

## 13. Provisioning, enrollment, and gateway approval

### 13.1 Stable LoRaWAN identity

[`identity.mjs`](web/server/identity.mjs) derives DevEUIs from a six-byte chip MAC:

1. Insert `FFFE` into the MAC to form eight bytes.
2. Hash the normalized `DEVEUI_NAMESPACE` with SHA-256.
3. XOR the eight-byte MAC form with the first eight hash bytes.

`recoverMac()` reverses the transform when the embedded marker matches. Firmware credential generation uses the same namespace mask and handles the byte order LMIC expects. Changing the namespace changes derived identities, so it is part of the deployed identity contract.

### 13.2 Direct provisioning and import

Provisioning takes a chip MAC, profile, optional placement/name/ID, and verifies supplied profile metadata when present. It derives the DevEUI and uses configured JoinEUI/shared AppKey. The response includes the provisioned identity and firmware-facing configuration; authorized provisioning responses can therefore contain root credentials even though audit/export helpers redact them.

[`integrations.mjs`](web/server/integrations.mjs) registers an OTAA device across the TTS **Identity Server, Join Server, Network Server, and Application Server**, then configures the profile formatter. It reads component addresses from the application's TTS configuration. An existing Identity Server device is reused only if its DevEUI matches.

These external operations are sequential API calls, not a distributed transaction. Partial registration can occur; inspection/retry tools and enrollment status expose the component state.

CSV import accepts a multipart file up to 2 MiB and at most 1,000 device rows. It resolves/creates buildings, floors, and optional zones, registers devices, and applies placement/profile. Each row returns success or an error independently. A missing CSV AppKey is randomly generated, so corresponding firmware still needs matching credentials. The import is not an all-or-nothing transaction over the entire file or TTS.

Deleting a Pulse device removes its Pulse portion; registered TTS components must also be deleted through TTS operations. The device UI handles the two stores. Bridges with children cannot be removed until the children are reassigned/removed.

### 13.3 Over-the-air enrollment

[`enrollment.mjs`](web/server/enrollment.mjs) opens an application-scoped scan window using the initiating user's session. Default duration is 600 seconds, capped to one hour; default discovery quota is ten new candidates per window. Selected gateway IDs come from configuration or gateways visible to the user.

Pulse listens to TTS gateway events for raw 23-byte LoRaWAN Join-Request frames, checks the expected JoinEUI, and verifies the four-byte MIC using AES-CMAC with `LORAWAN_APP_KEY`. A gateway hearing a request is not itself approval. A verified identity becomes a persistent pending candidate with radio metadata and a hash of the key used to verify it.

Accepting a candidate checks that configured credentials still match the verification, registers it in TTS, creates its unplaced Pulse device/profile, and moves it through `registering` → `awaiting_join`. Failures become `registration_failed`; a subsequent uplink makes it `online`. Rejection, reconsideration, component checks, revocation before first uplink, and bulk pending decisions are supported.

Scan-window controllers/timers live in memory; candidates live in PostgreSQL. Restarting Pulse closes active scans but preserves candidates. A candidate waiting longer than `AUTO_ENROLLMENT_JOIN_WAIT_SECONDS` is highlighted for attention. Enrollment needs both the application's device-write rights and upstream gateway-event access.

### 13.4 Gateway connection inbox

TTS continues to require registered gateways. The inbox is built from failed connection attempts, not by allowing unknown gateways onto the network.

[`stack-entrypoint.sh`](linux/stack-entrypoint.sh) directs JSON stderr through a FIFO into [`stack-journal.awk`](linux/stack-journal.awk), preserving Docker stderr while writing relevant failures to a rotating journal. Records contain boot ID, sequence, epoch time, and the JSON event. A heartbeat file is touched every ten seconds.

The Pulse collector reads current/previous files with bounded reads, parses relevant UDP/Basics Station registration/authentication errors, validates identity/source IP, and updates persistent candidates. PostgreSQL cursors prevent already-consumed boot/sequence records from being counted repeatedly. Collector status reports missing/stale journal conditions; a fresh heartbeat is expected within 45 seconds.

Accepting a candidate registers a TTS gateway under the signed-in user and may associate it with an application. Basics Station candidates require authenticated connections. Gateway API-key creation/configuration and physical gateway setup still need the appropriate TTS operations. Pulse receives journal files, not Docker socket access.

## 14. BLE relay, tracking, and downlinks

### 14.1 BLE identity and trust model

[`ble.mjs`](web/server/ble.mjs) uses a shared 32-byte building key from `BLE_RELAY_KEY`, expressed as 64 hexadecimal digits. Sensors, bridges, and the server must share that key. The BLE advertisements are authenticated with truncated HMAC-SHA256; the custom BLE layer does not encrypt their measurement contents.

A bridge must be a Pulse LoRaWAN device explicitly enabled with role `ble_bridge`. A BLE child is identified by a six-byte stable hardware identity and gets device ID `ble-<lowercase identity>`. A child belongs to the bridge's application. A new authenticated sample can auto-discover the child with the universal Cayenne profile; manually registering a child is also supported.

The software limits a bridge to 32 child records, matching its firmware telemetry slots. Environmental children normally route through their assigned bridge. Trackers may be reported by multiple bridges in the same application. Disabled children and invalid/cross-application routes are rejected.

### 14.2 Uplink protocol

BLE manufacturer advertisements carry a 24-byte authenticated frame; the bridge appends RSSI and age to create a 27-byte LoRaWAN FPort 30 payload.

| Byte positions | Meaning |
| --- | --- |
| 0 | `B1` environmental sample or `B2` localization-only tracker. |
| 1–6 | Stable sensor/tracker identity. |
| 7–12 | Monotonic unsigned 48-bit sequence, big-endian. |
| 13–15 for B1 | Signed temperature in tenths of a degree, then humidity in half-percent units. |
| 13–15 for B2 | Signed reference RSSI at one meter, then two required zero bytes. |
| 16–23 | First eight bytes of HMAC-SHA256 over bytes 0–15. |
| 24 | Signed RSSI added by the bridge. |
| 25–26 | Sample age in seconds added by the bridge, big-endian. |

The server verifies signature, identity, bounds, age (at most 300 seconds), and sequence. RSSI/age are bridge-added metadata, outside the sensor's signed 16-byte body; they are not independently signed by the sensor.

Environmental replay protection uses an atomic increasing-sequence update on the child. Tracker replay protection is per `(application, tracker, bridge)`, allowing the same broadcast to contribute a sighting from multiple bridges.

### 14.3 Indoor tracking

[`tracking.mjs`](web/server/tracking.mjs) selects recent sightings from placed bridges that have coordinates, using a default 120-second positioning window. It converts RSSI to a relative distance with a log-distance model:

```text
distance = max(0.25, 10 ^ ((referenceRSSI - measuredRSSI) / (10 * pathLossExponent)))
weight   = exp(-ageSeconds / 120) / max(distance², 0.25)
```

The default reference is −59 dBm and path-loss exponent is 2.5. B2 packets can carry the tag's calibrated reference RSSI.

The estimator picks the floor/site group with the highest combined signal weight. One bridge produces proximity at that bridge; two produce weighted interpolation; three or more refine position and coordinate scale with damped Gauss-Newton multilateration, bounded around bridge positions. The scale estimate lets it work with either floor pixels or site-map coordinates.

Confidence is labeled low/medium/high/very-high for one/two/three/four-or-more bridges. These labels describe bridge count, not a calibrated probability or guaranteed distance accuracy. The resulting point is matched against same-surface zone polygons and written back as tracker placement, with bridge count/confidence in telemetry.

The bridge sends one sample per global forwarding interval, shared across devices. A tag broadcasting every second does not imply a one-second location refresh. Queue delay, airtime, reception gaps, bridge placement, and the server sighting window all affect results.

### 14.4 BLE command flow

Primary source: [`ble-control.mjs`](web/server/ble-control.mjs), [`BLE_DOWNLINKS.md`](deploy/BLE_DOWNLINKS.md), and firmware `BleControlProtocol.h`.

```mermaid
sequenceDiagram
    participant UI as Browser
    participant P as Pulse
    participant T as TTS
    participant G as BLE bridge
    participant S as BLE sensor
    UI->>P: POST child downlink
    P->>P: Persist latest command and sequence
    P->>T: Push confirmed FPort 43 downlink to bridge
    T-->>G: Deliver in Class A receive window
    G-->>S: Signed BLE command/fragments during wake window
    S->>S: Persist replay guard and apply command
    S-->>G: Signed acknowledgment
    G->>T: FPort 31 acknowledgment uplink
    T->>P: Uplink webhook
    P->>P: Match sensor, bridge, sequence, and value; mark applied
    UI->>P: Reload latest command status
```

Supported environmental-sensor commands are a sampling interval of 30–86,400 seconds or a message of 1–29 UTF-8 bytes. The message is printed on Serial and triggers two LED pulses on supported firmware. Tracker emitters do not receive commands.

Commands are signed with the building key and an independent 48-bit sequence. Interval command/ACK tags are `C1`/`C2`; a full message is `D1`, fragmented over BLE as `D2` start and `D3` parts, with `D4` acknowledgment. Message ACKs contain length and CRC16-CCITT-FALSE to identify the requested text, protected by HMAC.

`ble_downlinks` stores only the latest command per child. Queueing transitions through `queueing` to `queued`, `queue_failed` for a definite TTS 4xx refusal, or `queue_unknown` for an uncertain outcome. A matching sensor ACK sets `applied`. A new command replaces the previous one; retry keeps the same sequence/value so an already-applied message does not blink again.

A confirmed LoRaWAN downlink proves bridge-level reception only. Pulse requires the authenticated child ACK before claiming application. There is no automatic timeout/retry scheduler; the UI offers retry. The bridge persists up to eight latest commands, separately from its 32 telemetry slots.

## 15. Dashboards and the building assistant

### 15.1 Analytics pipeline

[`dashboards.mjs`](web/server/dashboards.mjs) reads Pulse devices, history, alarms, and premises. It supports overview, energy, environment, occupancy, and safety sections, filtered by application and optional building/floor/zone.

Canonical metric aliases map device-specific keys to temperature, humidity, CO2, PM2.5, illuminance, occupancy, power, energy, water flow, renewable energy, and safety flags. Current KPIs distinguish live, stale, no-data, and not-configured states. Live environmental values are averaged; occupancy/power are summed; safety flags use maximum. Missing current values generally remain null.

Historical rows are fetched from PostgreSQL and bucketed in JavaScript. Samples are averaged per device per bucket before combining across devices, which avoids overweighting devices that report more frequently. Standard ranges/buckets are one hour/one minute, 24 hours/15 minutes, seven days/two hours, and 30 days/six hours, with custom ranges also supported. Current and preceding periods are compared.

Energy prefers positive deltas of cumulative `energy_kwh` meters and otherwise integrates consecutive power samples with the trapezoidal rule, capping the integrated gap at two hours. Cost uses a flat tariff or configured time-of-use periods. Renewable totals use cumulative solar-meter deltas. These are computed estimates from recorded samples, not a billing engine.

Environment includes thresholds, a heuristic 0–100 comfort score, time above CO2 warning, and zone/device views. Occupancy includes hourly profiles, peak windows, configured zone capacities, utilization, and occupancy-versus-power regression. Safety summarizes configured live flags and recent alarms. The hourly occupancy display uses zero for an empty hourly bin, so the general null-data policy is not universal in every chart.

Analytics thresholds and tariff/freshness/timezone/capacity settings live in global `dashboard_settings`. They are separate from profile alarm thresholds; changing a dashboard warning does not automatically change alarm rules. Settings mutations require administrator status.

CSV reports export KPI rows; PDF reports use the internal text-based renderer. [`dashboards-client.tsx`](web/components/dashboards/dashboards-client.tsx) renders charts and report/settings interfaces.

### 15.2 Building assistant

[`assistant.mjs`](web/server/assistant.mjs) is primarily a deterministic helper with a built-in page guide, navigation aliases, keyword-based intents, and authorized live SQL/analytics queries. It is not dependent on an external AI API for ordinary navigation/help or supported live-data questions.

It can explain pages, navigate, summarize selected-site metrics, list a small set of recent open alarms, show device/tracker status, and propose acknowledgment/resolution or enrollment-window actions. Mutating proposals return the existing API URL/body with a confirmation marker; [`building-assistant.tsx`](web/components/layout/building-assistant.tsx) asks for confirmation and executes the normal authenticated endpoint. Actual write rights are still enforced there.

Questions are trimmed to 500 characters. Chat messages live in component state; there is no conversation-history table, vector database, or retrieval index. If configured, `ASSISTANT_LLM_URL` enables an Ollama `/api/generate` fallback using `ASSISTANT_LLM_MODEL` (default `llama3.2`) and a 12-second timeout. The fallback receives the question and static guide context, not a general-purpose database/tool execution facility.

## 16. Firmware architecture

### 16.1 Targets

| Directory | Role and implementation |
| --- | --- |
| [`temp_humid_lorawan_device/`](firmware/temp_humid_lorawan_device/) | ESP32/LilyGO environmental node; probes supported I2C sensors and sends real Cayenne LPP temperature/humidity. OLED, Wi-Fi setup, nickname, OTAA overrides, Class A downlink observation, and FPort 42 interval changes. |
| [`temp_humid_ble_device/`](firmware/temp_humid_ble_device/) | ESP32 environmental sensor with signed B1 advertisements, bounded wake/command receive window, persisted counters/configuration, OLED/Wi-Fi setup, and deep sleep. It does not join TTS. |
| [`ble_gateway/`](firmware/ble_gateway/) | Always-powered ESP32/SX1276 scanner and LoRaWAN bridge; authenticated relay queue, signed command forwarding/fragments, ACK priority, OLED/setup, and bridge interval configuration. Current sketch filename is `ble_gateway.ino`. |
| [`xiao_nrf52840_tracker/`](firmware/xiao_nrf52840_tracker/) | Seeed XIAO nRF52840 localization-only B2 emitter using Bluefruit and nRFCrypto; stable factory identity, fixed transmit power, calibrated reference RSSI, and persistent counter reservations. |
| [`epaper_lorawan_device/`](firmware/epaper_lorawan_device/) | LilyGO LoRaWAN room/display node with selectable e-paper drivers, persisted text, refresh scheduling, Class A polling, and RTC-retained network/sleep state. |
| [`temp_humid_device/`](firmware/temp_humid_device/) | Additional display-oriented sensor sketch (`lilygo_sensor_display.ino`); inspect its target-specific source before deploying. |
| [`miscellaneous/`](firmware/miscellaneous/) | GPS, ultrasonic, solar, camera meter-reader, dummy Cayenne, and sensor-debug experiments. These are independent sketches with varying maturity. |

### 16.2 Radio and sensor execution

The main LilyGO LoRaWAN targets use MCCI LMIC for EU868/SX1276 OTAA. Common hardware uses radio pins NSS18, reset23, DIO26/33/32 and SPI SCK5/MISO19/MOSI27. The OLED and environmental I2C bus use SDA21/SCL22. Exact board/panel wiring remains target-specific.

Environmental targets support SHT2x/3x/4x, AHT10/20, and BME280 through their drivers. They do not assume that an I2C address alone proves a supported sensor; BMP280 is excluded from humidity operation. Missing/invalid sensors do not fabricate successful measurements. The LoRaWAN environmental payload uses temperature channel 1 and humidity channel 2, normally on FPort 1.

LoRaWAN boards use persistent settings through ESP32 Preferences/NVS and an initial Wi-Fi setup portal. Saved OTAA overrides take precedence over compiled defaults. Nicknames can be reported on FPort 10. A double-reset startup window reopens setup in supported targets. Most timing-critical radio callbacks defer display/flash work to normal loop execution.

The environmental LoRaWAN source includes a bench radio configuration discussed in its README; deployment radio/interval choices should be made from the actual sketch settings, not assumed from every target. The bridge enables ADR and retains LMIC duty-cycle scheduling.

### 16.3 Application ports

| FPort | Direction | Purpose |
| --- | --- | --- |
| 1 | Uplink, and general test downlinks | Environmental Cayenne payload or ordinary application bytes according to the target. |
| 10 | Uplink | Nickname announcement. |
| 20 | E-paper uplink | Display/poll status; not a message-specific applied ACK. |
| 20–23 | E-paper downlink | Display text; port selects color and normal/fast supported waveform. |
| 30 | Bridge uplink | 27-byte BLE telemetry/tracker relay. |
| 31 | Bridge uplink | Signed BLE child command ACK. |
| 32 | Bridge uplink | Bridge heartbeat (`B1` byte, Base64 `sQ==`). |
| 42 | Downlink to supported LoRaWAN targets | Six bytes: version `01`, command `01`, then uint32 big-endian interval seconds. |
| 43 | Downlink to BLE bridge | Signed child interval/message command. |

The bridge formatter and e-paper formatter have target-specific JavaScript source under their directories. Pulse decodes BLE relay and ACK raw bytes itself rather than treating them as ordinary Cayenne samples.

### 16.4 Sleep, persistence, and delivery guarantees

The ESP32 BLE sensor reserves sample-counter blocks of 256 values in NVS before use and skips unused values after reset. It normally measures, advertises/listens for about five seconds, then deep-sleeps. Commands update replay guard/configuration before taking visible action. The XIAO tracker reserves blocks of 4,096 in internal flash and emits a new authenticated sample each second, repeated in advertisements at roughly 100 ms intervals.

The bridge retains latest authenticated samples in 32 slots, forwards them round-robin with an age bound, and gives sensor ACKs priority. BLE scan/display work is coordinated around LoRaWAN TX/RX activity. It needs continuous power.

The e-paper target separates message parsing, layout, panel drivers, sleep/session state, and send-rate configuration into headers. It polls as Class A, limits refreshes to at least 180 seconds apart, and performs maintenance refreshes after a day. Text/configuration are persisted; valid RTC state can restore LoRaWAN sessions/counters on timer wake. Cold boot, firmware/identity changes, or invalid RTC state cause fresh join behavior. Its helper headers include handling for LMIC version differences.

A queued Class A downlink cannot wake a sleeping node; delivery waits for receive windows after an uplink. Generic send-rate UI reports queued state, not confirmed application. BLE's explicit child ACK is stronger than that generic queue state. Hardware RF behavior, display correctness, and current consumption require physical validation independently of host tests.

### 16.5 Credentials and builds

[`generate_lorawan_credentials.py`](tools/generate_lorawan_credentials.py) reads root configuration and writes gitignored `lorawan_credentials.private.h` plus wrapper headers into supported sketch directories. It preserves the existing shared AppKey unless explicitly asked to generate another. [`generate_ble_credentials.py`](tools/generate_ble_credentials.py) preserves an existing BLE key or creates one, then writes matching private headers for bridge, environmental BLE sensor, and XIAO tracker. These utilities need Python `python-dotenv`.

[`node_firmware.sh`](tools/node_firmware.sh) wraps Arduino CLI build, port listing, upload of a prebuilt image, and serial monitoring. Its LilyGO FQBN is `esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new`. It uses `SKETCH` to select a directory and `build/` for outputs, but its default and several README examples still use pre-reorganization paths; see the compatibility notes before relying on those commands.

Compiled firmware contains the building credentials and should be treated like the private headers. This report did not inspect or publish them.

## 17. Configuration, deployment, and operations

### 17.1 Configuration groups

The current server reads these principal variables; consult individual modules for less common settings.

| Group | Variables and meaning |
| --- | --- |
| Launch | `PORT`, `SBMS_HTTP_PORT`, `HOSTNAME`, `SBMS_ENV_FILE`; launcher `SBMS_RELOAD=1` selects development mode. |
| App/public URLs | `PULSE_URL` for browser/OAuth redirects; `TTS_URL` for server API calls; `TTS_PUBLIC_URL` for browser-facing TTS URLs, otherwise derived from `TTS_HOST`. |
| PostgreSQL | `PULSE_DATABASE_URL` overrides the whole connection string. Otherwise use local `ttn_lorawan`, user `ttn`, `TTS_POSTGRES_PASSWORD`, and `TTS_POSTGRES_PORT` (5432). |
| Session/OAuth | `PULSE_OAUTH_CLIENT_SECRET`, `COOKIE_SECURE`. |
| Webhooks | `PULSE_WEBHOOK_URL`, `PULSE_WEBHOOK_SECRET`. |
| Stack/bootstrap | `TTS_IMAGE`, `TTS_HOST`, TTS cookie/cluster/Console secrets, `TTS_BOOTSTRAP_EMAIL`, `TTS_BOOTSTRAP_PASSWORD`. |
| Compose | `COMPOSE_PROJECT_NAME`, `SBMS_BIND_ADDRESS`, service ports; stable project name retains named-volume identity. |
| OTAA identity | `DEVEUI_NAMESPACE`, `JOIN_EUI`, `LORAWAN_APP_KEY`, `LORAWAN_FREQUENCY_PLAN_ID`, `LORAWAN_VERSION`, `LORAWAN_PHY_VERSION`. |
| Enrollment (always enabled) | `AUTO_ENROLLMENT_WINDOW_SECONDS`, `AUTO_ENROLLMENT_MAX_PER_WINDOW`, `AUTO_ENROLLMENT_GATEWAY_IDS`, `AUTO_ENROLLMENT_JOIN_WAIT_SECONDS`. |
| Discovery/state | `MAX_UNPLACED_DISCOVERED_DEVICES`, `DEVICE_STALE_AFTER_SECONDS`, `DEVICE_OFFLINE_AFTER_SECONDS`, `PROFILE_FIELD_LEARNING_ENABLED`. |
| Gateway inbox | `TTN_GATEWAY_ATTEMPT_LOG_DIR`, `GATEWAY_APPROVAL_MAX_CANDIDATES`; stack-side `SBMS_GATEWAY_JOURNAL`. |
| BLE | `BLE_RELAY_KEY`, `BLE_TRACKER_WINDOW_SECONDS`, `BLE_TX_POWER_DBM`, `BLE_PATH_LOSS_N`. |
| Optional assistant | `ASSISTANT_LLM_URL`, `ASSISTANT_LLM_MODEL`. |

Legacy `DB_FILE`, `UPLOAD_DIR`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `TTN_BASE_URL`, `TTN_API_KEY`, `TTN_WEBHOOK_SECRET`, and `TTN_AUTO_SETUP_ENABLED` values appear in old files but do not configure the equivalent current PostgreSQL/OAuth/webhook paths. Do not use those names as substitutes for the current ones.

### 17.2 Default host-app topology

The root Compose file starts only `stack`, `postgres`, and `redis`. Pulse runs on the host using `windows/run.bat` or `linux/run.sh`.

| Service/path | Default published port/address |
| --- | --- |
| Pulse host process | HTTP 8000, subject to launch/environment overrides. |
| TTS HTTP API, Console, and OAuth | TCP 1885. |
| Semtech packet forwarder | UDP 1700. |
| LoRa Basics Station | TCP/WebSocket 1887. |
| PostgreSQL | Host loopback only, configurable port default 5432. |
| Redis | Compose network only; no root-file published port. |
| TTS webhook to host Pulse | Normally `http://host.docker.internal:8000`; stack has host-gateway mapping. |

The app reaches TTS at `http://localhost:1885` and PostgreSQL on the host's mapped port. TTS sends uplinks to the configured host-reachable Pulse address. Browser-facing OAuth URLs must match the registered callback and be reachable from the browser, not merely from a container.

For a new installation, `python tools/prepare_building.py` generates `.env` and `deploy/stack/ttn-lw-stack.yml`; `tools/setup.py` additionally starts the default Compose stack. **Preparation overwrites generated files and rotates secrets**, so it is a first-install/configuration operation, not an ordinary restart command. The setup script's final message overstates application startup: the current base Compose file still requires launching the host app separately.

The configuration generator uses Python's standard library, validates the host, creates Linux owner-only environment permissions, and writes secret-free TTS URL configuration. Some generated/sample credentials intentionally use simple fixed defaults; the file is not a production secret-management service.

### 17.3 Container-app topology

[`deploy/docker-compose.app.yml`](deploy/docker-compose.app.yml) adds the `sbms-app` container:

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.app.yml up -d --build
```

The overlay configures internal `TTS_URL=http://stack:1885`, a PostgreSQL URL using service `postgres`, a public TTS URL based on `TTS_HOST`, and `PULSE_WEBHOOK_URL=http://sbms-app:8000`. It mounts a shared named gateway journal read-only into Pulse and preserves historical application data/upload volumes. Current database/image storage is PostgreSQL even though those old application volumes remain.

The overlay changes Redis AOF fsync from the base file's `everysec` to `always`, reflecting its documented recovery setting. It specifies the named `tts-gateway-journal` volume at `/var/log/ttn` for the stack and the application, whereas host mode specifies the journal directory as a bind mount. Effective mount configuration should follow the selected deployment mode. This source review did not start services or inspect live container mounts.

### 17.4 Image and stack initialization

The root application Dockerfile uses dependency/build/runtime stages, runs `npm ci`, builds with webpack through the package script, copies `.next`, public assets and server SQL/JSON, installs production dependencies, and runs as the non-root `node` user. It exposes 8000 and has an HTTP health check. The alternate [`web/Dockerfile`](web/Dockerfile) uses `web/` as its context and defaults to 3000.

The TTS wrapper [`deploy/Dockerfile.stack`](deploy/Dockerfile.stack) adds bootstrap/journal scripts to the upstream image and runs as UID/GID 886. Initialization runs Identity Server migrations and creates the administrator, Console OAuth client, and Pulse OAuth client. Checkpoint files in the blob volume preserve created resources across restarts; existing accounts/client secrets are not automatically rewritten just because `.env` changes.

TTS uses local frequency-plan files, PostgreSQL for Identity Server data, Redis for operational state, and a persistent local blob volume. The generated configuration uses plain HTTP and unencrypted LAN gateway transports. Public TLS/proxy configuration is an additional deployment concern, not included as a complete service in the root Compose file.

### 17.5 Persistence and recovery

Persistent assets include the full PostgreSQL database (TTS plus Pulse), Redis data, TTS blob/bootstrap markers, root environment/configuration, gateway journal state, and deployed firmware settings/keys. Legacy filesystem uploads and SQLite snapshots matter during migration or recovery even though the new image API uses PostgreSQL.

Backups should preserve the matching configuration and database context; restoring a database without matching OAuth secrets, webhook key, namespace, and device credentials can break sign-in or hardware connectivity. Local `build/` backups are operational artifacts, not a substitute for a versioned recovery procedure.

[`tools/migrate_legacy_to_pulse.py`](tools/migrate_legacy_to_pulse.py) generates SQL from an offline SQLite snapshot. It opens the input read-only, checks SQLite integrity, uses deterministic UUID mapping, converts legacy rooms to zones, embeds pictures, transfers device/profile/history/alarm state, and archives original rows in `legacy_sbms.records`. It refuses ambiguous multiple-site collapse and a populated target device/history database. Generated SQL wraps import/count/history checks in a transaction and writes a JSON migration report. It does not automatically rewrite all TTS registries or make old local passwords into current TTS OAuth accounts.

## 18. Development and validation

### 18.1 Normal application commands

From `web/`, with TTS/PostgreSQL and current root configuration available:

```sh
npm ci
npm run dev
```

For production:

```sh
npm run build
npm start
```

Use the supplied custom server scripts: `npm run dev` is `node server.mjs --dev`, and `npm start` is `node server.mjs`. A plain framework launch does not install the custom health handler/background-runtime startup in the same way. The launchers build only when `.next/BUILD_ID` is absent, so existing production builds must be rebuilt after relevant source changes.

Configuration must use the current PostgreSQL/OAuth variables. Copying `web/.env.example` alone follows the older model and is insufficient. The application expects its working directory to contain `server/schema.sql` and `server/seeds.json`, which is why scripts run within `web/` and images use `/app` with the web tree copied there.

[`web/AGENTS.md`](web/AGENTS.md) instructs contributors to consult the installed Next.js guides before writing framework code, because this version may differ from familiar conventions. It also records Next-generated upgrade reminders. No framework changes were made for this report.

### 18.2 Test coverage and current status

| Command/source | What it covers | Status for this report |
| --- | --- | --- |
| `npm test` | Node `tests/*.test.mjs`: identity/CMAC, BLE authentication and controls, rule operators, API origin/auth failures, schema conventions, RSSI estimator, analytics helpers, assistant help/navigation, and route presence/removal. | **Executed: 39 passed, 0 failed.** |
| `npm run typecheck` | TypeScript frontend/route checks. | Available; not executed for this documentation-only change. |
| `npm run build` | Production Next webpack compilation. | Available; not executed for this documentation-only change. |
| `npm run test:integration` | Existing `tests/integration.mjs`. | Legacy SQLite/local-login/WebSocket harness; incompatible with current source as checked in. |
| `npm run test:browser` | Existing Playwright script and screenshots. | Legacy preview/login/WebSocket assumptions; requires updating for OAuth/SSE. |
| `firmware/tests/ble_tracker_protocol.cpp` | Actual relay queue behavior and tracker frame handling. | Present; not compiled/run for this report. |
| `firmware/tests/ble_control_protocol.cpp` | Actual command validation, queue, fragment assembly, acknowledgment/retry behavior. | Present; not compiled/run for this report. |

The passing default test suite does not require a running PostgreSQL/TTS deployment for these selected assertions. It therefore does not establish end-to-end registration, OAuth callback correctness, database transaction behavior under load, radio delivery, or physical firmware acceptance.

This report was produced by reading source/configuration and running the current default tests. No live services were started, no deployment was changed, no database was migrated, and no board was flashed.

## 19. Legacy material and confirmed discrepancies

These distinctions prevent an old guide from being mistaken for current behavior. They are observations about this checkout, not changes made as part of this documentation task.

| Material | Difference from current implementation |
| --- | --- |
| [`web/README.md`](web/README.md) | Describes SQLite, local password accounts, authenticated WebSockets, old migrations, and a default application container. Current code uses PostgreSQL, TTS OAuth, SSE, and host app plus base Compose infrastructure. |
| [`web/.env.example`](web/.env.example) | Primarily legacy `DB_FILE`, local-admin, API-key, and `TTN_*` setup. Prefer current root template and server readers. |
| [`deploy/README.md`](deploy/README.md) and parts of the setup guides | Mix older SQLite/app-container/API-key/webhook behavior with current deployment material. Base Compose no longer starts `sbms-app`. |
| [`web/preview.mjs`](web/preview.mjs) | Imports missing `server/preview.mjs` and configures the retired SQLite/local-login preview model. `npm run preview` is not a working isolated current-runtime preview in this source tree. |
| Integration/browser test scripts | Reference removed local auth routes, `/ws/alarms`, old DB helper exports, retired pages, and/or the missing preview module. They are not the current acceptance contract. |
| `tools/hardware_acceptance.py`, `register_ttn_devices.py`, `sync_ttn_credentials.py`, `preview_dashboard.py` | Import the old `app.*` Python package, absent from the active project root. They cannot be assumed runnable against current Pulse. |
| `tools/configure_local_ttn.py` | Writes old `TTN_BASE_URL`/API-key configuration, not the current `TTS_URL` and user OAuth model. |
| `tools/reconcile_legacy_database.py` | A SQLite reconciliation utility for legacy data, not the current PostgreSQL schema updater. |
| Dockerfiles and launchers | Still define `DB_FILE`/`UPLOAD_DIR` and mount historical app volumes. Current SQL/image handlers do not use those as live persistence settings. |
| `tools/setup.py` success text | Says SBMS and TTS are running after starting only the base Compose services; host Pulse still needs its launcher. |
| Older webhook examples | `/ttn-webhook` with `X-Webhook-Secret` is retired. Current route is `/api/v3/pulse/webhooks/uplink` with `X-Pulse-Webhook-Secret`. |
| [`next.config.mjs`](web/next.config.mjs) | Still lists `ws` as an external package despite no direct current `ws` dependency or WebSocket server. |
| Static PWA files | Manifest and service-worker source exist, but the reviewed App Router/layout/components do not register the service worker or link the manifest. If registered separately, the worker only caches explicit static assets and returns an offline page; it does not make telemetry management work offline. |
| `tools/node_firmware.sh` | Default `firmware/lilygo_cayenne_lpp_node` path predates the move to `firmware/miscellaneous/`; use a verified current directory through `SKETCH`. |
| BLE bridge README/downlink guide | Several commands still name `lilygo_ble_gateway.ino`; the current working-tree file is `firmware/ble_gateway/ble_gateway.ino`. |
| Firmware READMEs referencing Python `tests/test_epaper_*.py` | Those root test files are not present in this checkout; historical claims are not evidence they ran during this report. |
| Generated C++ module ZIP instructions | Refer to registry/build-config files expected in another firmware layout; the checked-in firmware mostly consists of standalone sketches. |

The source-of-truth order for future maintenance should be the current entry point and domain modules, schema and manifests, then deployment configuration, with older prose checked against those files.

## 20. Extension guide and architectural constraints

### 20.1 Where changes belong

| Change | Main locations and integration steps |
| --- | --- |
| New UI page | Add an App Router page with authentication, a feature client component, and a navigation entry if appropriate. Reuse `Workspace`/`SiteContext` and API helpers. |
| New Pulse API feature | Register handlers in a domain `*Routes(add)` function; include that registrar in `api.mjs`; validate identifiers/body/masks, require the relevant rights, and record meaningful audit events. |
| New persistent concept | Add schema and an explicit upgrade path for existing deployments, then parameterized SQL/domain helpers. Maintain application-managed relationships and deletion behavior. |
| New telemetry contract | Add/clone a profile, fields, formatter, rules, and sensor/module metadata; assign/reassign devices so stored version/checksum and TTS formatter agree. |
| New sensor hardware | Implement a real firmware driver and payload encoding, then the matching TTS decoder/profile. Catalog metadata or a generated template alone does not update hardware. |
| New live event | Publish a TTS-shaped event with application/device identifiers after successful persistence; consume with `usePulseEvents` and reload current data as needed. |
| New dashboard metric | Extend metric aliases/aggregation and computation in `dashboards.mjs`, then presentation/export and focused helper tests. |
| New BLE frame/command | Update server decoder/validator, both firmware protocol copies where applicable, HMAC/version handling, replay logic, and host regression tests together. |
| New deployment target | Reconcile public/internal URL roles, OAuth redirect registrations, webhook reachability, PostgreSQL, journal sharing, and effective Compose mounts. |

### 20.2 Constraints that affect design decisions

- **A long-lived single process is assumed.** Pulse events, enrollment windows, webhook-link markers, and runtime guards are process-local. Multiple replicas need coordinated jobs, a shared event transport, and an enrollment ownership strategy.
- **PostgreSQL is the durable application store.** There is no automatic SQLite fallback or in-place old Python migration runner.
- **TTS is on the authenticated request path.** Sign-in, token refresh, non-admin rights queries, registry reads, and radio administration depend on its availability.
- **Cross-service writes are not atomic.** TTS registration, Pulse records, optional mirrors, and email can succeed/fail independently. Existing status/error fields support review, but there is no general durable workflow/outbox engine.
- **Relationships are maintained in code.** Schema changes, direct SQL, deletion, and moving hierarchy members must preserve consistency explicitly.
- **Live streams are hints to refresh durable data.** They have no persisted replay and currently authorize at connection time.
- **History and analytics grow with usage.** Historical queries fetch raw rows for JavaScript aggregation; there is no retention/partitioning/pre-aggregation service in this source.
- **Shared libraries/settings have global scope.** Profile edits can affect devices across sites; analytics display thresholds and device alarm thresholds are separate settings.
- **Radio delivery is asynchronous.** Class A receive windows, duty cycle, sleeping BLE sensors, and bridge queues limit command/update latency.
- **Host tests and physical acceptance are different evidence.** Successful parsing or queue tests do not establish reception, calibrated localization accuracy, sensor wiring, display behavior, or power consumption.

Together, these choices make the project straightforward to deploy as a building-local service while keeping TTS responsible for LoRaWAN identity/network operation and Pulse responsible for premises, measurements, visualization, and operator workflows.
