# Pulse sign-in on changing Pi networks

Open Pulse on the Pi's current private IPv4 address on port 8000. The browser
uses that same host on port 1885 for The Things Stack. Start a new sign-in
after switching networks. A local hostname also works on clients with mDNS.

The Pi uses the website image twice. The app runs on Docker's existing network.
The companion uses host networking to inspect eth0 and wlan0 every 15 seconds
and connects to PostgreSQL on loopback. It needs no Docker socket. It handles
RFC 1918 addresses and the exact PULSE_MDNS_NAME configured for this Pi.
Only enable this on trusted LANs. Browser requests cannot register addresses.

## Deployment

The Pi checkout has a host-specific deploy/pulse-web.yml with service sbms-app
and the existing root .env. Keep the same image tag for both services. From
the checkout root, after building the updated smart-building-sbms-app image,
use the following commands. Substitute the tag for future releases.

```sh
export PULSE_DEPLOY_TAG=5e5a012-lan-auth
dc() {
  docker compose --env-file .env -p smart-building \
    -f deploy/pulse-web.yml -f deploy/compose.oauth-lan.yml "$@"
}
dc up -d --no-deps --no-build pulse-oauth-lan
dc up -d --no-deps --no-build --wait sbms-app
dc logs --tail 10 pulse-oauth-lan
```

The deployed overlay is a copy of the repository's
`thethingsnetwork/compose.oauth-lan.yml`. Both containers restart automatically.
Use both Compose files for future website updates. Other containers in the
same project are intentionally outside this configuration.

## Registration and recovery

The updater targets the existing TTS PostgreSQL schema on this Pi, specifically
the active `pulse` row in `public.clients`. It tracks its own additions in
`pulse.oauth_lan` in the same transaction. Verify that schema when upgrading TTS.
Original entries remain registered. Dynamic hosts expire in the website after
one minute without a successful sync. The configured PULSE_URL and
TTS_PUBLIC_URL remain available. Preview mode always uses static URLs.

To revert, use the same shell function and tag, stop the updater, restore the
website with its original Compose file and remove only managed callbacks.

```sh
dc stop pulse-oauth-lan
PULSE_DEPLOY_TAG=5e5a012 docker compose --env-file .env -p smart-building \
  -f deploy/pulse-web.yml up -d --no-deps --no-build --wait sbms-app
dc run --rm --no-deps pulse-oauth-lan node server/sync-oauth-lan.mjs --clear
```
