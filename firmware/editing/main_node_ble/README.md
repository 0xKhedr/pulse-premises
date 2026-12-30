# Solar main node BLE bridge

This folder is a standalone Arduino sketch for the **LilyGO TTGO LoRa32-OLED
V2.1 / T3 V1.6.1, ESP32 + SX1276, EU868**. Copy the entire folder, retaining
the name `main_node_ble`, and open `main_node_ble.ino` in Arduino IDE.
No source files from the Pulse repository are required.

Connection: tilt sensor -> authenticated BLE broadcast -> this main node ->
LoRaWAN gateway -> The Things Stack -> Pulse Premises. The main node is a
LoRaWAN end device, not a packet-forwarder gateway, and needs continuous power.

## Libraries and build

Install the ESP32 board package and these Arduino libraries:

- NimBLE-Arduino **2.5.1** by h2zero.
- MCCI LoRaWAN LMIC library, configured for **EU868** and **SX1276** in its
  `project_config/lmic_project_config.h` (`CFG_eu868` and `CFG_sx1276_radio`).
- Adafruit SSD1306 and Adafruit GFX Library (including their dependencies).
- OneWire by Paul Stoffregen. This sketch now uses OneWire directly.

Wire, SPI, Preferences, Wi-Fi, WebServer and mbedTLS come with the ESP32 core.
Select the TTGO LoRa32 board's V2.1 revision. From the directory containing
this folder, a CLI build is:

```text
arduino-cli compile --fqbn esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new main_node_ble
```

Built with ESP32 core 3.3.11. Verify radio operation on the installed boards.

## Wiring

| Component | Pins |
| --- | --- |
| Ambient DS18B20 | Data GPIO4 |
| Panel DS18B20 | Data GPIO13 |
| Both probes | External 3.3V power, common ground, separate 4.7k data pull-ups |
| Onboard OLED | SDA21/SCL22, address 0x3C |
| Onboard SX1276 | SCK5/MISO19/MOSI27/NSS18/RST23/DIO26,33,32 |

Disconnected or invalid probes are omitted from telemetry. A missing OLED
does not prevent Serial/Wi-Fi setup or forwarding.

## Fixed OLED dashboard and troubleshooting

After startup the screen keeps the same layout. For example,

```text
Solar Roof
Wired           1/2
  Ambient      22.5 C
  Panel       Missing
BLE Scan  3   Q: 2
P:12.3 R:-4.5 deg
LoRa           JOINED
```

- Wired counts fresh, valid temperatures only. Use exactly one DS18B20 on
  each GPIO. The node converts them one at a time, first during the normal
  three-second startup window and then while the bridge is running. Each
  conversion gets at least 800 ms. The reader checks each probe's power mode
  and holds the data line high during conversion if it reports parasite power.
  Keep the documented external supply and pull-ups.
- Reading means the first sample is pending. Missing means no presence pulse.
  ROM CRC and Data CRC indicate failed address and temperature checksums.
  Wrong ID indicates a family other than 0x28. Bad data means an invalid
  configuration byte. Range means outside -55 to 125 C. Stale means more
  than 10 seconds since the last measurement on that channel. Failed reads
  are retried up to twice and invalid channels are excluded from uplinks.
- The sensor also returns exactly 85 C at power-on, even with a valid CRC.
  The display shows `85? Reset` and omits that value unless the same probe
  has a fresh, uninterrupted prior reading within 2 C of 85 C. This filter
  can also suppress a real 85 C reading at startup or after a fault.
- Serial prints a Before radios summary. If both readings are OK there and
  fail during live sampling, check the supply during radio activity. If both
  fail before radio startup, check the shared supply and ground first.
- BLE counts distinct remote sensors heard in the last five minutes. Q counts
  remote samples waiting to be sent. The line below shows the latest BLE sample.
  Hold means scanning is paused.
- At 115200 baud, check the DS18B20 logs for detection, first reading and read
  failures per GPIO. If missing, check power, common ground, and each pull-up
  to 3.3 V. GPIO13 doubles as SD chip select on this board. Leave SD unused.
- If wired temperatures appear locally, check Serial for the FPort 1 queue
  message and then verify receipt in TTN. Queueing alone does not confirm delivery.
  Wired channels belong to the main device. BLE children use FPort 30 and
  their own identities. Wired probes never appear in BLE discovery.

## Credentials and enrollment

Keep `ble_network_key.h`, `lorawan_credentials.h` and
`lorawan_credentials.private.h` in this folder. They contain the deployment's
private credentials and are included in the local handoff folder. They are
gitignored; a Git checkout alone does not include them. If missing, obtain
matching headers from the deployment administrator. The BLE key must match
the tilt node and the Pulse server's `BLE_RELAY_KEY`.

1. Flash the main node and open Serial at **115200 baud**. The DevEUI is
   printed on Serial and shown on the OLED.
2. Use the startup Wi-Fi portal to name the bridge and set its forwarding
   interval (default 60 seconds). The OLED displays the AP/password; browse
   to **192.168.4.1**. Double-reset within the three-second startup window to
   reopen setup. Optional OTAA overrides can be entered in the portal.
3. Enroll/accept its LoRaWAN join in Pulse with matching DevEUI, JoinEUI,
   AppKey and region. A working EU868 LoRaWAN gateway is required.
4. Enable the main node under **BLE bridges** in the intended Pulse
   application. Use the active **CAYENNE_LPP_V1** profile.
5. Install this folder's `ttn_uplink_formatter.js` as the main node's uplink
   formatter in The Things Stack. FPort 1 decodes local `temperature_1`
   (ambient) and `temperature_2` (panel); FPort 30 carries the authenticated
   raw child frame for Pulse to route to the tilt device.
6. Start the tilt node nearby. Register its printed BLE sensor ID on this
   bridge, or let the first forwarded reading discover it automatically.
   The child needs no TTN registration. Place it in the intended premises
   and verify its `pitch`, `roll`, `ble_rssi` and `bridge_device_id`.

## Reporting and configuration

Install the updated Pulse decoder before flashing. In the device's Configuration
tab, set the bridge interval (30–86,400 seconds). The main node reports its
saved interval on FPort 42 after boot and after a send-rate request. Configure
each child separately. FPort 43 sends commands and 31 returns signed ACKs.

Each fixed reporting deadline includes a 2.5-second listening grace period.
It does not accumulate each cycle. This helps with nearly aligned devices,
but does not synchronize independently started clocks. The bridge captures
both available probes and the newest pending reading per BLE identity (up to
32). Repeated advertisements coalesce. Samples expire after five minutes.

FPort 33 carries a byte 0xD0–0xD2 indicating zero to two local Cayenne
temperature records (4 bytes each), then one or more complete signed
27-byte relay records. Two probes, camera and tilt use 63 bytes. If the
current EU868 data rate limits capacity, extra packets follow as soon as
LMIC permits. Local-only and single-child packets retain FPorts 1 and 30.
Frames are unconfirmed. A radio transmission cannot guarantee reception.
