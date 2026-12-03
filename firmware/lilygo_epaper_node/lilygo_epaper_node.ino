/*
 * SBMS e-paper text node: TTGO LoRa32 V2.1 / T3 V1.6.1 (ESP32 + SX1276).
 * Waveshare 4.2-inch, 400x300 black/white or black/white/red. See README.md for wiring,
 * panel selection, libraries, commissioning, and the downlink protocol.
 * Class A: an unconfirmed poll opens RX1/RX2 about every 60 seconds.
 * ESP32 deep-sleeps between polls; the onboard OLED is always off.
 * No sensor is required. Wi-Fi is used only by the naming/OTAA setup portal.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <lmic.h>
#include <hal/hal.h>
#include <SPI.h>
#include <Wire.h>
#include <esp_mac.h>
#include <esp_sleep.h>
#include <sys/time.h>
#include <Adafruit_GFX.h>
#include <Preferences.h>
#include <WebServer.h>

#include "EpaperDriver.h"
#include <Fonts/FreeMonoBold12pt7b.h>
#include <Fonts/FreeMonoBold9pt7b.h>
#include "EpaperConfig.h"
#include "DisplayMessage.h"
#include "EpaperLayout.h"
#include "EpaperSleep.h"
#include "LmicSleepSession.h"
#include "guc_logo_80x80_3c_gray.h"

#if !defined(CFG_eu868) || !defined(CFG_sx1276_radio)
#error "This sketch requires the existing LMIC EU868 / SX1276 configuration."
#endif

// ==============================================================================
// 1. LORAWAN OTAA CREDENTIALS
// ==============================================================================

#if __has_include("lorawan_credentials.h")
#include "lorawan_credentials.h"
#else
#error "Missing firmware/lorawan_credentials.h. Run: python tools/generate_lorawan_credentials.py"
#endif

// Defaults from the local header, optionally overridden by the setup portal.
// EUIs use LMIC's little-endian order; AppKey uses the displayed byte order.
struct OtaaCredentials {
    u1_t joinEui[8];
    u1_t appKey[16];
    u1_t devEui[8];
};
static OtaaCredentials otaaCredentials = {
    { SBMS_JOIN_EUI_LSB_BYTES }, { SBMS_APP_KEY_BYTES }, {}
};
void os_getArtEui (u1_t* buf) { memcpy(buf, otaaCredentials.joinEui, 8); }
void os_getDevKey (u1_t* buf) { memcpy(buf, otaaCredentials.appKey, 16); }

// DevEUI is generated dynamically from the ESP32 chip's unique MAC address!
// (Little-Endian format required by LMIC)
static u1_t (&DEVEUI)[8] = otaaCredentials.devEui;
static const u1_t PROGMEM DEV_EUI_XOR[8] = { SBMS_DEV_EUI_XOR_LSB_BYTES };
void os_getDevEui (u1_t* buf) { memcpy(buf, DEVEUI, 8); }

static void loadOtaaCredentials() {
    Preferences config;
    if (!config.begin("sbms", /*readOnly=*/true)) return;
    OtaaCredentials stored;
    if (config.getBytesLength("otaa_creds") == sizeof(stored)
        && config.getBytes("otaa_creds", &stored, sizeof(stored)) == sizeof(stored)) {
        otaaCredentials = stored;
    }
    config.end();
}

// ==============================================================================
// 2. PIN MAPPING FOR LILYGO ESP32 LORA BOARDS
// ==============================================================================
// Verified pinout for LILYGO TTGO LoRa32-OLED V2.1 (board revision 1.6.1).
constexpr int SBMS_LORA_SCK = 5;
constexpr int SBMS_LORA_MISO = 19;
constexpr int SBMS_LORA_MOSI = 27;
constexpr int SBMS_LORA_NSS = 18;

const lmic_pinmap lmic_pins = {
    .nss = SBMS_LORA_NSS,
    .rxtx = LMIC_UNUSED_PIN,
    .rst = 23, // Use 14 on some T-Beam revisions
    .dio = {26, 33, 32},
};

// ==============================================================================
// 3. HARDWARE CONFIGURATION & INTERVALS
// ==============================================================================
#include "SendRateConfig.h"
// Restored from flash at boot; updated by a configuration downlink on FPort 42.
static uint32_t txIntervalSeconds = SendRateConfig::DefaultSeconds;
static osjob_t sendjob;


// ADR is enabled by default. Set to 1 only for short-range SF7 bench testing.
#define BENCH_RADIO_TEST 0

// ------------------------------------------------------------------------------
// DEVICE NICKNAME
// ------------------------------------------------------------------------------
// Fifty identical boards are indistinguishable in the cloud's discovery inbox:
// each is identified by a DevEUI derived from its chip MAC, which says nothing
// about where it was mounted. A nickname fixes that for humans. It changes
// nothing about identity -- the device is still addressed by its DevEUI.
//
// Set it over USB serial at 115200 baud while awake, by typing:
//
//     nick display_floor3_308
//
// It is stored in flash and survives reboots and reflashes. "nick" on its own
// prints the current one; "nick -" clears it.
//
// The nickname uses its own uplink on LORA_PORT_NICKNAME, which the cloud
// reads straight from the raw frame, separately from display status.
#define LORA_PORT_DATA     20
#define LORA_PORT_NICKNAME 10
#define NICKNAME_MAX_LENGTH 48

// Re-send the nickname periodically so a single missed uplink is not permanent.
// The cloud ignores an unchanged one, so this costs nothing but airtime.
#define NICKNAME_REFRESH_UPLINKS 60

// Length of the generated access-point password shown on e-paper/Serial. WPA2
// requires at least 8 characters.
#define PROVISION_PASSWORD_LENGTH 8

// Press RST during this startup window to forget the nickname on the next
// boot. The marker lives in flash because hardware reset can clear RTC RAM.
// A power interruption during the window has the same effect as pressing RST.
#define RESET_WINDOW_MS 3000

Preferences preferences;
static char nickname[NICKNAME_MAX_LENGTH + 1] = "";
static bool nicknameUplinkPending = false;
static uint16_t uplinksSinceNickname = 0;

#include "DownlinkObserver.h"
static DownlinkObserver downlinkObserver;
static bool downlinkLogPending = false;

// Application time includes RTC-measured deep sleep; millis() alone restarts.
static uint32_t uptimeBaseMs = 0;
static uint32_t uptimeMs() { return uptimeBaseMs + millis(); }
static bool resumedFromSleep = false;
static bool sendScheduled = false;
static uint32_t nextUplinkAt = 0;
static uint32_t epaperNotBefore = 0;
static bool setupRefreshWaiting = false;

