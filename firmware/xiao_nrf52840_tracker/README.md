# XIAO nRF52840 RSSI tracker

This localization-only emitter works with the updated LilyGO BLE gateway and
Pulse's existing indoor tracker positioning. It broadcasts an authenticated
sample every second, repeated about every 100 ms, at a fixed 0 dBm transmit power.
It never connects over GATT and does not report temperature or humidity.

Use **Seeed nRF52 Boards 1.1.13**, board **Seeed XIAO nRF52840** (or Sense).
The mbed core is a different API. Bluefruit, TinyUSB, InternalFileSystem,
LittleFS and Adafruit nRFCrypto are included with the Seeed core.

Generate `ble_network_key.h` with `python tools/generate_ble_credentials.py`
using the deployment's existing `.env` (requires `python-dotenv`). This preserves
an existing `BLE_RELAY_KEY`; the tracker, gateways and server must share it.
The prepared firmware in this workspace already uses the Pi's existing key.
Do not commit private headers or compiled firmware containing the building key.

```sh
arduino-cli compile --fqbn Seeeduino:nrf52:xiaonRF52840 --output-dir build/xiao firmware/xiao_nrf52840_tracker
arduino-cli upload --fqbn Seeeduino:nrf52:xiaonRF52840 --port COM_PORT --input-dir build/xiao firmware/xiao_nrf52840_tracker
```

The Seeed core's compiler recipes can fail when the sketch path contains spaces.
Use an identical temporary copy in a path without spaces in that case.
Double-tap Reset to enter the bootloader if uploading needs recovery. This work
compiled successfully for the board; no physical board was attached or flashed.

The identity comes from the chip's factory DEVICEID and is printed on Serial
at 115200 baud. It remains stable across ordinary resets and flashing.
Internal flash atomically reserves 4096 counters before they are used. Resets
skip unused counters; flash writes occur roughly every 68 minutes. Storage or
signing failures stop advertising. Erasing/restoring internal flash resets the
counter: delete/re-register that identity in Pulse before using it again.

## Gateway and placement

Flash the updated `firmware/ble_gateway/lilygo_ble_gateway.ino` on each receiver.
Enable each joined LoRaWAN device as an intermediate BLE bridge, place the
bridges on the correct floor and map coordinates, and keep them in the same
application. A new B2 identity is automatically discovered as an indoor tracker.
If the identity was previously registered as a sensor, enable **Indoor tracker**.

One bridge gives proximity; two give weighted interpolation; three or more give
multilateration. RSSI is a noisy estimate affected by walls, orientation, people
and antenna placement. Calibrate `ReferenceRssi` using RSSI measured at one meter
(default -59 dBm), then recompile. It is a reference RSSI, not the radio TX power.

The LoRaWAN bridge still forwards **one device sample per global interval**
(default 60 seconds), shared across up to 32 devices. The one-second BLE broadcast
rate does not mean one-second location updates. Configure forwarding rate and
`BLE_TRACKER_WINDOW_SECONDS` for the number of tags, freshness needed, and legal
LoRaWAN airtime limits. Samples delayed beyond the positioning window are ignored.

## Wire format

Same 31-byte legacy BLE advertisement layout and test manufacturer ID `FFFF`
as existing B1 sensors. The authenticated frame is 24 bytes:

| Bytes | Meaning |
| --- | --- |
| 0 | `B2`, localization-only tracker |
| 1..6 | Stable tracker identity |
| 7..12 | Monotonic 48-bit counter, big-endian |
| 13 | Signed reference RSSI at one meter (-100..-20 dBm) |
| 14..15 | Reserved, must be zero |
| 16..23 | First 8 bytes of HMAC-SHA256 over bytes 0..15 |

Gateways verify the HMAC, retain the latest sample per identity, and append RSSI
and queue age on FPort30 exactly as for B1. The server verifies the signature,
scope, sample bounds, and increasing counter independently for each bridge.
Existing B1 environment sensors remain supported.

Host queue regression check:

```sh
g++ -std=c++11 firmware/tests/ble_tracker_protocol.cpp -o build/ble_tracker_protocol_test
./build/ble_tracker_protocol_test
cd web && npm test
```
