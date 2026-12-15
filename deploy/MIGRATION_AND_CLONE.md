# Existing Pi upgrade and local clone

The Pi checkout is `/home/lpwan/Desktop/pulse-premises`, tracking current `main`.
The old branch is retained as `backup/pre-upgrade-20261215` because upstream
history was rewritten. The deployed base revision is `4f3f774`, with the migration,
container deployment, health endpoint, and BLE tracker changes staged on top.

Run the container deployment from the checkout:

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.app.yml up -d --build --wait
```

The override keeps the original SQLite/uploads/journal volume names and the Pi's
Redis `appendfsync always` setting. Pulse now writes to the `pulse` PostgreSQL
schema alongside TTS. The original SQLite volume is retained as a legacy copy.
The new `pulse` webhook replaces the old `sbms` webhook and targets
`http://sbms-app:8000/api/v3/pulse/webhooks/uplink`.

## Backups and migration

Pre-upgrade backup on Pi:
`/home/lpwan/sbms-backups/before-upgrade-20261215-154814/`.
It includes the Git bundle, checkout/configuration, original container metadata,
all six mounted volumes, a SHA256 manifest, and the saved Compose diff.
The `cutover/` folder contains the final consistent SQLite snapshot, generated
import SQL, import log and verification report. A second copy of the original
backup is under `build/pi-backup-20261215/` in this workspace.

`tools/migrate_legacy_to_pulse.py` generates a single transactional PostgreSQL
import from an offline SQLite snapshot. It maps profiles, floor images,
buildings/floors/rooms (zones), devices, BLE routes/replay counters, gateways,
configuration history, readings, alarms, recipients, audit and enrollment state.
It also archives every original row under the private `legacy_sbms` schema.
Fields the current model does not expose, including legacy user hashes and old
session records, remain there. Sign-in now uses the existing TTS accounts.

```sh
python3 tools/migrate_legacy_to_pulse.py --source /backup/smarthome.db \
  --uploads /backup/uploads --application-id smart-building-lora-2 \
  --output /backup/migration.sql
docker exec -i smart-building-postgres-1 psql -U ttn -d ttn_lorawan \
  -v ON_ERROR_STOP=1 < /backup/migration.sql
```

The import refuses populated Pulse device/history tables and multiple legacy
sites without an explicit mapping. It verifies all table counts and compares
every historical payload, device ID and timestamp against the untouched archive
before committing. Treat generated SQL, dumps, archives and configuration as
private: they contain live credentials. Do not run a fresh migration over this
already migrated deployment.

## Local snapshot

The portable migrated snapshot is on the Pi at
`/home/lpwan/sbms-backups/migrated-clone-20261215/` and locally under
`build/pi-migrated-clone/`. PostgreSQL uses a logical dump so the ARM Pi database
can be restored on this x86 machine. Redis, blobs, uploads, legacy SQLite,
journal, `.env`, generated stack configuration and firmware keys accompany it.

Local startup:

```sh
docker compose --env-file .env --env-file .env.local \
  -f docker-compose.yml -f deploy/docker-compose.app.yml \
  -f build/local-clone.compose.yml up -d --build --wait
```

The local clone uses new volumes named `smart-building-pi-clone-20261215-*`.
Original local volumes are retained. Previous local configuration, credentials,
database, uploads and volume archives are in the directory recorded by
`build/local-backup-path.txt`.

The root `.env` and firmware credentials match the Pi; `.env.local`, browser URLs
in `web/.env.local` and local stack configuration adapt endpoints to localhost.
Use `http://localhost:8000` for Pulse and `http://localhost:1885/console` for TTS.
The Pi uses `http://192.168.8.8:8000`. Both copies share the same TTS accounts and
keys as of the snapshot. Subsequent changes and hardware traffic are independent.

For rollback, stop the new writers, preserve a new backup of any post-cutover
data, restore the original checkout/configuration and its corresponding offline
volumes/images together. Never restore a database volume while a writer is
running, and never run both the old SQLite app and new app against live hardware
during recovery.