// Never render on the onboard OLED. Send DISPLAYOFF once to blank any image
// left by older firmware, then release the I2C controller.
static void turnOffOnboardOled() {
    Wire.begin(21, 22);
    Wire.setTimeOut(50);
    Wire.beginTransmission(0x3C);
    Wire.write(uint8_t(0x00));
    Wire.write(uint8_t(0xAE));
    Wire.endTransmission();
    Wire.end();
}

// Class A application data is available when EV_TXCOMPLETE closes RX1/RX2.
// ACK-only/MAC-only frames have no application port and are not messages.
static void captureApplicationDownlink() {
    if (!(LMIC.txrxFlags & TXRX_PORT) || LMIC.dataBeg == 0
        || size_t(LMIC.dataBeg) + LMIC.dataLen > sizeof(LMIC.frame)) return;
    if (!downlinkObserver.capture(LMIC.frame[LMIC.dataBeg - 1],
                                  LMIC.frame + LMIC.dataBeg, LMIC.dataLen)) return;
    downlinkLogPending = true;
}

static void logObservedDownlink() {
    if (!downlinkLogPending || (LMIC.opmode & OP_TXRXPEND)) return;
    downlinkLogPending = false;
    Serial.printf("[DOWNLINK] #%lu FPort %u, %u bytes\nHEX: ",
                  (unsigned long)downlinkObserver.count, downlinkObserver.port,
                  (unsigned)downlinkObserver.length);
    for (size_t i = 0; i < downlinkObserver.length; ++i) {
        Serial.printf("%02X ", downlinkObserver.bytes[i]);
    }
    Serial.print(F("\nTEXT: "));
    for (size_t i = 0; i < downlinkObserver.length; ++i) {
        uint8_t value = downlinkObserver.bytes[i];
        Serial.print(value >= 32 && value <= 126 ? char(value) : '.');
    }
    Serial.println();
}

void do_send(osjob_t* j);

static void scheduleNextUplink() {
    nextUplinkAt = uptimeMs() + txIntervalSeconds * 1000UL;
    sendScheduled = true;
}

static void sendIfDue() {
    if (!sendScheduled || EpaperSleep::remainingMs(nextUplinkAt, uptimeMs())) return;
    sendScheduled = false;
    do_send(&sendjob);
}

static void loadSendRate() {
    Preferences config;
    if (config.begin("sbms", /*readOnly=*/true)) {
        const uint32_t stored = config.getUInt("epaper_interval", SendRateConfig::DefaultSeconds);
        config.end();
        if (SendRateConfig::valid(stored)) txIntervalSeconds = stored;
    }
    Serial.printf("[CONFIG] Send interval: %lu seconds\n", (unsigned long)txIntervalSeconds);
}

// Process the observer's owned copy outside the radio callback. No flash writes
// or logging can block LMIC while a transmission/receive window is pending.
static void applyObservedConfiguration() {
    static uint32_t processedCount = 0;
    if ((LMIC.opmode & OP_TXRXPEND) || processedCount == downlinkObserver.count) return;
    processedCount = downlinkObserver.count;
    if (downlinkObserver.port != SendRateConfig::Port) return;
    uint32_t seconds = 0;
    if (!SendRateConfig::decode(downlinkObserver.port, downlinkObserver.bytes,
                               downlinkObserver.length, seconds)) {
        Serial.println(F("[CONFIG] Invalid send-rate command ignored."));
        return;
    }
    // Repeated delivery is idempotent and does not wear flash or reset timing.
    if (seconds == txIntervalSeconds) return;
    Preferences config;
    if (!config.begin("sbms", /*readOnly=*/false)) {
        Serial.println(F("[CONFIG] Cannot open flash; send interval unchanged."));
        return;
    }
    const bool saved = config.putUInt("epaper_interval", seconds) == sizeof(uint32_t);
    config.end();
    if (!saved) {
        Serial.println(F("[CONFIG] Flash write failed; send interval unchanged."));
        return;
    }
    txIntervalSeconds = seconds;
    scheduleNextUplink();
    Serial.printf("[CONFIG] Send interval saved: %lu seconds\n", (unsigned long)seconds);
}

bool initUniqueDevEUI() {
    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) {
        Serial.println(F("[FATAL] Could not read the ESP32 hardware MAC; DevEUI was not generated."));
        return false;
    }

    // Form an IEEE EUI-64: [MAC0, MAC1, MAC2, 0xFF, 0xFE, MAC3, MAC4, MAC5]
    // Stored Little-Endian for LMIC:
    DEVEUI[0] = mac[5];
    DEVEUI[1] = mac[4];
    DEVEUI[2] = mac[3];
    DEVEUI[3] = 0xFE;
    DEVEUI[4] = 0xFF;
    DEVEUI[5] = mac[2];
    DEVEUI[6] = mac[1];
    DEVEUI[7] = mac[0];

    // Namespace the hardware EUI for this TTN application. This prevents a
    // board previously registered in another TTN app from claiming the same
    // globally unique DevEUI while keeping derivation fully deterministic.
    for (int i = 0; i < 8; i++) {
        DEVEUI[i] ^= pgm_read_byte(&DEV_EUI_XOR[i]);
    }

    // Load after deriving the default DevEUI, before displaying it or naming
    // the access point. A nickname reset never removes these credentials.
    loadOtaaCredentials();

    Serial.print(F("[INFO] Unique Hardware DevEUI (MSB): "));
    for (int i = 7; i >= 0; i--) {
        if (DEVEUI[i] < 0x10) Serial.print("0");
        Serial.print(DEVEUI[i], HEX);
        if (i > 0) Serial.print(":");
    }
    Serial.println();

    return true;
}

void loadNickname() {
    preferences.begin("sbms", /*readOnly=*/true);
    String stored = preferences.getString("nick", "");
    preferences.end();
    stored.trim();
    stored.toCharArray(nickname, sizeof(nickname));
    if (strlen(nickname)) {
        Serial.print(F("[INFO] Device nickname: "));
        Serial.println(nickname);
        nicknameUplinkPending = true;
    } else {
        Serial.println(F("[INFO] No nickname set. Type: nick <name>"));
    }
}

