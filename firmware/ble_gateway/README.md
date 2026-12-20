# BLE to LoRaWAN intermediate gateway

Connection path: **BLE environment sensor -> LilyGO ESP32/SX1276 bridge ->
existing LoRaWAN gateway -> TTN -> SBMS**. The bridge is a LoRaWAN end device,
not a TTN packet-forwarder gateway. It stays awake to scan BLE and needs
continuous power. Its onboard OLED shows bridge status; Wi-Fi is enabled only
while commissioning or changing settings.

## Board, libraries and build

Use **TTGO LoRa32-OLED V2.1 / T3 V1.6.1, ESP32 + SX1276**. The radio stays on
SCK5/MISO19/MOSI27/NSS18/RST23/DIO26,33,32. Install **NimBLE-Arduino 2.5.1
by h2zero** and **MCCI LoRaWAN LMIC library by IBM, Matthijs Kooijman and Terry
Moore**, configured for **EU868/SX1276**. The ESP32 core supplies Preferences
and mbedTLS. Install **Adafruit SSD1306** and **Adafruit GFX Library** for the
onboard 128 x 64 OLED at I2C 0x3C (SDA21/SCL22). No sensor library is needed
on the bridge. A missing OLED does not prevent setup over Serial/Wi-Fi or forwarding.

From the repository root:

```text
python tools/generate_ble_credentials.py
python tools/generate_lorawan_credentials.py
```

The BLE tool adds a random `BLE_RELAY_KEY` to `web/.env.local` only if missing and writes
matching private `ble_network_key.h` headers to both BLE sketch folders. Existing
BLE and LoRaWAN keys are preserved. Private headers are excluded from Git and
Docker builds. Set **the same BLE_RELAY_KEY on the actual platform server**,
then restart/recreate SBMS. Generating it on Windows does not update the Pi.
Do not commit the key or paste it into a TTN formatter. All BLE boards in one
building share it; compromising one board exposes that building's BLE key.

Open `lilygo_ble_gateway.ino` in Arduino IDE and choose the existing LilyGO
revision. FQBN: `esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new`.
Keep the radio antenna attached. Alternatively, from Git Bash:

```bash
SKETCH=lilygo_ble_gateway ./tools/node_firmware.sh build
SKETCH=lilygo_ble_gateway ./tools/node_firmware.sh flash COM14
```

USB Serial at **115200** prints its DevEUI and default name `BLE Bridge XXXX`.
On first boot the bridge opens a password-protected **SBMS-GW-xxxxxx** Wi-Fi
network. Its SSID/password appear on the OLED and Serial. Connect from a phone
and open **192.168.4.1** to save the gateway name, forwarding interval
(30..86400 seconds), and optional LoRaWAN DevEUI, JoinEUI/AppEUI and AppKey.
Blank credential fields keep the installed values; saved keys are never
prefilled in the browser. Saving restarts the bridge, closes Wi-Fi and starts BLE/LoRaWAN.
The bridge waits in setup until the form is saved.

Reset twice within the three-second startup window to reopen setup later.
Existing names, intervals and credentials are retained and current name/interval
values are prefilled. `nick Office BLE bridge` also saves a name over Serial
during normal operation. Identity uses the existing
MAC/app-namespace derivation, retaining any `sbms/otaa_creds` overrides.
Approve its OTAA join in SBMS Devices, then select and enable it on the new
**Intermediate gateways** page. Only explicitly enabled bridges can forward data.

Disable Cayenne formatting for the bridge in TTN, or install
`ttn_uplink_formatter.js`. SBMS authenticates and decodes its raw FPort30
payload; it must not be treated as the bridge's own Cayenne telemetry.

## OLED screens

The status page shows the name, LoRaWAN state, whether BLE scanning is active,
recent sensor count, pending sample count, completed transmissions and next
forwarding countdown. The details page shows the bridge DevEUI, forwarding
interval and the latest recent sensor's ID, BLE RSSI, sample age and readings.
The pages alternate every five seconds and update at most once per second.
Sensors count as recent for five minutes; expired readings are not displayed.
Transmission counts include nickname/heartbeat uplinks and do not prove
delivery to SBMS.

OLED transfers run outside the scan/radio callbacks and outside the queue lock.
Updates pause during TX/RX and near scheduled LMIC jobs, so a busy radio can
leave the previous screen visible longer. Setup and hardware errors are also
shown on the OLED. The I2C wiring is independent of the LoRa radio's SPI pins.

## Sensors and platform behavior

Flash [the BLE environment sketch](../lilygo_environment_ble_node/README.md)
with the matching key. Its ID is the ESP32 factory MAC printed in USB Serial,
without colons. Authenticated sensors automatically appear unplaced after the
first forwarded sample, as `ble-<12 hex digits>`. You can also register their
IDs and names ahead of installation on **Intermediate gateways**.

