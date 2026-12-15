# Environment LPP: BLE version

Platform downlinks are now supported through the updated BLE gateway: change
the sampling interval, or send a text message that prints on Serial and blinks
GPIO25 twice. Both boards must be reflashed. Signed sensor acknowledgments show
when the command is applied; retries do not repeat the blink. See
[BLE downlink setup and protocol](../../deploy/BLE_DOWNLINKS.md).

This ESP32 sketch measures real temperature/humidity with the same validated
sensor families as `lilygo_environment_lpp_node`: **SHT2x/3x/4x, AHT10/20, BME280**.
Connect SDA to **GPIO21**, SCL to **GPIO22**, GND to GND, and supply the module
appropriately for its 3.3 V logic interface. BMP280 lacks humidity and is not
accepted as BME280. Missing/failing sensors send no fabricated readings.

It advertises to the [LilyGO BLE bridge](../ble_gateway/README.md), which
forwards to the existing LoRaWAN gateway. This sensor has no LoRaWAN credentials,
TTN registration or GATT connection. It has an OLED status screen and a Wi-Fi
setup page. The stable
sensor ID is its factory ESP32 MAC, printed in USB Serial at **115200**.

Install **NimBLE-Arduino 2.5.1 by h2zero**, **arduino-sht by Sensirion**,
**Adafruit AHTX0**, **Adafruit BME280 Library**, **Adafruit Unified Sensor** and
**Adafruit BusIO**, **Adafruit SSD1306** and **Adafruit GFX Library**. The
onboard SSD1306 OLED is 128 x 64 at I2C 0x3C on the same SDA21/SCL22 bus as
the sensor. The ESP32 core supplies Preferences, deep sleep and mbedTLS.

Run `python tools/generate_ble_credentials.py` from the repository root. Use the
matching generated key on sensor/bridge and the same `BLE_RELAY_KEY` on the actual
platform server. Open `lilygo_environment_ble_node.ino`, select your ESP32 board
(the existing LilyGO revision also works), and upload. SX1276 is not used.

## Wi-Fi setup

On first boot, connect to the password-protected **SBMS-BLE-xxxxxx** Wi-Fi
network shown on the OLED or USB Serial. Open **192.168.4.1** to view the stable
sensor ID and save the sampling interval (30..86400 seconds). Saving restarts
the sensor and switches Wi-Fi off before BLE advertising starts. Settings
survive power loss and ordinary reflashing. The device waits in setup until
the form is saved.

Reset twice within the three-second startup window to reopen setup and change
the interval. Its current value is prefilled. The BLE ID and counter reservation
are preserved; these settings do not require TTN credentials. A board without
an OLED can still be configured using the AP credentials printed in Serial.

## OLED and sampling

Default behavior: measure, advertise and listen for commands for **5 seconds**, then
deep-sleep until approximately **30 seconds** from startup. On a cold boot/reset
a three-second startup/USB window accepts `interval 300` to set the sample interval
(30..86400 seconds). Timer wakes skip this window. Platform commands persist the
interval and replay counter together in `sbms_ble/control`. The bridge's own
send-rate setting remains separate from a child's sampling interval.

The authenticated packet preserves Cayenne LPP's temperature 0.1 C and humidity
0.5 %RH resolution. SBMS displays independent LPP-style readings for the sensor;
see the bridge README for enrollment, routing and the full wire specification.
Place sensor and bridge under the same client; existing floor views and profile
alarms apply after normal commissioning.

The monotonic 48-bit sample counter survives sleep, reset and ordinary reflashing.
NVS reserves **256 values** before use, amortizing flash writes; a power loss
skips unused values. Reservation failure prevents advertising. Erasing/restoring
NVS resets that protection: explicitly delete/re-register the sensor in SBMS
when deliberately resetting it. BLE advertisements have no delivery acknowledgment.

The OLED shows the sensor ID, detected sensor family, measured temperature and
humidity, advertising status and sample interval during each wake period.
Measurement, counter storage, signing, advertising and wake-timer failures have
explicit status messages. Invalid measurements are shown as unavailable.
An error stays visible for three seconds; a successful sample is shown during
the five-second advertising/listening window. The OLED switches off before
deep sleep. Normal timer wakes skip Wi-Fi setup and its reset window.

USB Serial also reports sensor detection, measured values, advertising and sleep.
Verify physical reception, bridge TX/RX scanning gaps, sensor accuracy, wiring,
OLED operation and current draw on the assembled hardware. ESP32 board compilation
and physical validation are still required; host checks are described in the
bridge README.