void saveNickname(const String& value) {
    String clean = value;
    clean.trim();
    if (clean.length() > NICKNAME_MAX_LENGTH) {
        clean = clean.substring(0, NICKNAME_MAX_LENGTH);
        Serial.print(F("[WARN] Nickname truncated to "));
        Serial.print(NICKNAME_MAX_LENGTH);
        Serial.println(F(" characters."));
    }

    preferences.begin("sbms", /*readOnly=*/false);
    if (clean == "-") {
        preferences.remove("nick");
        nickname[0] = '\0';
        Serial.println(F("[OK] Nickname cleared."));
    } else {
        preferences.putString("nick", clean);
        clean.toCharArray(nickname, sizeof(nickname));
        Serial.print(F("[OK] Nickname saved: "));
        Serial.println(nickname);
        // Send it at the next opportunity rather than waiting for the refresh.
        nicknameUplinkPending = true;
    }
    preferences.end();
}

// Read "nick <name>" from the serial console. Non-blocking: the LMIC run loop
// must keep being serviced, so this never waits for input.
void pollSerialConsole() {
    static String line;
    while (Serial.available()) {
        char c = (char)Serial.read();
        if (c == '\r') continue;
        if (c != '\n') {
            if (line.length() < 120) line += c;
            continue;
        }
        String command = line;
        line = "";
        command.trim();
        if (!command.startsWith("nick")) {
            if (command.length()) {
                Serial.println(F("[?] Commands: nick <name> | nick | nick -"));
            }
            continue;
        }
        String argument = command.substring(4);
        argument.trim();
        if (!argument.length()) {
            Serial.print(F("[INFO] Nickname: "));
            Serial.println(strlen(nickname) ? nickname : "(none)");
            continue;
        }
        saveNickname(argument);
    }
}

// ==============================================================================
// PROVISIONING PORTAL
// ==============================================================================
// A board is flashed in one place and installed in another, by somebody
// carrying only a phone. Until it has been named it stays here: it does not
// join, so it never appears in the cloud as an anonymous device and never
// consumes an enrollment slot. Naming it is what commissions it.
//
// The access point is named after the last four characters of this board's
// DevEUI, shown on the e-paper setup screen, so an installer standing in front
// of thirty powered-up boards can tell which network belongs to the one in
// their hand.

WebServer provisioningServer(80);
static char apSsid[20] = "";
static char apPassword[PROVISION_PASSWORD_LENGTH + 1] = "";
static bool provisioningComplete = false;

// Deliberately excludes characters that are easy to misread off a small
// screen: no O/0, no I/l/1.
static const char PROVISION_PASSWORD_ALPHABET[] =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

static void buildAccessPointCredentials() {
    // DEVEUI is stored little-endian, so index 0 holds the last displayed byte.
    snprintf(apSsid, sizeof(apSsid), "SBMS-%02X%02X", DEVEUI[1], DEVEUI[0]);

    const size_t alphabet = sizeof(PROVISION_PASSWORD_ALPHABET) - 1;
    for (int i = 0; i < PROVISION_PASSWORD_LENGTH; i++) {
        apPassword[i] = PROVISION_PASSWORD_ALPHABET[esp_random() % alphabet];
    }
    apPassword[PROVISION_PASSWORD_LENGTH] = 0;
}


// Mirrors the character set the cloud accepts, so a nickname that is typed
// here cannot be silently dropped later by the server's own validation.
static bool nicknameIsAcceptable(const String& value) {
    if (!value.length() || value.length() > NICKNAME_MAX_LENGTH) return false;
    for (unsigned int i = 0; i < value.length(); i++) {
        char c = value[i];
        bool ok = isalnum((unsigned char)c) || c == ' ' || c == '_' ||
                  c == '.' || c == '-' || c == '/' || c == '#';
        if (!ok) return false;
    }
    return true;
}

static uint8_t epaperPanelSetting = SBMS_EPAPER_PANEL;

static void loadEpaperPanel() {
    epaperPanelSetting = SBMS_EPAPER_PANEL;
    Preferences config;
    if (!config.begin("sbms", /*readOnly=*/true)) return;
    const uint32_t stored = config.getUInt("epaper_panel", SBMS_EPAPER_PANEL);
    config.end();
    if (EpaperPanelConfig::valid(stored)) epaperPanelSetting = uint8_t(stored);
}

static bool saveEpaperPanel(uint8_t setting) {
    if (!EpaperPanelConfig::valid(setting)) return false;
    Preferences config;
    if (!config.begin("sbms", /*readOnly=*/false)) return false;
    // Persist an explicit choice even when it matches the factory default.
    if (config.getUInt("epaper_panel", 0) == setting) {
        config.end();
        return true;
    }
    const bool saved = config.putUInt("epaper_panel", setting) == sizeof(uint32_t);
    config.end();
    return saved;
}