Each sensor has independent readings, profile, floor position, last-seen state
and alarms. Place sensors and their bridge under the **same client** using Node
placement. They need no TTN registration or LoRaWAN credentials. Profile changes
for BLE sensors stay local. The page shows bridge assignments, reception state,
BLE RSSI and last sample; it allows reassignment and disabling reception.
A different bridge cannot silently claim a sensor. Cross-client forwarding is
rejected, including ownership derived from floors/rooms.

Deleting a BLE sensor makes no TTN call and blocks automatic rediscovery until
explicit re-registration. Reassign/remove children before deleting a bridge.
Bridge heartbeats do not refresh child readings or last-seen times.

## Capacity, timing and configuration

The bridge holds the latest reading from at most **32 sensors** in a fixed queue.
It forwards one sample per global interval, rotating among sensors. At the
default **60 seconds**, N active sensors get roughly one forwarded reading each
N minutes, plus radio scheduling delays. Values are refreshed by new BLE samples
while queued; samples older than **300 seconds** are discarded. Scanning pauses
through joins, queued transmissions and RX1/RX2 to protect LoRaWAN timing.

ADR and standard LMIC duty-cycle enforcement remain enabled. The one-minute
default is for the existing private/test network; choose the forwarding interval
to fit network airtime policy. Telemetry is unconfirmed; neither BLE advertising
nor uplink completion proves application delivery. Missed readings recover with
later samples. The bridge does not deep-sleep while scanning.

Use **Devices -> Configuration -> Queue send-rate change** for the bridge's
global interval: existing FPort42 six-byte protocol, 30..86400 seconds, saved
as `sbms/bridge_interval`. Individual environmental BLE sensors now accept
authenticated sampling-interval and message commands through their assigned
bridge. Use the child's Configuration or Downlinks tab; messages blink its LED
twice. See [BLE downlinks](../../deploy/BLE_DOWNLINKS.md) for both firmware updates,
acknowledgments, delivery timing and the protocol. The relay uses advertising,
without a GATT connection or separate LoRaWAN registration for the child.

## Packet specification

The 31-byte BLE advertisement contains a 3-byte flags AD, 2-byte manufacturer
AD header, 2-byte test company ID `FFFF`, and this **24-byte** sample:

| Bytes | Meaning |
| --- | --- |
| 0 | `B1`: SBMS environment protocol/version 1 |
| 1..6 | Sensor ID |
| 7..12 | Monotonic unsigned 48-bit sample counter, big-endian |
| 13..14 | Signed temperature in 0.1 C, big-endian |
| 15 | Humidity in 0.5 %RH |
| 16..23 | First 8 bytes of HMAC-SHA256 over bytes 0..15 |

`FFFF` is for this private prototype; use the appropriate assigned manufacturer
identifier when distributing commercial hardware.

**FPort30** carries the unchanged sample plus signed RSSI at byte24 and unsigned
big-endian queue age in seconds at bytes25..26: **27 bytes total**. SBMS validates
HMAC, identity, bounds, age, assigned bridge, scope and increasing counter, then
produces `temperature_1` and `relative_humidity_2` fields. LoRaWAN RSSI describes
the bridge link; `ble_rssi` describes sensor reception. **FPort32**, one byte `B1`,
is an idle heartbeat. FPort10 carries the bridge nickname.

The sensor reserves counters in NVS before use and retains its current block
in RTC across sleep. Power loss skips unused counters, preventing rollback.
After deliberately erasing/restoring sensor NVS, explicitly delete/re-register
its identity in SBMS. Do not restore an old NVS image onto an active sensor.

## Validation

Run `pytest -q tests/test_ble_relay.py tests/test_ble_firmware.py tests/test_ble_screens.py tests/test_ble_setup.py`. Host tests cover
authentication, actual protocol/queue code, rollover, independent telemetry,
replay/stale rejection, routes, tenant scope, profile changes and deletion.
Additional checks exercise the actual OLED pages, stale sample suppression,
radio-safe refresh scheduling, both HTTP setup forms, NVS persistence,
credential parsing, storage failures and the double-reset setup window.
Physical BLE range, coexistence, wiring and battery life require hardware checks.
ESP32 compilation was attempted but blocked by sandbox access to the installed
Arduino packages; toolchain permission was declined. These sketches have not
yet been compiled for the boards or flashed. Host simulations do not replace
that board build and radio/sensor verification.

References: [NimBLE scan API](https://h2zero.github.io/NimBLE-Arduino/class_nim_b_l_e_scan.html),
[EU868 payload limits](https://www.thethingsnetwork.org/docs/lorawan/regional-parameters/eu868/).
