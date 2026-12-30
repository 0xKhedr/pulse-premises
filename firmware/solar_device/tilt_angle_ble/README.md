# Tilt angle BLE sensor

This folder is a standalone Arduino sketch for an **ESP32 + MPU6050**.
Copy the entire folder, retaining the name `tilt_angle_ble`, and open
`tilt_angle_ble.ino` in Arduino IDE. No source files from the Pulse repository
or the main-node folder are required.

## Libraries and build

Install the ESP32 board package and **NimBLE-Arduino 2.5.1** by h2zero.
Wire, Preferences and mbedTLS come with the ESP32 core. The sketch reads the
MPU6050 directly over I2C; no additional MPU6050 library is needed.

Select the actual ESP32 board. For an ESP32 Dev Module, run this from the
directory containing the sketch folder:

```text
arduino-cli compile --fqbn esp32:esp32:esp32 tilt_angle_ble
```

Built for ESP32 Dev Module. Verify operation on the installed board.

## Wiring

| MPU6050 | ESP32 |
| --- | --- |
| SDA | GPIO21 |
| SCL | GPIO22 |
| Power | 3.3V |
| Ground | GND |
| I2C address | 0x68 (AD0 low) |

Pitch/roll estimates use gravity and assume the sensor is stationary.
Failed reads do not broadcast fabricated measurements.

## Credentials and connection

Keep `ble_network_key.h` alongside the sketch. It contains the deployment's
private BLE key and is included in the local handoff folder. It is gitignored;
a Git checkout alone does not include it. If missing, obtain the matching
header from the deployment administrator. Its key must match the main node
and the Pulse server's `BLE_RELAY_KEY`.

1. Flash the board and open Serial at **115200 baud**. Record the printed
   `[BLE SENSOR ID]`.
2. Keep the tilt node within BLE range of the main node. It sends
   authenticated `B3` advertisements once per second. No GATT pairing,
   Wi-Fi setup or separate TTN registration is required.
3. Enroll the main node as a LoRaWAN device and enable it as a **BLE bridge**
   in Pulse Premises. The main node needs a working LoRaWAN gateway.
4. Register the tilt sensor ID on that bridge, or let Pulse discover
   `ble-<sensor-id>` from the first forwarded sample. Use the active
   **CAYENNE_LPP_V1** profile and place the child in the intended premises.
5. Verify `pitch` and `roll` in degrees on the child device, together with
   `ble_rssi` and `bridge_device_id`. The main forwards the latest sample
   at its own uplink interval, rather than forwarding every broadcast.

Pulse must include support for `B3` tilt frames. Sample counters persist in
reserved NVS blocks; after deliberately erasing/restoring NVS, remove and
re-enroll this BLE identity in Pulse. In Configuration, set the sampling
interval to 30–86,400 seconds. Until configured, it samples once a second.
Settings survive reboot. Pulse shows confirmation after the bridge relays
the signed acknowledgment. Messages print on Serial at 115200 baud.