static const char PROVISION_PAGE[] PROGMEM = R"rawliteral(
<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Set up this device</title><style>
body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0}
h1{font-size:20px;margin:0 0 4px}p{color:#94a3b8;font-size:14px;margin:0 0 20px}
label{display:block;font-size:13px;margin-bottom:6px;color:#cbd5e1}
label:not(:first-child){margin-top:16px}
input,select{width:100%;box-sizing:border-box;padding:14px;font-size:17px;border-radius:8px;
border:1px solid #334155;background:#1e293b;color:#f1f5f9}
button{width:100%;margin-top:16px;padding:16px;font-size:17px;font-weight:600;
border:0;border-radius:8px;background:#2563eb;color:#fff}
button:disabled{background:#475569}
.eui{margin-top:20px;font-size:12px;color:#64748b}
.err{color:#f87171;font-size:13px;margin-top:8px;min-height:18px}
</style></head><body>
<h1>Set up this device</h1>
<p>It will not join the network until you confirm.</p>
<form method="POST" action="/save" onsubmit="return check()">
<label for="n">Nickname</label>
<input id="n" name="nickname" autocomplete="off" autocapitalize="none"
       maxlength="48" placeholder="display_floor3_308" value="__NICK__" required>
<label for="p">E-paper panel</label>
<select id="p" name="epaper_panel" required>
<option value="1">Rev 2.1 color</option>
<option value="3">Rev 2.2 color</option>
<option value="5">Rev 2.2 black and white (GDEY042T81)</option>
</select>
<p style="margin:8px 0 0">Choose the profile for your screen.
A panel change restarts the device.</p>
<p style="margin:20px 0 12px">Optional LoRaWAN credentials. Leave any field blank
to keep its current value. Enter hexadecimal values in the order shown by your network server.</p>
<label for="d">DevEUI (optional, 16 hex characters)</label>
<input id="d" name="dev_eui" autocomplete="off" autocapitalize="none" spellcheck="false"
       maxlength="16" pattern="[0-9A-Fa-f]{16}" placeholder="Leave blank to keep current">
<label for="j">JoinEUI / AppEUI (optional, 16 hex characters)</label>
<input id="j" name="join_eui" autocomplete="off" autocapitalize="none" spellcheck="false"
       maxlength="16" pattern="[0-9A-Fa-f]{16}" placeholder="Leave blank to keep current">
<label for="k">AppKey (optional, 32 hex characters)</label>
<input id="k" name="app_key" type="password" autocomplete="new-password" autocapitalize="none"
       spellcheck="false" maxlength="32" pattern="[0-9A-Fa-f]{32}"
       placeholder="Leave blank to keep current">
<div class="err" id="e"></div>
<button type="submit" id="b">Confirm</button>
</form>
<div class="eui">Device __EUI__</div>
<script>
document.getElementById('p').value='__PANEL__';
function check(){
  var v=document.getElementById('n').value.trim();
  if(!/^[A-Za-z0-9 _.\-\/#]+$/.test(v)){
    document.getElementById('e').textContent='Use letters, numbers, space _ . - / # only';
    return false;
  }
  document.getElementById('b').disabled=true;
  document.getElementById('b').textContent='Saving...';
  return true;
}
</script></body></html>
)rawliteral";

static int credentialHexDigit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// Missing, empty, or whitespace-only fields leave the candidate unchanged.
// Parse into a copy: invalid input must never change active or saved values.
static bool parseOptionalCredential(String text, u1_t* output, size_t length, bool reverse) {
    text.trim();
    if (!text.length()) return true;
    if (text.length() != length * 2) return false;
    for (size_t i = 0; i < length; ++i) {
        const int high = credentialHexDigit(text[i * 2]);
        const int low = credentialHexDigit(text[i * 2 + 1]);
        if (high < 0 || low < 0) return false;
        output[reverse ? length - 1 - i : i] = (high << 4) | low;
    }
    return true;
}

static bool saveProvisionCredentials() {
    OtaaCredentials candidate = otaaCredentials;
    if (!parseOptionalCredential(provisioningServer.arg("dev_eui"), candidate.devEui, 8, true)
        || !parseOptionalCredential(provisioningServer.arg("join_eui"), candidate.joinEui, 8, true)
        || !parseOptionalCredential(provisioningServer.arg("app_key"), candidate.appKey, 16, false)) {
        provisioningServer.send(400, "text/plain",
            "Invalid credentials. DevEUI and JoinEUI need 16 hex characters; AppKey needs 32. "
            "Leave fields blank to keep their current values. Go back and try again.");
        return false;
    }
    if (memcmp(&candidate, &otaaCredentials, sizeof(candidate)) == 0) return true;

    Preferences config;
    if (!config.begin("sbms", /*readOnly=*/false)) {
        provisioningServer.send(500, "text/plain", "Cannot open credential storage. Go back and try again.");
        return false;
    }
    // One NVS blob keeps a multi-field update together. Do not apply it to
    // LMIC until the complete candidate has been persisted successfully.
    const bool saved = config.putBytes("otaa_creds", &candidate, sizeof(candidate)) == sizeof(candidate);
    config.end();
    if (!saved) {
        provisioningServer.send(500, "text/plain", "Cannot save credentials. Go back and try again.");
        return false;
    }
    otaaCredentials = candidate;
    return true;
}

static void handleProvisionRoot() {
    String page = FPSTR(PROVISION_PAGE);
    char eui[17];
    for (int i = 0; i < 8; i++) snprintf(&eui[i * 2], 3, "%02X", DEVEUI[7 - i]);
    page.replace("__EUI__", eui);
    page.replace("__PANEL__", String(epaperPanelSetting));
    String escapedNickname = nickname;
    escapedNickname.replace("&", "&amp;");
    escapedNickname.replace("\"", "&quot;");
    escapedNickname.replace("<", "&lt;");
    escapedNickname.replace(">", "&gt;");
    page.replace("__NICK__", escapedNickname);
    provisioningServer.send(200, "text/html", page);
}

static void handleProvisionSave() {
    String value = provisioningServer.arg("nickname");
    value.trim();

    if (!nicknameIsAcceptable(value)) {
        provisioningServer.send(400, "text/html",
            "<meta name=viewport content='width=device-width,initial-scale=1'>"
            "<body style='font-family:system-ui;padding:24px;background:#0f172a;color:#f87171'>"
            "<h2>Rejected</h2><p>Use letters, numbers, space _ . - / # only, "
            "up to 48 characters.</p><a style='color:#60a5fa' href='/'>Back</a></body>");
        return;
    }

    uint8_t panel = epaperPanelSetting;
    String panelValue = provisioningServer.arg("epaper_panel");
    panelValue.trim();
    // Older setup clients may omit the selector; keep the current panel.
    if (panelValue.length() && !EpaperPanelConfig::parse(panelValue.c_str(), panel)) {
        provisioningServer.send(400, "text/plain", "Invalid e-paper panel. Select a listed model and try again.");
        return;
    }
    if (!saveProvisionCredentials()) return;
    if (!saveEpaperPanel(panel)) {
        provisioningServer.send(500, "text/plain", "Cannot save e-paper panel. Go back and try again.");
        return;
    }
    const bool panelChanged = panel != epaperPanelSetting;
    saveNickname(value);

    String done = String(
        "<meta name=viewport content='width=device-width,initial-scale=1'>"
        "<body style='font-family:system-ui;padding:24px;background:#0f172a;color:#e2e8f0'>"
        "<h2 style='color:#4ade80'>Saved</h2><p>This device is now named<br><b>");
    done += value;
    done += panelChanged
        ? "</b></p><p>Panel saved. Restarting with the selected display driver. You can disconnect.</p></body>"
        : "</b></p><p>Wi-Fi is shutting down and the device is joining the network. You can disconnect.</p></body>";
    provisioningServer.send(200, "text/html", done);

    // Give the phone time to actually receive the page before the radio goes
    // away. Deliberately not client().flush(): on this core that discards the
    // receive buffer rather than waiting for the response to be sent, which is
    // the opposite of what is needed here.
    delay(1200);
    if (panelChanged) {
        ESP.restart();
        return;
    }
    provisioningComplete = true;
}

// Blocks until setup is confirmed. An unnamed board must not reach the network.
static void renderEpaperSetup();

void runProvisioningPortal() {
    const bool hadNickname = strlen(nickname) != 0;
    buildAccessPointCredentials();
    renderEpaperSetup();

    Serial.println(F("[SETUP] Starting provisioning portal."));
    Serial.print(F("[SETUP] SSID: "));
    Serial.print(apSsid);
    Serial.print(F("  Password: "));
    Serial.println(apPassword);
    Serial.println(F("[SETUP] Connect, then open http://192.168.4.1"));

    WiFi.mode(WIFI_AP);
    WiFi.softAP(apSsid, apPassword);
    delay(300);


    provisioningServer.on("/", HTTP_GET, handleProvisionRoot);
    provisioningServer.on("/save", HTTP_POST, handleProvisionSave);
    // Phones probe these to decide whether a network has internet. Answering
    // with the form is what makes the page pop up on its own.
    provisioningServer.onNotFound(handleProvisionRoot);
    provisioningServer.begin();

    while (!provisioningComplete) {
        provisioningServer.handleClient();
        pollSerialConsole();
        if (!hadNickname && strlen(nickname)) break;
        delay(10);
    }

    provisioningServer.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_OFF);
    Serial.print(F("[SETUP] Named '"));
    Serial.print(nickname);
    Serial.println(F("'. Wi-Fi off, joining LoRaWAN."));

    delay(1500);
}


// Arm a persistent marker for three seconds. If reset interrupts the wait,
// the next boot consumes the marker and reopens the existing naming portal.
// This runs before LMIC starts; the normal radio loop is never suspended.
static bool renameRequested() {
    Preferences resetPreferences;
    if (!resetPreferences.begin("sbms", /*readOnly=*/false)) {
        Serial.println(F("[ERROR] Cannot open reset-window storage."));
        return false;
    }

    const bool interrupted = resetPreferences.getBool("rename_pending", false);
    if (resetPreferences.putBool("rename_pending", !interrupted) != 1) {
        Serial.println(F("[ERROR] Cannot update reset-window marker."));
        resetPreferences.end();
        return false;
    }
    if (interrupted) {
        resetPreferences.end();
        return true;
    }

    Serial.printf("[BOOT] Press RST within %lu seconds to open setup.\n",
                  static_cast<unsigned long>(RESET_WINDOW_MS / 1000));


    delay(RESET_WINDOW_MS);
    if (resetPreferences.putBool("rename_pending", false) != 1) {
        Serial.println(F("[ERROR] Cannot clear reset-window marker."));
    }
    resetPreferences.end();
    return false;
}

// EU868 maps DR0..DR5 onto SF12..SF7; DR6 is SF7 at 250 kHz.
static uint8_t currentSpreadingFactor() {
    uint8_t dr = LMIC.datarate;
    return (dr <= 5) ? (12 - dr) : (dr == 6 ? 7 : 0);
}
// The e-paper uses HSPI; LMIC retains the global SPI object on VSPI.
// Long red-panel refreshes must never monopolize LMIC's receive timing.
SPIClass epaperSpi(HSPI);
static GxEPD2_GFX* epaper = nullptr;
static EpaperMessage::State epaperState;
static char shownEpaperStatus[67] = "";

struct SleepState {
    uint32_t magic;
    char firmware[sizeof(__DATE__ " " __TIME__)];
    LmicSleepSession::Session session;
    OtaaCredentials credentials;
    char nickname[NICKNAME_MAX_LENGTH + 1];
    EpaperMessage::State screen;
    char footer[sizeof(shownEpaperStatus)];
    uint32_t uptimeAtSleep;
    int64_t sleepStartedUs;
    uint32_t nextUplinkAt;
    uint32_t epaperNotBefore;
    uint16_t uplinksSinceNickname;
    bool nicknamePending;
    bool setupRefreshWaiting;
};
static SleepState sleepState = {};
static uint64_t sleepElapsedUs = 0;
// Byte storage avoids C++ constructors reinitializing retained objects on wake.
RTC_DATA_ATTR static uint8_t sleepRecord[sizeof(SleepState) + sizeof(uint32_t)] = {};
static_assert(sizeof(sleepRecord) < 7000, "Sleep snapshot exceeds RTC memory budget");

static int64_t rtcTimeUs() {
    timeval now;
    gettimeofday(&now, nullptr);
    return int64_t(now.tv_sec) * 1000000LL + now.tv_usec;
}

static uint32_t sleepChecksum(const uint8_t* bytes, size_t length) {
    uint32_t hash = 2166136261UL;
    for (size_t i = 0; i < length; ++i) hash = (hash ^ bytes[i]) * 16777619UL;
    return hash;
}

static void restoreSleepState() {
    if (esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_TIMER) return;
    uint32_t checksum;
    memcpy(&checksum, sleepRecord + sizeof(SleepState), sizeof(checksum));
    if (checksum != sleepChecksum(sleepRecord, sizeof(SleepState))) return;
    memcpy(&sleepState, sleepRecord, sizeof(sleepState));
    if (sleepState.magic != 0x45505331UL
        || memcmp(sleepState.firmware, __DATE__ " " __TIME__, sizeof(sleepState.firmware)) != 0
        || !sleepState.session.mac.devaddr) return;
    const int64_t elapsed = rtcTimeUs() - sleepState.sleepStartedUs;
    if (elapsed < 0) return;
    sleepElapsedUs = uint64_t(elapsed);
    uptimeBaseMs = sleepState.uptimeAtSleep + uint32_t(sleepElapsedUs / 1000ULL) - millis();
    epaperState = sleepState.screen;
    memcpy(shownEpaperStatus, sleepState.footer, sizeof(shownEpaperStatus));
    epaperNotBefore = sleepState.epaperNotBefore;
    setupRefreshWaiting = sleepState.setupRefreshWaiting;
    nextUplinkAt = sleepState.nextUplinkAt;
    sendScheduled = true;
    resumedFromSleep = true;
}

static void validateRestoredIdentity() {
    if (!resumedFromSleep) return;
    if (memcmp(&sleepState.credentials, &otaaCredentials, sizeof(otaaCredentials)) != 0
        || strcmp(sleepState.nickname, nickname) != 0) {
        resumedFromSleep = false;
        sendScheduled = false;
        epaperState = {};
        shownEpaperStatus[0] = 0;
        return;
    }
    nicknameUplinkPending = sleepState.nicknamePending;
    uplinksSinceNickname = sleepState.uplinksSinceNickname;
}

static void buildEpaperStatus(char* status, size_t capacity, uint8_t port) {
    char radioRate[8];
    const uint8_t sf = currentSpreadingFactor();
    if (sf) snprintf(radioRate, sizeof(radioRate), "SF%u", sf);
    else snprintf(radioRate, sizeof(radioRate), "DR%u", LMIC.datarate);
    snprintf(status, capacity, "LoRaWAN JOINED | EU868 %s | Text:%u | Poll:%lus",
             radioRate, port, (unsigned long)txIntervalSeconds);
}

static uint32_t setupRefreshWaitMs() {
    if (!setupRefreshWaiting) return 0;
    const uint32_t wait = EpaperSleep::remainingMs(epaperNotBefore, uptimeMs());
    if (!wait) setupRefreshWaiting = false;
    return wait;
}

static uint32_t nextDisplayWaitMs() {
    char status[sizeof(shownEpaperStatus)];
    buildEpaperStatus(status, sizeof(status), epaperState.desired.port);
    const uint32_t bodyWait = epaperState.waitMs(uptimeMs(), strcmp(status, shownEpaperStatus) != 0);
    const uint32_t setupWait = setupRefreshWaitMs();
    return bodyWait > setupWait ? bodyWait : setupWait;
}

static void sleepIfIdle() {
    // Stay awake through OTAA, delayed transmissions, RX windows, pending
    // MAC polls/ACKs and imminent callbacks. Never sleep inside an LMIC event.
    if (!sendScheduled || !LMIC.devaddr || !LmicSleepSession::canResume(sleepState.session)
        || (LMIC.opmode & (OP_JOINING | OP_REJOIN | OP_TXRXPEND | OP_TXDATA | OP_POLL
                          | OP_UNJOIN | OP_SCAN | OP_TRACK))
        || os_queryTimeCriticalJobs(sec2osticks(2))) return;
    uint32_t waitMs = EpaperSleep::remainingMs(nextUplinkAt, uptimeMs());
    const uint32_t displayWait = nextDisplayWaitMs();
    if (displayWait < waitMs) waitMs = displayWait;
    // A due display refresh or uplink must be serviced before going to sleep.
    if (waitMs < 1000) return;
    if (esp_sleep_enable_timer_wakeup(uint64_t(waitMs) * 1000ULL) != ESP_OK) {
        Serial.println(F("[SLEEP] Cannot arm wake timer; staying awake."));
        return;
    }
    epaper->hibernate();
    sleepState.magic = 0x45505331UL;
    memcpy(sleepState.firmware, __DATE__ " " __TIME__, sizeof(sleepState.firmware));
    LmicSleepSession::capture(sleepState.session);
    sleepState.credentials = otaaCredentials;
    memcpy(sleepState.nickname, nickname, sizeof(nickname));
    sleepState.screen = epaperState;
    memcpy(sleepState.footer, shownEpaperStatus, sizeof(shownEpaperStatus));
    sleepState.nextUplinkAt = nextUplinkAt;
    sleepState.epaperNotBefore = epaperNotBefore;
    sleepState.setupRefreshWaiting = setupRefreshWaiting;
    sleepState.uplinksSinceNickname = uplinksSinceNickname;
    sleepState.nicknamePending = nicknameUplinkPending;
    sleepState.uptimeAtSleep = uptimeMs();
    sleepState.sleepStartedUs = rtcTimeUs();
    memcpy(sleepRecord, &sleepState, sizeof(sleepState));
    const uint32_t checksum = sleepChecksum(sleepRecord, sizeof(SleepState));
    memcpy(sleepRecord + sizeof(SleepState), &checksum, sizeof(checksum));
    LMIC_shutdown(); // RADIO_RST puts the SX1276 into sleep mode.
    os_clearCallback(&sendjob);
    WiFi.mode(WIFI_OFF);
    btStop();
    Serial.printf("[SLEEP] Deep sleep for %lu ms; OLED off, e-paper retained.\n",
                  (unsigned long)waitMs);
    Serial.flush();
    esp_deep_sleep_start();
}

static void serviceRadioWhileDisplayBusy(const void*) {
    // GxEPD2 calls this between BUSY-pin checks, with its SPI transaction closed.
    os_runloop_once();
    yield();
}

static void initializeEpaper() {
    epaper = createEpaperDisplay(epaperPanelSetting);
    if (!epaper) {
        Serial.println(F("[FATAL] Cannot allocate the e-paper driver."));
        while (true) delay(1000);
    }
    if (!resumedFromSleep) strcpy(epaperState.desired.text, "Waiting for display update");
    Preferences storage;
    if (!resumedFromSleep && storage.begin("sbms_epaper", true)) {
        EpaperMessage::Message stored;
        if (storage.getBytesLength("message") == sizeof(stored)
            && storage.getBytes("message", &stored, sizeof(stored)) == sizeof(stored)) {
            const size_t length = strnlen(stored.text, sizeof(stored.text));
            EpaperMessage::Message validated;
            if (length <= EpaperMessage::Capacity
                && EpaperMessage::decode(stored.port, reinterpret_cast<const uint8_t*>(stored.text),
                                         length, validated)) epaperState.desired = validated;
        }
        storage.end();
    }
    Serial.printf("[EPAPER] Panel setting %u: %s, 400x300.\n", unsigned(epaperPanelSetting),
                  epaper->epd2.hasColor ? "black/white/red" : "black/white");
    epaperSpi.begin(EPAPER_CLK, -1, EPAPER_DIN, EPAPER_CS);
    epaper->epd2.selectSPI(epaperSpi, SPISettings(4000000, MSBFIRST, SPI_MODE0));
    // A short reset pulse supports Waveshare's power/reset adapter circuit.
    // Setup and startup use a normal full refresh on every supported panel.
    epaper->epd2.selectFastFullUpdate(false);
    epaper->init(115200, true, 2, false);
    epaper->setRotation(0);
    epaper->setTextWrap(false);
    // Install the callback only after LMIC has been initialized in setup().
}

static void renderEpaperSetup() {
    epaper->setFont(nullptr);
    epaper->setTextColor(GxEPD_BLACK);
    epaper->setTextSize(2);
    epaper->setFullWindow();
    epaper->firstPage();
    do {
        epaper->fillScreen(GxEPD_WHITE);
        epaper->setCursor(14, 20);
        epaper->print(F("DEVICE SETUP"));
        epaper->setCursor(14, 70);
        epaper->print(F("WiFi: "));
        epaper->print(apSsid);
        epaper->setCursor(14, 100);
        epaper->print(F("Pass: "));
        epaper->print(apPassword);
        epaper->setCursor(14, 145);
        epaper->print(F("Open 192.168.4.1"));
        epaper->setCursor(14, 200);
        epaper->print(F("Choose panel / nickname"));
        epaper->setCursor(14, 225);
        epaper->print(F("to join LoRaWAN."));
    } while (epaper->nextPage());
    epaper->hibernate();
    epaperNotBefore = uptimeMs() + EpaperMessage::MinimumRefreshMs;
    setupRefreshWaiting = true;
}

static void applyDisplayDownlink() {
    static uint32_t processedCount = 0;
    if ((LMIC.opmode & OP_TXRXPEND) || processedCount == downlinkObserver.count) return;
    processedCount = downlinkObserver.count;
    if (!EpaperMessage::supportedPort(downlinkObserver.port)) return;
    EpaperMessage::Message candidate;
    if (!EpaperMessage::decode(downlinkObserver.port, downlinkObserver.bytes,
                               downlinkObserver.length, candidate)) {
        Serial.println(F("[EPAPER] Invalid text: use <=51 ASCII bytes, <=8 wrapped lines."));
        return;
    }
    if (EpaperMessage::equal(candidate, epaperState.desired)) return;
    epaperState.desired = candidate;
    Preferences storage;
    bool saved = false;
    if (storage.begin("sbms_epaper", false)) {
        saved = storage.putBytes("message", &candidate, sizeof(candidate)) == sizeof(candidate);
        storage.end();
    }
    Serial.println(saved ? F("[EPAPER] New text saved; refresh pending.")
                         : F("[EPAPER] New text accepted in RAM; flash save failed."));
}

static void drawEpaperBody(const EpaperMessage::Message& message, const char* status) {
    const uint16_t accentColor = epaper->epd2.hasColor ? GxEPD_RED : GxEPD_BLACK;
    epaper->fillScreen(GxEPD_WHITE);
    epaper->setTextColor(GxEPD_BLACK);
    epaper->setFont(&FreeMonoBold12pt7b);
    epaper->setTextSize(2);
    epaper->setCursor(0, 40);
    epaper->print(EPAPER_ROOM);
    epaper->setTextSize(1);
    epaper->setCursor(0, 88);
    epaper->print(EPAPER_NAME);
    epaper->setCursor(0, 112);
    epaper->print(EPAPER_ROLE);
    const int16_t logoX = epaper->width() - GUC_LOGO_W;
    epaper->drawBitmap(logoX, 10, guc_logo_black, GUC_LOGO_W, GUC_LOGO_H, GxEPD_BLACK);
    epaper->drawBitmap(logoX, 10, guc_logo_red, GUC_LOGO_W, GUC_LOGO_H, accentColor);

    // Keep the reference's large message font for ordinary messages. Compact
    // eight-line messages retain the existing protocol using the smaller font.
    const bool large = EpaperLayout::useLargeBody(message.text);
    const size_t columns = large ? EpaperLayout::LargeColumns : EpaperMessage::Columns;
    const int16_t firstBaseline = large ? 160 : 136;
    const int16_t lineHeight = large ? 24 : 18;
    epaper->setFont(large ? &FreeMonoBold12pt7b : &FreeMonoBold9pt7b);
    epaper->setTextColor(EpaperMessage::redText(message.port) ? accentColor : GxEPD_BLACK);
    size_t row = 0, column = 0;
    epaper->setCursor(0, firstBaseline);
    for (const char* c = message.text; *c; ++c) {
        if (*c == '\n' || column == columns) {
            ++row;
            column = 0;
            epaper->setCursor(0, firstBaseline + row * lineHeight);
            if (*c == '\n') continue;
        }
        epaper->write(*c);
        ++column;
    }
    epaper->setTextColor(GxEPD_BLACK);
    epaper->setFont(nullptr);
    epaper->setTextSize(1);
    epaper->drawFastHLine(0, 278, epaper->width(), GxEPD_BLACK);
    epaper->setCursor(4, 285);
    epaper->print(status);
}

static void refreshEpaperIfDue() {
    // No display work during join, TX, RX1/RX2, or an imminent radio job.
    // Busy polling still services LMIC via the separate SPI controller.
    if (!LMIC.devaddr || (LMIC.opmode & (OP_TXRXPEND | OP_JOINING | OP_TXDATA | OP_POLL))
        || os_queryTimeCriticalJobs(sec2osticks(2))
        || setupRefreshWaitMs()) return;
    const EpaperMessage::Message snapshot = epaperState.desired;
    char status[sizeof(shownEpaperStatus)];
    buildEpaperStatus(status, sizeof(status), snapshot.port);
    const bool statusChanged = strcmp(status, shownEpaperStatus) != 0;
    if (!epaperState.due(uptimeMs(), statusChanged)) return;
    // A periodic maintenance refresh always uses the normal waveform.
    const bool maintenance = epaperState.hasShown
        && EpaperMessage::equal(snapshot, epaperState.shown) && !statusChanged;
    const bool fast = EpaperMessage::fastRefresh(snapshot.port) && !maintenance
        && epaperPanelSetting != 1;
    // Virtual no-op on the older color driver, which has no fast full mode.
    epaper->epd2.selectFastFullUpdate(fast);
    Serial.println(fast ? F("[EPAPER] Fast full refresh starting.")
                        : F("[EPAPER] Normal full refresh starting."));
    epaper->setFullWindow();
    epaper->firstPage();
    do { drawEpaperBody(snapshot, status); } while (epaper->nextPage());
    epaper->hibernate();
    epaperState.rendered(snapshot, uptimeMs());
    strcpy(shownEpaperStatus, status);
    Serial.println(F("[EPAPER] Refresh complete; panel sleeping."));
}

void do_send(osjob_t* j) {
    if (!LMIC_queryTxReady()) {
        os_setTimedCallback(&sendjob, os_getTime() + sec2osticks(1), do_send);
        return;
    }

    // Nickname announcements replace a status poll, opening the same RX windows.
    if (nicknameUplinkPending && strlen(nickname)) {
        if (LMIC_setTxData2(LORA_PORT_NICKNAME, (uint8_t*)nickname,
                           strlen(nickname), 0) != LMIC_ERROR_SUCCESS) {
            scheduleNextUplink();
            return;
        }
        nicknameUplinkPending = false;
        Serial.print(F("[TX] Nickname uplink on port "));
        Serial.print(LORA_PORT_NICKNAME);
        Serial.print(F(": "));
        Serial.println(nickname);
        return;
    }

    // A small protocol/status poll, not fabricated sensor telemetry.
    // [version=1, has_rendered_message, rendered_body_port].
    uint8_t poll[] = {1, uint8_t(epaperState.hasShown), epaperState.shown.port};
    if (LMIC_setTxData2(LORA_PORT_DATA, poll, sizeof(poll), 0) != LMIC_ERROR_SUCCESS) {
        scheduleNextUplink();
        return;
    }
    Serial.println(F("[TX] Display poll; queued updates may arrive in RX1/RX2."));
}

void onEvent (ev_t ev) {
    Serial.print(F("[LMIC Event] "));
    Serial.print(os_getTime());
    Serial.print(F(": "));
    switch(ev) {
        case EV_JOINING:
            Serial.println(F("EV_JOINING (Sending OTAA Join Request over LoRa...)"));
            break;
        case EV_JOINED:
            Serial.println(F("EV_JOINED! LoRaWAN session established."));
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
            if (!LmicSleepSession::rememberJoin(sleepState.session.join, otaaCredentials.appKey)) {
                Serial.println(F("[SLEEP] Cannot retain join context; staying awake for this session."));
            }
#endif
            // Disable link check validation once joined
            LMIC_setLinkCheckMode(0);
#if BENCH_RADIO_TEST
            LMIC_setAdrMode(0);
            LMIC_setDrTxpow(DR_SF7, 14);
            Serial.println(F("[BENCH] ADR off, data rate pinned to SF7 for short-range testing."));
#else
            LMIC_setAdrMode(1);
#endif
            // Announce the nickname as soon as there is a session to send it on.
            nicknameUplinkPending = strlen(nickname) > 0;
            break;
        case EV_JOIN_FAILED:
            Serial.println(F("EV_JOIN_FAILED. New node? Open discovery and accept it in the web portal. Also check credentials / gateway signal."));
            break;
        case EV_JOIN_TXCOMPLETE:
            // No response cannot distinguish pending approval from RF loss or
            // incorrect credentials. Let LMIC keep its normal join retry timing.
            Serial.println(F("EV_JOIN_TXCOMPLETE: no JoinAccept yet. New node? Accept it in the web portal. OTAA retries continue."));
            break;
        case EV_TXSTART:
            // Fired by MCCI LMIC as the radio keys up, once per uplink. Not an
            // error -- it simply has no case in most example sketches, which is
            // why it shows up as "Unknown event: 17".
            Serial.println(F("EV_TXSTART (Radio transmitting...)"));
            break;
        case EV_TXCANCELED:
            // A queued transmission was dropped before it went out, usually
            // because the duty-cycle budget for the sub-band was exhausted.
            Serial.println(F("EV_TXCANCELED (Transmission aborted before sending)"));
            scheduleNextUplink();
            break;
        case EV_RXSTART:
            // Fires twice per uplink, opening the RX1 and RX2 windows. Comment
            // this line out if it makes the serial log too noisy.
            Serial.println(F("EV_RXSTART (Opening receive window)"));
            break;
        case EV_TXCOMPLETE:
            Serial.println(F("EV_TXCOMPLETE (Uplink and receive windows complete)"));
            captureApplicationDownlink();
            // Re-send the nickname occasionally so a missed uplink is not
            // permanent. An unchanged nickname is a no-op at the other end.
            if (++uplinksSinceNickname >= NICKNAME_REFRESH_UPLINKS) {
                uplinksSinceNickname = 0;
                nicknameUplinkPending = strlen(nickname) > 0;
            }
            scheduleNextUplink();
            break;
        case EV_RESET:
            Serial.println(F("EV_RESET"));
            break;
        case EV_RXCOMPLETE:
            Serial.println(F("EV_RXCOMPLETE"));
            break;
        default:
            Serial.print(F("Unknown event: "));
            Serial.println((unsigned) ev);
            break;
    }
}

void setup() {
    Serial.begin(115200);
    if (esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_TIMER) delay(1000);
    Serial.println(F("\n======================================================="));
    Serial.println(F("  Smart Building Management System - E-paper Node"));
    Serial.println(F("======================================================="));

    turnOffOnboardOled();
    restoreSleepState();

    // Bluetooth is never used. Wi-Fi is left alone for now: it is needed if
    // this board still has to be named, and is switched off immediately after.
    btStop();

    // The DevEUI names the provisioning access point, so it has to exist
    // before the portal can start.
    if (!initUniqueDevEUI()) {
        while (true) {
            delay(1000);
        }
    }

    loadSendRate();
    loadEpaperPanel();
    loadNickname();
    validateRestoredIdentity();
    const bool setupRequested = !resumedFromSleep && strlen(nickname) && renameRequested();

    initializeEpaper();

    // An unnamed board stops here. It does not join, so it never reaches the
    // cloud as an anonymous device and never consumes an enrollment slot --
    // naming it is what commissions it.
    if (!strlen(nickname) || setupRequested) {
        runProvisioningPortal();
    }

    WiFi.mode(WIFI_OFF);
    Serial.println(F("[INFO] Wi-Fi & Bluetooth off (Pure LoRa Mode)"));

    // Initialize the radio bus explicitly. The TTGO LoRa32 does not use the
    // ESP32 default VSPI MISO/MOSI mapping.
    SPI.begin(SBMS_LORA_SCK, SBMS_LORA_MISO, SBMS_LORA_MOSI, SBMS_LORA_NSS);

    // Initialize LMIC with the verified pin table and stop cleanly if the
    // SX1276 cannot be initialized.
    if (!os_init_ex((const void*)&lmic_pins)) {
        Serial.println(F("[FATAL] SX1276 initialization failed. Check board revision and LoRa pins."));
        while (true) {
            delay(1000);
        }
    }
    LMIC_reset();
    epaper->epd2.setBusyCallback(serviceRadioWhileDisplayBusy);

    // Optional: Relax clock tolerance for ESP32 internal RC oscillator
    LMIC_setClockError(MAX_CLOCK_ERROR * 10 / 100);

    if (resumedFromSleep && LmicSleepSession::restore(sleepState.session, sleepElapsedUs)) {
        Serial.printf("[SLEEP] Session restored; next FCntUp=%lu, FCntDown=%lu.\n",
                      (unsigned long)LMIC.seqnoUp, (unsigned long)LMIC.seqnoDn);
        sendIfDue();
    } else {
        // A cold boot/reset or invalid snapshot starts a fresh OTAA session.
        if (resumedFromSleep) LMIC_reset();
        resumedFromSleep = false;
        sendScheduled = false;
        Serial.println(F("[INFO] Starting OTAA join and initial transmission..."));
        do_send(&sendjob);
    }
}

void loop() {
    os_runloop_once();
    applyObservedConfiguration();
    pollSerialConsole();
    logObservedDownlink();
    applyDisplayDownlink();
    refreshEpaperIfDue();
    sendIfDue();
    sleepIfIdle();
}
