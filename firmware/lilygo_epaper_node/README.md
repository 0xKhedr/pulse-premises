# LilyGO 4.2-inch e-paper node

Standalone Arduino firmware for the existing **TTGO LoRa32-OLED V2.1 / T3
V1.6.1 (ESP32 + SX1276)** and a **Waveshare 4.2-inch, 400 x 300,
black/white or black/white/red (B)** SPI module, including Rev 2.2 adapters.
No sensor is needed. Other LilyGO boards need
their own verified pin mapping and potentially another radio driver.

The node sends an unconfirmed LoRaWAN uplink about every **60 seconds**.
This opens Class A RX1/RX2 windows for updates queued on the network server;
the gateway relays the traffic. There is no HTTP request, direct gateway API,
or continuous receive mode. Duty-cycle scheduling and reception failures can
extend delivery time. Wi-Fi is enabled only for initial naming/credentials.
After each completed uplink/receive transaction, the ESP32 and SX1276 sleep
until the next poll or a pending e-paper refresh. **The onboard LilyGO OLED
is always off**, including during setup and startup.

## Wiring

Disconnect power before wiring. Use the GPIO numbers printed on the LilyGO.
Power the module from **3.3 V**, so its supply and signal levels match the
ESP32. Keep the LoRa antenna connected when the board transmits.

| Waveshare module pin | LilyGO connection |
| --- | --- |
| VCC | 3V3 |
| GND | GND |
| DIN | GPIO13 |
| CLK | GPIO14 |
| CS | GPIO15 |
| DC | GPIO25 |
| RST | GPIO4 |
| BUSY | GPIO34 |

The e-paper has its own **HSPI** controller. The SX1276 stays on its existing
SPI bus (SCK 5, MISO 19, MOSI 27, CS 18; reset 23; DIO 26/33/32). The onboard
OLED is sent a display-off command on SDA 21 / SCL 22; it is never used for
rendering. Do not attach another sensor to GPIO13, and
remove an SD card if fitted: this wiring uses pins normally used by SD.
GPIO34 is input-only, which is suitable for BUSY. GPIO15 is a boot strap pin;
the display's CS input must not be externally forced low during reset.

## Select the panel

**Rev 2.1 or Rev 2.2 on the adapter PCB does not identify the panel/controller
or whether the screen supports red.** The same wiring and short 2 ms reset
pulse are used for both adapter revisions.
Check the panel model on the ribbon/back label and choose it in the
**E-paper panel** selector on the device's Wi-Fi setup page at **192.168.4.1**:

| Setting | Setup label | Panel | GxEPD2 driver |
| --- | --- | --- | --- |
| `1` (default) | Rev 2.1 color | GDEW042Z15 / IL0398 | `GxEPD2_420c` |
| `3` | Rev 2.2 color | GDEY042Z98 / SSD1683 | `GxEPD2_420c_GDEY042Z98` |
| `5` | Rev 2.2 black and white (GDEY042T81) | GDEY042T81 / SSD1683 | `GxEPD2_420_GDEY042T81` |

There are three remaining options: **new 1 = old 1 (color)**,
**new 2 = old 3 (color)**, and **new 3 = old 4 (black and white)**.
Their stored IDs remain 1, 3, and 5 respectively. The third option, stored ID
5, now uses the former old-4 GDEY042T81 driver instead of GYE042A87.
Profiles 1 and 3 use the three-color wrapper; profile 5 uses the monochrome
wrapper. Old IDs 2 and 4 remain removed as selectable IDs. A saved selection of
2 or 4 falls back to the configured factory default until a supported profile
is saved in setup. One firmware includes all three drivers and
allocates a framebuffer only for the selected panel. Confirming setup saves
the choice in `sbms/epaper_panel` NVS, so it survives resets and power loss.
The saved option is preselected whenever setup is reopened. A changed panel
restarts the device after the confirmation page is sent; the new driver is
loaded on the next boot. Changing panels does not require reflashing.

The factory default remains 1 for existing installations. `SBMS_EPAPER_PANEL`
in `EpaperConfig.h` changes the default only when no valid saved option exists.
For example, to ship devices with a Rev 2.2 black and white default:

