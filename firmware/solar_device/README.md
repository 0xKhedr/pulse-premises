# Solar BLE nodes

Path: **MPU6050 tilt node -> BLE advertisements -> main node -> LoRaWAN
gateway -> The Things Stack -> Pulse Premises**. The main node is a LoRaWAN
end device enabled as a BLE bridge in Pulse. It needs a working LoRaWAN
gateway and continuous power. BLE uses the same authenticated broadcast flow
as the existing environment sensors; there is no GATT pairing session.

## Firmware and wiring

The two sketch folders are standalone: either can be copied or sent without
the repository. Each contains its source, local helper headers, private
credential headers, and its own README with wiring, dependencies and build
instructions. Build each folder separately.

| Sketch folder | Hardware | Connections |
| --- | --- | --- |
| `main_node_ble` | LilyGO TTGO LoRa32 V2.1 ESP32/SX1276, EU868 | DS18B20 ambient GPIO4, panel GPIO13; external 3.3V power and separate 4.7k pull-ups. OLED SDA21/SCL22. Radio uses the existing bridge pin map. |
| `tilt_angle_ble` | ESP32 + MPU6050 at `0x68` | SDA21/SCL22, 3.3V and shared ground. |

Use **NimBLE-Arduino 2.5.1** for both. Each folder documents its complete
dependency list and setup: [main node](main_node_ble/README.md) and
[tilt node](tilt_angle_ble/README.md). Configure MCCI LMIC for EU868 and
SX1276 on the main node. No MPU6050 library is needed; the tilt sketch keeps
its existing I2C readout and pitch/roll calculation.

Generate private credentials from the deployment environment at the repo root:

```text
python tools/generate_ble_credentials.py
python tools/generate_lorawan_credentials.py
```

The generators write private headers directly into both standalone folders
(LoRaWAN credentials only in the main node). The server must have the same
`BLE_RELAY_KEY`; generating headers locally does not update a remote server.
The local folders already include copies of the existing deployment headers;
these remain gitignored and must be included when sending the folders.

Example builds from the repository root:

```text
arduino-cli compile --fqbn esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new firmware/solar_device/main_node_ble
arduino-cli compile --fqbn esp32:esp32:esp32 firmware/solar_device/tilt_angle_ble
```

Select the actual ESP32 board if the tilt hardware differs. Flash each image
to its own board. Serial output is 115200 baud.

## Connect to Pulse Premises

1. Start the main node. Use its existing double-reset Wi-Fi setup to set its
   name, credentials and forwarding interval (default 60 seconds). Its DevEUI
   is printed on Serial and shown on the OLED. Accept/enroll its LoRaWAN join
   in Pulse using the matching JoinEUI/AppKey and region.
2. In Pulse **BLE bridges**, enable that LoRaWAN device as a bridge in the
   intended application. Use the active `CAYENNE_LPP_V1` profile for the main
   node and the tilt child. Install [the included bridge uplink formatter](main_node_ble/ttn_uplink_formatter.js)
   on the main node in The Things Stack. It decodes its FPort 1 temperatures
   and leaves FPort 30 child frames for Pulse to authenticate and route.
3. Start the tilt board within BLE range. Serial prints `[BLE SENSOR ID]`.
   Register that identity on the main bridge ahead of time, or let the first
   forwarded sample discover `ble-<sensor-id>` automatically. Place the child
   device in the desired premises/asset. It needs no separate TTN registration.
4. Verify `pitch` and `roll` (degrees) on the child, along with `ble_rssi` and
   `bridge_device_id`. Main-node temperatures stay on the main device as
   `temperature_1` (ambient) and `temperature_2` (panel).

The main alternates local temperatures and child samples at its configured
uplink interval when both are available. The tilt samples once per second;
the bridge retains the latest sample per identity, rather than forwarding
every broadcast. LMIC enforces radio duty cycle. Invalid probes and failed MPU
reads produce no fabricated measurements. Pending BLE samples expire after
five minutes. Tilt counters reserve NVS blocks before use; after deliberately
erasing/restoring tilt NVS, remove/re-enroll that identity in Pulse.

The old raw-LoRa `MAIN,...`, `TILT:...`, and camera-meter receive/forwarding
format is replaced by the platform's LoRaWAN relay. RTC text timestamps are
replaced by platform receive timestamps. The tilt sketch sends telemetry only;
BLE interval/message downlinks are not implemented for it.

## Tilt frame

`B3` uses the existing 24-byte signed BLE frame and 27-byte FPort 30 relay.
Bytes 1..6 identify the sensor, 7..12 hold its 48-bit sample counter, and
13..15 pack signed 12-bit pitch then roll, each in tenths of a degree
(-1800..1800). Bytes 16..23 retain the existing 8-byte HMAC-SHA256 tag over
bytes 0..15. Relay bytes 24..26 retain RSSI and sample age. The OLED shows
tilt degrees instead of interpreting them as temperature/humidity.

Host checks cover the firmware frame/queue/OLED and the matching server
decoder. ESP32 compilation and physical BLE/LoRaWAN verification remain
required before deployment.
