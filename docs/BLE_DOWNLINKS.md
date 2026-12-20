# BLE sensor downlinks

The gateway already supported its own FPort42 forwarding interval. The original
BLE sensor only transmitted advertisements. Both firmware targets now support
authenticated commands through Pulse and sensor acknowledgments.

Open a BLE environmental device's **Downlinks** or **Configuration** tab:

- **Message — blink twice:** send 1–29 UTF-8 bytes. The sensor prints the complete
  message on Serial at 115200 baud and blinks its status LED twice.
- **Sampling interval:** choose 30–86400 seconds, stored across reset/reflashing.

The platform shows **Queued — waiting for sensor** until the sensor's signed
acknowledgment arrives. A confirmed LoRaWAN downlink confirms only the bridge's
reception. **Retry pending command** reuses the same sequence and payload. An
already applied message is acknowledged again without another blink. A new
command replaces the previous pending command for that device.

## Firmware

Reflash both `firmware/ble_gateway/lilygo_ble_gateway.ino` and
`firmware/temp_humid_ble_device/lilygo_environment_ble_node.ino`, using the existing
private headers and BLE building key. This does not add command reception to the
XIAO RSSI emitter. Existing B1/B2 telemetry remains compatible.

The sensor's status LED defaults to **GPIO25, active high**, for the LilyGO board.
Override `SBMS_STATUS_LED_PIN` for another board. A new message generates two
150 ms on / 150 ms off pulses. The command's replay guard and interval are saved
atomically before acting. Ordinary retries do not repeat the blink. Erasing or
restoring NVS removes replay protection and requires deliberate re-enrollment.
Wi-Fi setup and USB interval changes preserve the command counter.

The sensor now scans while advertising during a five-second wake window,
extending briefly for ACK transmission with an eight-second cap. This increases
awake energy use relative to the old three-second transmit-only window.
The gateway persists up to eight latest sensor commands, rotates advertisements
every 250 ms outside LoRaWAN TX/RX windows, and prioritizes ACKs on its next uplink.
Message fragments survive deep sleep in RTC memory; a cold boot discards partial
messages, which the gateway keeps retrying. Delivery depends on wake intervals,
duty cycle and BLE reception. If the queue was full or an ACK was lost, use Retry.
Physical reception and LED behavior require validation after flashing.

## Protocol

All commands, fragments and ACKs use the existing private prototype company ID
`FFFF` and the first eight bytes of HMAC-SHA256. Separate version tags prevent a
telemetry or ACK frame being used as a command. Identity and the independent,
monotonically increasing 48-bit command sequence are authenticated with the data.

| Direction | FPort | Body before eight-byte HMAC |
| --- | --- | --- |
| Platform → bridge, interval | 43 | `C1`, ID[6], sequence[6], interval[3] big endian |
| Platform → bridge, message | 43 | `D1`, ID[6], sequence[6], length[1], text[1..29] |
| Sensor → bridge → platform, interval ACK | 31 | `C2`, ID[6], sequence[6], interval[3] |
| Sensor → bridge → platform, message ACK | 31 | `D4`, ID[6], sequence[6], length[1], CRC16[2] |

Interval BLE advertisements contain the unchanged 24-byte C1 frame. Messages
use signed 24-byte D2 start frames (length and two reserved zero bytes) and D3
fragments (index and two data bytes, final zero padding). Each frame begins with
its version, ID and sequence. Every fragment is authenticated before reassembly.
The CRC is CCITT-FALSE (`123456789` → `29B1`); the HMAC authenticates the message
ACK, while the CRC identifies the complete requested text. Partial messages
never produce a blink or applied ACK.

GET/POST `/api/v3/pulse/applications/{application_id}/ble_sensors/{device_id}/downlinks`.
POST accepts `{ "kind": "message", "message": "Hello" }`,
`{ "kind": "interval", "interval_seconds": 300 }`, or `{ "retry": true }`.
Sending requires device-write and traffic-down-write rights and uses the caller's
TTS token. Disabled sensors, cross-application routes, missing bridges and RSSI
emitters are rejected. Only an ACK matching the requested value, sequence and
routed bridge can mark a command applied.

Validation: `npm test`, `npm run typecheck`, the actual protocol/fragment queue
host regression in `firmware/tests/ble_control_protocol.cpp`, firmware board
compilation, and an isolated PostgreSQL integration test with mocked radio calls.

Compiled private binaries for the existing LilyGO V2.1 board are in
`build/firmware/ble-control/gateway/` and `build/firmware/ble-control/sensor/`.
Each contains its application, bootloader, partitions and merged image. The
merged images are for flash offset 0 and include the existing building keys;
keep them private. No physical board was attached or flashed during this work.

Before deploying, the local database was backed up to
`build/before-ble-downlinks-20261215.pgdump`; the Pi backup is
`/home/lpwan/sbms-backups/before-ble-downlinks-20261215.pgdump`. Both deployments
retain their preceding app image as `sbms-before-ble-downlinks:20261215`.