```cpp
#define SBMS_EPAPER_PANEL 5
```

Startup Serial output reports the selected setting and color capability.
On a black/white panel, red text (FPorts 21 and 23) and the red logo layer
are rendered in black. The payload is the same plain ASCII text on all four
ports; the poll status bytes keep their existing meaning.
Full refresh, hibernation, and sleep/wake scheduling apply to both panel types.

There is no reliable automatic panel detection over this module's SPI
interface. BUSY does not identify the controller, so a successful BUSY wait
is insufficient to select a driver automatically. A blank display or
BUSY timeout can mean the selected controller is wrong. If the model is
unreadable, identify it from the module's exact product/version or run the
matching Waveshare example before assuming the default is compatible.

## Build and commission

In Arduino Library Manager install **GxEPD2** (installed version: 1.6.9),
**MCCI LoRaWAN LMIC library**, **Adafruit GFX Library**, and the
**Adafruit BusIO** dependency. Adafruit SSD1306 is no longer required.
No CayenneLPP or sensor libraries are
needed. Keep the project's LMIC **EU868 / SX1276** configuration; the firmware
checks that configuration at compile time. ADR is enabled. Use the frequency
plan already configured for your gateway and hardware.

1. Generate this folder's gitignored credential header from the existing
   project configuration: `python tools/generate_lorawan_credentials.py`.
   This uses the existing key; do not use `--generate-app-key` for this step.
2. Open `lilygo_epaper_node.ino` in Arduino IDE. Select the existing LilyGO
   board/revision and USB port. CLI FQBN:
   `esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new`.
3. Upload and open Serial Monitor at **115200**. An unnamed board starts the
   existing setup AP, with its SSID/password on the e-paper and Serial. Open
   **192.168.4.1**, select the panel model, set a nickname, and optionally enter OTAA credentials.
   Blank credential fields retain their current values. Naming and credentials
   use the existing `sbms` NVS keys. Reusing a board retains its identity/name;
   it does not create a second device automatically.
4. In the SBMS portal open discovery, then accept the new join candidate.
   The node keeps retrying OTAA while it waits. The nickname uses FPort 10.
5. If a Cayenne LPP formatter was assigned to this device, replace it with
   `ttn_uplink_formatter.js` in TTN (JavaScript uplink formatter), or disable
   its uplink formatter. Display polls are not Cayenne LPP sensor packets.
   Do not assign this device a sensor profile that reinstalls that formatter.

For CLI builds using the existing helper, run from Git Bash:

```bash
SKETCH=lilygo_epaper_node ./tools/node_firmware.sh build
SKETCH=lilygo_epaper_node ./tools/node_firmware.sh flash COM14
```

On a named board, reset once, then press RST again within the three-second
startup window to reopen setup and change the panel, nickname, or credentials.
The existing nickname and panel selection are prefilled. A power interruption
in that window has the same effect. Saved OTAA credentials remain. If the
wrong panel driver leaves the display blank, read the setup AP credentials
from Serial at 115200 and select the correct panel on the setup page. The Serial
command `nick <name>` also changes the nickname while the board is awake.
Normal timer wakes skip the reset/rename window, avoiding repeated startup
delays and flash writes. An unnamed board stays awake in the setup portal.

## Send a display update

Use **Device Management → Send downlink** for the joined device:

| Downlink FPort | Body text | Full-refresh waveform |
| --- | --- | --- |
| **20** | Black | Normal |
| **21** | Red (black on B&W) | Normal |
| **22** | Black | Fast where supported |
| **23** | Red (black on B&W) | Fast where supported |

Each packet replaces the whole message body. **New 2 (old 3, Rev 2.2 color)**
and **new 3 (old 4, Rev 2.2 B&W)** support fast full refresh. **New 1
(old 1, Rev 2.1 color)** has no selectable fast full waveform and uses normal
refresh on all four ports. Startup/setup and an unchanged screen's daily
maintenance always use normal full refresh. The port and text are saved
together, so the selected mode survives sleep and restart. Changing only
the port also requests an update, even when the text is identical.

- Format: **UTF-8 text**, using **ASCII characters** only; at most **51 bytes**.
- Example: `Room 308` followed by a newline and `Meeting at 14:00`.
- Leave **confirmed** off, then queue the message and wait for an uplink.

The screen follows the supplied office sign: a large black `Rm: C4.313`
heading, `Prof. Tallal Elshabrawy`, `IET Faculty Dean`, and the 80 x 80 GUC
logo at the top right (including the reference's gray dithering). Edit the
three heading strings in `EpaperConfig.h` for another office. The downlink
body replaces the office availability message and uses the selected color
on white. There are no T/R/B counters or battery readings on the e-paper.

Body text normally uses the reference's FreeMonoBold12pt font, wrapping at
28 characters with up to five lines below the heading. Messages requiring
more lines use FreeMonoBold9pt, wrapping at 30 characters with up to eight
lines. Explicit newlines are supported. CRLF is normalized. Oversize text,
too many lines, non-ASCII glyphs (including Arabic/accented text), and other
control bytes are rejected without replacing the last valid message. Other
ports do not change the body. Hex/Base64 input must decode to the same text
bytes. This version sends text, not arbitrary images or mixed-color markup.

A ruled footer shows, for example,
`LoRaWAN JOINED | EU868 SF7 | Text:21 | Poll:60s`.
`Text` identifies the displayed body's FPort; `JOINED` means the node has
a LoRaWAN session, retained during sleep. It does not guarantee current
gateway reachability.
The footer is a snapshot at the last full refresh. Status changes follow
the same 180-second minimum refresh interval as message changes, including
fast-mode messages. Fast selects the display waveform; it does not shorten
the LoRaWAN polling interval or bypass refresh timing limits. Transient
join/TX/RX events remain available on USB Serial while awake. The e-paper still
waits until joined and outside pending radio operations before refreshing.

The same operation is available through the existing administrator API:

```http
POST /devices/{device_id}/downlinks
Content-Type: application/json

{"f_port":20,"encoding":"text","payload":"Room 308\nMeeting at 14:00","confirmed":false}
```

Queue success does not prove receipt or display completion. Serial prints
`[EPAPER] New text saved; refresh pending.` and then refresh start/completion
messages. The three-byte FPort 20 uplink is `[1, has_rendered, body_port]`;
it is status only, not a message-specific acknowledgement. The nickname
announcement replaces a poll periodically but opens the same receive windows.

## Polling, refresh, and persistence

Polling defaults to 60 seconds after each completed uplink/RX transaction.
Use the existing **Devices → Configuration → Queue send-rate change** to
change it (FPort 42, existing six-byte protocol, 30–86,400 seconds). The setting
uses `sbms/epaper_interval`, separate from a sensor sketch's send interval.

A red-panel full refresh takes many seconds. The code starts it only after
joining, outside pending transmit/receive operations, and services the LMIC
run loop while the display is busy on its separate SPI bus. It hibernates the
panel after a full refresh. Once all radio work and downlink processing are
complete, it shuts down LMIC/the SX1276 and puts the ESP32 into **deep sleep**.
The image stays visible without redrawing it on every wake.

An RTC timer wakes the node for its next poll. It stays awake through TX and
RX1/RX2, then processes a received text or configuration downlink before
sleeping again. **A queued downlink cannot wake a sleeping Class A node**;
it is delivered in a receive window opened by an uplink. OTAA joining,
join retries, duty-delayed transmissions, and active MAC poll/ACK transmissions remain
awake until LMIC has completed that work. Refresh and startup time can extend
the interval between actual transmissions.

The RTC snapshot retains the session, both frame counters, negotiated EU868
channels/RX settings/ADR, pending MAC responses, desired and displayed text,
nickname announcement cadence, and the next poll time. On timer wake the
firmware initializes the radio, restores the session, and resumes the schedule.
LMIC scheduler pointers are discarded. Duty-cycle deadlines are rebased using
measured RTC elapsed time, preserving any remaining restriction. The display's
180-second/24-hour timers also include sleep time. No flash session write or
OTAA rejoin is needed for each normal timer wake.

LMIC 4.1.1 stores session keys in its MAC state. The installed LMIC 6.0.1 uses
the **default software secure element** and lacks implemented session-key
setters. For that version the firmware retains the authenticated JoinAccept
context and locally invokes LMIC's decoder to regenerate the same private
keys, checking them against the saved session. This sends no join request and
does not reset counters. It uses the ESP32's bundled mbedTLS AES implementation.
If join context cannot be retained, the node stays awake for that session.
Custom hardware secure elements are outside this sketch's supported setup.

A checksum, firmware build tag, wake-cause check, and saved identity check
guard the RTC snapshot. A cold boot, manual reset, changed firmware/credentials,
or invalid snapshot performs a fresh OTAA join instead of reusing old frame
counters. RTC state does not survive loss of power; text and configuration
still use their existing flash storage. Actual sleep current depends on the
board regulator, LEDs, USB hardware, and display adapter; measure it on the
assembled device.

There is at least **180 seconds between refreshes**, independently of polls.
Identical text/color does not trigger another flash write or message refresh;
a changed footer can trigger a refresh after the same minimum interval. Updates
received during that interval replace the pending message; the latest one is
displayed when eligible. An unchanged screen gets a maintenance refresh after
24 hours including sleep. A cold restart redraws the saved message after
joining; normal timer wakes retain the shown image and its refresh deadline.
Pending text can wake the node for a display-only refresh before a long poll
interval expires. New messages are stored in `sbms_epaper/message`; if a flash save
fails they still work in RAM and Serial reports the persistence failure.
The initial waiting screen does not overwrite the panel before joining;
an unnamed board instead shows its setup credentials on the e-paper. Its
setup refresh also observes the 180-second minimum before the office screen.

TTN's public Sandbox allows **30 seconds uplink airtime and 10 downlinks per
day per node**. One-minute polling is intended for the existing private/test
network; select a longer interval for public TTN. Even on a private network,
radio/gateway duty-cycle limits can delay transmissions. No duty-cycle
enforcement is disabled by this sketch.

## Validation status

Host tests exercise the actual payload parser, message/font selection,
refresh timing, poll bytes, transmit retries, sleep/wake scheduling, RTC
integrity, and retained LoRaWAN session state. Rendering checks cover both
text ports and both logo layers on monochrome and three-color panels. The
actual setup page/save handlers run with simulated NVS to check all three
selections, reboot persistence, preselection, invalid input, duplicate saves,
and storage failures. Run them with:

```bash
python -m pytest tests/test_epaper_firmware.py tests/test_epaper_sleep.py tests/test_epaper_setup.py -q
```

The runtime driver factory passes a host syntax check against the installed
GxEPD2 1.6.9 and Adafruit GFX headers, with hardware primitives stubbed. A full
ESP32 build is blocked by sandbox access to the installed Arduino packages;
the elevated access request was declined. The sketch still needs a board
build and physical display testing. Run the build above before flashing.

On hardware, verify the selected panel survives power cycling, double-reset
reopens setup with the existing nickname/selection, and a panel change restarts
with the correct driver. Also verify that the OLED stays dark, a cold boot joins once, repeated
`[SLEEP] Session restored` cycles increase FCntUp, a queued FPort 20/21/22/23 update
appears after an uplink, and FPort 42 changes the subsequent wake interval.

## References

- [Waveshare 4.2-inch (B) manual and refresh guidance](https://www.waveshare.com/wiki/4.2inch_e-Paper_Module_%28B%29_Manual)
- [GxEPD2 panel drivers and API](https://github.com/ZinggJM/GxEPD2)
- [LilyGO LoRa32 documentation](https://wiki.lilygo.cc/products/t3-series/t3-lora32/)
- [TTN duty cycle and Sandbox fair use](https://www.thethingsnetwork.org/docs/lorawan/duty-cycle/)
- [Espressif deep sleep and RTC timer wake](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/system/sleep_modes.html)
