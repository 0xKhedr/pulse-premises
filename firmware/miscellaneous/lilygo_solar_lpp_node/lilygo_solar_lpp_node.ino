/*
 * ==============================================================================
 * Smart Building Management System - Solar Temperature/Tilt Node
 * Hardware: LILYGO TTGO LoRa32-OLED V2.1 (ESP32 + SX1276)
 * ==============================================================================
 *
 * FEATURES:
 *  1. LoRaWAN operation, with Wi-Fi used only for the initial naming portal.
 *  2. Auto-Generated DevEUI: Derived from ESP32 factory MAC address. Every board
 *     automatically gets a globally unique DevEUI!
 *  3. Cayenne LPP Encoding: Uses universal Cayenne Low Power Payload. TTN and the
 *     Smart Building Cloud decode all sensor values automatically with zero decoder code!
 *  4. Cloud Auto-Discovery: The moment this device transmits, it appears in the
 *     "Discovered Devices" inbox on the Cloud Map Editor.
 *
 * REQUIRED ARDUINO LIBRARIES (Install via Arduino Library Manager):
 *  - "MCCI LoRaWAN LMIC library" by IBM, Matthijs Kooijman, Terry Moore
 *  - "CayenneLPP" by ElectronicCats (v1.1+, for the extended LPP types)
 *  - "Adafruit SSD1306" and "Adafruit GFX Library" (onboard OLED)
 *  - "OneWire" and "DallasTemperature" (two externally powered DS18B20 probes)
 *  - "Adafruit MPU6050"
 *  - "Adafruit Unified Sensor" and "Adafruit BusIO" (dependencies)
 *
 * DS18B20 data: GPIO4 and GPIO13, each with its own pull-up to 3.3 V.
 * MPU6050 (0x68) and OLED (0x3C) share SDA GPIO21 / SCL GPIO22.
 * Use externally powered probes and a separate 4.7k pull-up to 3.3 V per bus.
 *
 * SINGLE-FILE SKETCH: helpers are included below. Arduino libraries listed
 * above must still be installed. Credentials are configured in section 1.
 *
 * FPort 1 LPP: temperature channels 1/2 (C), analog input channels 3/4
 * (tilt X/Y, degrees), digital input channel 5 (validity bits: T1=1, T2=2,
 * tilt=4). Invalid/stale measurements are omitted; status is always sent.
 * Local sampling: about 2 seconds; LoRaWAN send interval: 30 seconds default.
 *
 * FPort 42 configuration: 01 01 + uint32 seconds, big-endian (30..86400).
 * Example: 01 01 00 00 01 2C sets 300 seconds. Saved across reboots in NVS.
 * Other application downlinks are shown on OLED/Serial as TEXT and HEX.
 * Reception is Class A, only after uplinks. OLED cycles sensor/message pages.
 *
 * Naming: connect to the SBMS-xxxx Wi-Fi AP using the displayed password,
 * then open 192.168.4.1. Serial commands: nick, nick <name>, nick -.
 * To rename: restart, then press RST again during the 3-second startup window.
 * This clears only the nickname, not the send interval. No remote reboot
 * command is implemented. A power cut in the window also requests a rename.
 *
 * BENCH_RADIO_TEST=1 fixes SF7; set 0 for ADR in deployment.
 * Board FQBN: esp32:esp32:ttgo-lora32:Revision=TTGO_LoRa32_v21new.
 * MPU is initialized at startup; restart after adding/replacing it.
 * Tilt estimates assume stationary gravity, not compass heading/gyro rates.
 * Sensor sampling is asynchronous; there is no delay(2000) in the radio loop.
 * ==============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <lmic.h>
#include <hal/hal.h>
#include <SPI.h>
#include <Wire.h>
#include <CayenneLPP.h>
#include <esp_mac.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <Preferences.h>
#include <WebServer.h>

#include <math.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
// BEGIN INLINE SolarReadings
#include <math.h>
#include <stdint.h>

// Cache only measured values. Channel 5 is a validity bitmask, not a reading.
struct SolarReadings {
    float temp1 = NAN, temp2 = NAN;
    float angleX = NAN, angleY = NAN;
    uint32_t sampledAt = 0;
    bool sampled = false;

    static bool validTemperature(float value) {
        // DS18B20 range; excludes DallasTemperature error sentinel values.
        return isfinite(value) && value >= -55.0f && value <= 125.0f;
    }

    void setAcceleration(float x, float y, float z) {
        angleX = angleY = NAN;
        if (!isfinite(x) || !isfinite(y) || !isfinite(z)
            || x * x + y * y + z * z < 0.0001f) return;
        constexpr float Degrees = 57.29577951308232f;
        angleX = atan2f(y, z) * Degrees;
        angleY = atan2f(-x, sqrtf(y * y + z * z)) * Degrees;
    }

    uint8_t validMask(uint32_t now) const {
        if (!sampled || uint32_t(now - sampledAt) > 10000) return 0;
        return (validTemperature(temp1) ? 1 : 0)
             | (validTemperature(temp2) ? 2 : 0)
             | (isfinite(angleX) && isfinite(angleY) ? 4 : 0);
    }

    template <typename Payload>
    void encode(Payload& payload, uint32_t now) const {
        const uint8_t mask = validMask(now);
        payload.reset();
        if (mask & 1) payload.addTemperature(1, temp1);
        if (mask & 2) payload.addTemperature(2, temp2);
        // Standard signed LPP analog inputs cover +/-327.67 at 0.01 resolution.
        // These are angles in degrees, not gyroscope angular velocity.
        if (mask & 4) {
            payload.addAnalogInput(3, angleX);
            payload.addAnalogInput(4, angleY);
        }
        // Keep Class A receive opportunities even if every sensor is missing.
        payload.addDigitalInput(5, mask);
    }
};
// END INLINE SolarReadings

constexpr uint8_t TEMP1_PIN = 4;
constexpr uint8_t TEMP2_PIN = 13;
constexpr uint8_t MPU_ADDRESS = 0x68;
constexpr uint32_t SENSOR_INTERVAL_MS = 2000;
constexpr uint32_t CONVERSION_MS = 750; // DS18B20, 12-bit, both buses concurrently.
OneWire oneWire1(TEMP1_PIN), oneWire2(TEMP2_PIN);
DallasTemperature sensor1(&oneWire1), sensor2(&oneWire2);
Adafruit_MPU6050 mpu;
static bool mpuAvailable = false;
static bool probe1Powered = false, probe2Powered = false;
static bool conversionPending = false;
static uint32_t conversionStartedAt = 0;
static SolarReadings solar;

// ==============================================================================
// 1. LORAWAN OTAA CREDENTIALS
// ==============================================================================

// Embedded from this project's .env; no external credentials header is needed.
#define SBMS_CREDENTIALS_CONFIGURED 1

#define SBMS_JOIN_EUI_LSB_BYTES \
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00

#define SBMS_APP_KEY_BYTES \
    0x53, 0x28, 0xCD, 0xFF, 0xA5, 0x3F, 0x0A, 0x11, \
    0x74, 0xFA, 0x8F, 0x27, 0x96, 0x9F, 0x8C, 0x56

#define SBMS_DEV_EUI_XOR_LSB_BYTES \
    0xA2, 0x92, 0x97, 0x36, 0xBD, 0x5B, 0xEA, 0xA1

// AppEUI / JoinEUI (8 bytes, Little-Endian format for TTN)
static const u1_t PROGMEM APPEUI[8] = { SBMS_JOIN_EUI_LSB_BYTES };
void os_getArtEui (u1_t* buf) { memcpy_P(buf, APPEUI, 8); }

// AppKey (16 bytes, Big-Endian format from TTN Application)
static const u1_t PROGMEM APPKEY[16] = { SBMS_APP_KEY_BYTES };
void os_getDevKey (u1_t* buf) { memcpy_P(buf, APPKEY, 16); }

// DevEUI is generated dynamically from the ESP32 chip's unique MAC address!
// (Little-Endian format required by LMIC)
static u1_t DEVEUI[8];
static const u1_t PROGMEM DEV_EUI_XOR[8] = { SBMS_DEV_EUI_XOR_LSB_BYTES };
void os_getDevEui (u1_t* buf) { memcpy(buf, DEVEUI, 8); }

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
// BEGIN INLINE SendRateConfig
#include <stddef.h>
#include <stdint.h>

// FPort 42: version 1, command 1, then uint32 big-endian interval in seconds.
// Other application ports remain available to the downlink observer.
namespace SendRateConfig {
    static const uint8_t Port = 42;
    static const uint32_t DefaultSeconds = 30;
    static const uint32_t MinSeconds = 30;
    static const uint32_t MaxSeconds = 86400;

    inline bool valid(uint32_t seconds) {
        return seconds >= MinSeconds && seconds <= MaxSeconds;
    }

    inline bool decode(uint8_t port, const uint8_t* bytes, size_t length, uint32_t& seconds) {
        if (port != Port || !bytes || length != 6 || bytes[0] != 1 || bytes[1] != 1) return false;
        const uint32_t value = (uint32_t(bytes[2]) << 24) | (uint32_t(bytes[3]) << 16)
                             | (uint32_t(bytes[4]) << 8) | uint32_t(bytes[5]);
        if (!valid(value)) return false;
        seconds = value;
        return true;
    }
}
// END INLINE SendRateConfig
// Restored from flash at boot; updated by a configuration downlink on FPort 42.
static uint32_t txIntervalSeconds = SendRateConfig::DefaultSeconds;
static osjob_t sendjob;
CayenneLPP lpp(51);

// Keep the original sketch's short-range SF7 radio setting for bench testing.
// Set to 0 for deployment so adaptive data rate can select the radio settings.
#define BENCH_RADIO_TEST 1

// ------------------------------------------------------------------------------
// DEVICE NICKNAME
// ------------------------------------------------------------------------------
// Fifty identical boards are indistinguishable in the cloud's discovery inbox:
// each is identified by a DevEUI derived from its chip MAC, which says nothing
// about where it was mounted. A nickname fixes that for humans. It changes
// nothing about identity -- the device is still addressed by its DevEUI.
//
// Set it over USB serial at 115200 baud, at any time, by typing:
//
//     nick temp_c_floor3_308
//
// It is stored in flash and survives reboots and reflashes. "nick" on its own
// prints the current one; "nick -" clears it.
//
// Cayenne LPP has no string type, so the nickname cannot share the sensor
// payload; it is sent as its own uplink on LORA_PORT_NICKNAME, which the cloud
// reads straight from the raw frame.
#define LORA_PORT_DATA      1
#define LORA_PORT_NICKNAME 10
#define NICKNAME_MAX_LENGTH 48

// Re-send the nickname periodically so a single missed uplink is not permanent.
// The cloud ignores an unchanged one, so this costs nothing but airtime.
#define NICKNAME_REFRESH_UPLINKS 60

// Length of the generated access-point password shown on the OLED. WPA2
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

// BEGIN INLINE DownlinkObserver
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Own the bytes: LMIC reuses its frame buffer after the receive callback.
// No Arduino/display dependency, heap allocation, or command execution.
struct DownlinkObserver {
    static const size_t Capacity = 255;
    static const size_t Columns = 21;
    static const size_t Rows = 4;
    uint8_t bytes[Capacity] = {};
    size_t length = 0;
    uint8_t port = 0;
    uint32_t count = 0;

    bool capture(uint8_t receivedPort, const uint8_t *payload, size_t size) {
        if (receivedPort == 0 || receivedPort > 223 || size > Capacity || (size && !payload)) return false;
        if (size) memcpy(bytes, payload, size);
        length = size;
        port = receivedPort;
        ++count;
        return true;
    }

    size_t textPages() const {
        return length ? (length + Columns * Rows - 1) / (Columns * Rows) : 1;
    }

    size_t hexPages() const {
        return length ? (length + 7 * Rows - 1) / (7 * Rows) : 1;
    }

    size_t pageCount() const { return textPages() + hexPages(); }

    // Four 21-character lines per page. Non-ASCII/control bytes become dots
    // in TEXT; HEX preserves every byte, including embedded zeroes.
    void formatRow(size_t page, size_t row, char *output) const {
        output[0] = '\0';
        if (row >= Rows) return;
        if (!length) {
            if (row == 0) strcpy(output, "(empty payload)");
            return;
        }
        page %= pageCount();
        const bool text = page < textPages();
        const size_t perRow = text ? Columns : 7;
        const size_t localPage = text ? page : page - textPages();
        const size_t start = (localPage * Rows + row) * perRow;
        size_t written = 0;
        static const char Hex[] = "0123456789ABCDEF";
        for (size_t i = start; i < length && i < start + perRow; ++i) {
            if (text) {
                output[written++] = bytes[i] >= 32 && bytes[i] <= 126 ? char(bytes[i]) : '.';
            } else {
                if (i != start) output[written++] = ' ';
                output[written++] = Hex[bytes[i] >> 4];
                output[written++] = Hex[bytes[i] & 15];
            }
        }
        output[written] = '\0';
    }
};
// END INLINE DownlinkObserver
static DownlinkObserver downlinkObserver;
static bool downlinkLogPending = false;

// ------------------------------------------------------------------------------
// ONBOARD OLED (SSD1306 128x64 over I2C)
// ------------------------------------------------------------------------------
// Set to 0 to compile the display out entirely.
#define ENABLE_OLED 1

#define OLED_WIDTH   128
#define OLED_HEIGHT   64
#define OLED_ADDRESS 0x3C  // Standard address for the TTGO onboard SSD1306
// Prefixed, because the board variant defines OLED_SDA/OLED_SCL itself and
// redefining those produces a warning and depends on include order. The V2.1
// variant happens to agree with these values; the V1 variant uses 4 and 15.
#define SBMS_I2C_SDA  21
#define SBMS_I2C_SCL  22
#define OLED_RESET     -1  // No dedicated reset line on this board

#if ENABLE_OLED
Adafruit_SSD1306 display(OLED_WIDTH, OLED_HEIGHT, &Wire, OLED_RESET);
static bool oledReady = false;

// Snapshot of what the screen should show. Written from the LMIC callbacks and
// from do_send(), which must stay fast -- rendering happens later, in loop().
static char     devEuiText[17] = "................";
static const char *joinState   = "BOOTING";
static uint32_t uplinkCount    = 0;
static uint16_t lastPayloadLen = 0;
static bool     displayDirty   = true;
static bool     observerJoined = false;
static size_t   observerPage = 0;
static unsigned long lastObserverPageAt = 0;
#endif

// Class A application data is available when EV_TXCOMPLETE closes RX1/RX2.
// ACK-only/MAC-only frames have no application port and are not messages.
static void captureApplicationDownlink() {
    if (!(LMIC.txrxFlags & TXRX_PORT) || LMIC.dataBeg == 0
        || size_t(LMIC.dataBeg) + LMIC.dataLen > sizeof(LMIC.frame)) return;
    if (!downlinkObserver.capture(LMIC.frame[LMIC.dataBeg - 1],
                                  LMIC.frame + LMIC.dataBeg, LMIC.dataLen)) return;
    downlinkLogPending = true;
#if ENABLE_OLED
    observerPage = 1; // Page zero retains the solar monitor.
    lastObserverPageAt = millis();
    displayDirty = true;
#endif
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

// Keep each LMIC timer below the signed tick rollover limit, even at 24 hours.
// A single sec2osticks(86400) can overflow a 32-bit ostime_t.
void do_send(osjob_t* j);
static uint32_t sendWaitRemainingSeconds = 0;

static void waitForNextUplink(osjob_t* job) {
    if (!sendWaitRemainingSeconds) {
        do_send(job);
        return;
    }
    const uint32_t chunk = sendWaitRemainingSeconds > 3600 ? 3600 : sendWaitRemainingSeconds;
    sendWaitRemainingSeconds -= chunk;
    os_setTimedCallback(&sendjob, os_getTime() + sec2osticks(chunk), waitForNextUplink);
}

static void scheduleNextUplink() {
    sendWaitRemainingSeconds = txIntervalSeconds;
    waitForNextUplink(&sendjob);
}

static void loadSendRate() {
    Preferences config;
    if (config.begin("sbms", /*readOnly=*/true)) {
        const uint32_t stored = config.getUInt("send_interval", SendRateConfig::DefaultSeconds);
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
    const bool saved = config.putUInt("send_interval", seconds) == sizeof(uint32_t);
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

    Serial.print(F("[INFO] Unique Hardware DevEUI (MSB): "));
    for (int i = 7; i >= 0; i--) {
        if (DEVEUI[i] < 0x10) Serial.print("0");
        Serial.print(DEVEUI[i], HEX);
        if (i > 0) Serial.print(":");
    }
    Serial.println();

#if ENABLE_OLED
    // Same MSB order as the serial line, without separators so all 16 hex
    // characters fit one 21-character OLED row. This is the value you register
    // in The Things Stack, so showing it on screen saves needing a serial cable.
    for (int i = 0; i < 8; i++) {
        snprintf(&devEuiText[i * 2], 3, "%02X", DEVEUI[7 - i]);
    }
    displayDirty = true;
#endif
    return true;
}

static bool i2cAddressResponds(uint8_t address) {
    Wire.beginTransmission(address);
    return Wire.endTransmission() == 0;
}

static void scanI2CBus() {
    Serial.println(F("[I2C] Scanning SDA=21, SCL=22:"));
    unsigned found = 0;
    for (uint8_t address = 1; address < 127; ++address) {
        if (!i2cAddressResponds(address)) continue;
        ++found;
        Serial.printf("[I2C] Found 0x%02X%s\n", address,
                      address == OLED_ADDRESS ? " (onboard OLED)" : "");
    }
    if (!found) Serial.println(F("[I2C] No devices found. Check power and wiring."));
}

// All driver initialization runs before LMIC starts (MPU begin can delay).
static void initSolarSensors() {
    sensor1.begin();
    sensor2.begin();
    sensor1.setResolution(12);
    sensor2.setResolution(12);
    sensor1.setWaitForConversion(false);
    sensor2.setWaitForConversion(false);
    // Asynchronous conversion requires three-wire, externally powered probes.
    probe1Powered = !sensor1.isParasitePowerMode();
    probe2Powered = !sensor2.isParasitePowerMode();
    if (!probe1Powered || !probe2Powered) {
        Serial.println(F("[SENSOR] Parasite power unsupported. Connect probe VDD to 3.3 V."));
    }
    mpuAvailable = mpu.begin(MPU_ADDRESS, &Wire);
    if (mpuAvailable) {
        mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
        mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
    }
    Serial.println(mpuAvailable ? F("[SENSOR] MPU6050 detected") : F("[SENSOR] MPU6050 unavailable"));
    Serial.printf("[SENSOR] Temperature probes: GPIO4=%u, GPIO13=%u\n",
                  sensor1.getDeviceCount(), sensor2.getDeviceCount());
}

static void pollSolarSensors() {
    // OneWire scratchpad reads and I2C traffic must stay away from radio jobs.
    if ((LMIC.opmode & OP_TXRXPEND) || os_queryTimeCriticalJobs(ms2osticks(100))) return;
    const uint32_t now = millis();
    if (!conversionPending) {
        if (solar.sampled && uint32_t(now - conversionStartedAt) < SENSOR_INTERVAL_MS) return;
        if (probe1Powered) sensor1.requestTemperatures();
        if (probe2Powered) sensor2.requestTemperatures();
        conversionStartedAt = millis();
        conversionPending = true;
        return;
    }
    if (uint32_t(now - conversionStartedAt) < CONVERSION_MS) return;
    conversionPending = false;
    solar.temp1 = probe1Powered ? sensor1.getTempCByIndex(0) : NAN;
    solar.temp2 = probe2Powered ? sensor2.getTempCByIndex(0) : NAN;
    solar.angleX = solar.angleY = NAN;
    if (mpuAvailable && i2cAddressResponds(MPU_ADDRESS)) {
        sensors_event_t accel = {}, gyro = {}, temp = {};
        if (mpu.getEvent(&accel, &gyro, &temp)) {
            solar.setAcceleration(accel.acceleration.x, accel.acceleration.y, accel.acceleration.z);
        }
    }
    solar.sampledAt = millis();
    solar.sampled = true;
    Serial.printf("[SENSOR] T1=%.2f C T2=%.2f C X=%.1f deg Y=%.1f deg valid=0x%02X\n",
                  solar.temp1, solar.temp2, solar.angleX, solar.angleY, solar.validMask(solar.sampledAt));
#if ENABLE_OLED
    displayDirty = true;
#endif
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
#if ENABLE_OLED
    displayDirty = true;
#endif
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
// DevEUI, and the OLED shows the same four, so an installer standing in front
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

#if ENABLE_OLED
static void renderProvisioningScreen(const char* note) {
    if (!oledReady) return;
    display.clearDisplay();
    display.setTextSize(1);
    display.setTextColor(SSD1306_WHITE);

    display.setCursor(0, 0);
    display.println(F("SETUP - NAME ME"));
    display.drawFastHLine(0, 10, OLED_WIDTH, SSD1306_WHITE);

    display.setCursor(0, 14);
    display.print(F("WiFi "));
    display.println(apSsid);

    display.setCursor(0, 24);
    display.print(F("Pass "));
    display.println(apPassword);

    display.setCursor(0, 34);
    display.println(F("Open 192.168.4.1"));

    display.drawFastHLine(0, 45, OLED_WIDTH, SSD1306_WHITE);
    display.setCursor(0, 49);
    display.println(note);
    display.display();
}
#endif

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

static const char PROVISION_PAGE[] PROGMEM = R"rawliteral(
<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Name this device</title><style>
body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0}
h1{font-size:20px;margin:0 0 4px}p{color:#94a3b8;font-size:14px;margin:0 0 20px}
label{display:block;font-size:13px;margin-bottom:6px;color:#cbd5e1}
input{width:100%;box-sizing:border-box;padding:14px;font-size:17px;border-radius:8px;
border:1px solid #334155;background:#1e293b;color:#f1f5f9}
button{width:100%;margin-top:16px;padding:16px;font-size:17px;font-weight:600;
border:0;border-radius:8px;background:#2563eb;color:#fff}
button:disabled{background:#475569}
.eui{margin-top:20px;font-size:12px;color:#64748b}
.err{color:#f87171;font-size:13px;margin-top:8px;min-height:18px}
</style></head><body>
<h1>Name this device</h1>
<p>It will not join the network until you confirm.</p>
<form method="POST" action="/save" onsubmit="return check()">
<label for="n">Nickname</label>
<input id="n" name="nickname" autocomplete="off" autocapitalize="none"
       maxlength="48" placeholder="solar_roof_01" required>
<div class="err" id="e"></div>
<button type="submit" id="b">Confirm</button>
</form>
<div class="eui">Device __EUI__</div>
<script>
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

static void handleProvisionRoot() {
    String page = FPSTR(PROVISION_PAGE);
    char eui[17];
    for (int i = 0; i < 8; i++) snprintf(&eui[i * 2], 3, "%02X", DEVEUI[7 - i]);
    page.replace("__EUI__", eui);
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

    saveNickname(value);

    String done = String(
        "<meta name=viewport content='width=device-width,initial-scale=1'>"
        "<body style='font-family:system-ui;padding:24px;background:#0f172a;color:#e2e8f0'>"
        "<h2 style='color:#4ade80'>Saved</h2><p>This device is now named<br><b>");
    done += value;
    done += "</b></p><p style='color:#94a3b8'>Wi-Fi is shutting down and the "
            "device is joining the network. You can disconnect.</p></body>";
    provisioningServer.send(200, "text/html", done);

    // Give the phone time to actually receive the page before the radio goes
    // away. Deliberately not client().flush(): on this core that discards the
    // receive buffer rather than waiting for the response to be sent, which is
    // the opposite of what is needed here.
    delay(1200);
    provisioningComplete = true;
}

// Blocks until the board has been named. That is the point: an unnamed board
// must not reach the network.
void runProvisioningPortal() {
    buildAccessPointCredentials();

    Serial.println(F("[SETUP] No nickname stored. Starting provisioning portal."));
    Serial.print(F("[SETUP] SSID: "));
    Serial.print(apSsid);
    Serial.print(F("  Password: "));
    Serial.println(apPassword);
    Serial.println(F("[SETUP] Connect, then open http://192.168.4.1"));

    WiFi.mode(WIFI_AP);
    WiFi.softAP(apSsid, apPassword);
    delay(300);

#if ENABLE_OLED
    renderProvisioningScreen("Waiting...");
#endif

    provisioningServer.on("/", HTTP_GET, handleProvisionRoot);
    provisioningServer.on("/save", HTTP_POST, handleProvisionSave);
    // Phones probe these to decide whether a network has internet. Answering
    // with the form is what makes the page pop up on its own.
    provisioningServer.onNotFound(handleProvisionRoot);
    provisioningServer.begin();

    unsigned long lastScreen = 0;
    while (!provisioningComplete) {
        provisioningServer.handleClient();
        // Serial remains available throughout, so a bench operator can still
        // type "nick <name>" instead of using the portal.
        pollSerialConsole();
        if (strlen(nickname)) break;

        if (millis() - lastScreen > 2000) {
            lastScreen = millis();
#if ENABLE_OLED
            char note[22];
            snprintf(note, sizeof(note), "%u client%s",
                     WiFi.softAPgetStationNum(),
                     WiFi.softAPgetStationNum() == 1 ? "" : "s");
            renderProvisioningScreen(note);
#endif
        }
        delay(10);
    }

    provisioningServer.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_OFF);
    Serial.print(F("[SETUP] Named '"));
    Serial.print(nickname);
    Serial.println(F("'. Wi-Fi off, joining LoRaWAN."));

#if ENABLE_OLED
    if (oledReady) {
        display.clearDisplay();
        display.setCursor(0, 0);
        display.println(F("SAVED"));
        display.drawFastHLine(0, 10, OLED_WIDTH, SSD1306_WHITE);
        display.setCursor(0, 16);
        display.println(nickname);
        display.setCursor(0, 40);
        display.println(F("WiFi off."));
        display.println(F("Joining LoRaWAN..."));
        display.display();
    }
#endif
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

    Serial.printf("[BOOT] Press RST within %lu seconds to rename.\n",
                  static_cast<unsigned long>(RESET_WINDOW_MS / 1000));

#if ENABLE_OLED
    if (oledReady) {
        display.clearDisplay();
        display.setCursor(0, 0);
        display.println(F("SBMS LoRaWAN Node"));
        display.setCursor(0, 24);
        display.println(F("Press RST within 3s"));
        display.println(F("to rename."));
        display.display();
    }
#endif

    delay(RESET_WINDOW_MS);
    if (resetPreferences.putBool("rename_pending", false) != 1) {
        Serial.println(F("[ERROR] Cannot clear reset-window marker."));
    }
    resetPreferences.end();
    return false;
}

#if ENABLE_OLED
// EU868 maps DR0..DR5 onto SF12..SF7.
static uint8_t currentSpreadingFactor() {
    uint8_t dr = LMIC.datarate;
    return (dr <= 5) ? (12 - dr) : 0;
}

// Redraw the status screen. Called only from loop(), never from an LMIC
// callback: pushing the 1 KB framebuffer over I2C takes long enough that doing
// it inside a callback risks missing an RX window.
static void renderDisplay() {
    if (!oledReady) return;

    display.clearDisplay();
    display.setTextSize(1);
    display.setTextColor(SSD1306_WHITE);

    if (observerJoined && downlinkObserver.count && observerPage > 0) {
        display.setTextWrap(false);
        display.setCursor(0, 0);
        display.print(F("DOWNLINK / CLASS A"));
        display.drawFastHLine(0, 9, OLED_WIDTH, SSD1306_WHITE);
        {
            char line[DownlinkObserver::Columns + 1];
            display.setCursor(0, 12);
            snprintf(line, sizeof(line), "#%lu Port:%u", (unsigned long)downlinkObserver.count,
                     downlinkObserver.port);
            display.print(line);
            const size_t messagePage = observerPage - 1;
            const bool textPage = messagePage < downlinkObserver.textPages();
            const size_t page = textPage ? messagePage : messagePage - downlinkObserver.textPages();
            display.setCursor(0, 22);
            snprintf(line, sizeof(line), "%uB %s %u/%u", (unsigned)downlinkObserver.length,
                     textPage ? "TEXT" : "HEX", (unsigned)page + 1,
                     (unsigned)(textPage ? downlinkObserver.textPages() : downlinkObserver.hexPages()));
            display.print(line);
            for (size_t row = 0; row < DownlinkObserver::Rows; ++row) {
                downlinkObserver.formatRow(messagePage, row, line);
                display.setCursor(0, 32 + row * 8);
                display.print(line);
            }
        }
        display.display();
        display.setTextWrap(true);
        return;
    }

    display.setTextWrap(false);
    display.setCursor(0, 0);
    display.print(strlen(nickname) ? nickname : "SOLAR MONITORING");
    display.drawFastHLine(0, 10, OLED_WIDTH, SSD1306_WHITE);
    if (!observerJoined) {
        display.setCursor(0, 14);
        display.print(F("EUI "));
        display.print(devEuiText);
        display.setCursor(0, 24);
        display.print(joinState);
        display.setCursor(0, 36);
        display.print(F("Waiting for LoRaWAN"));
        display.setCursor(0, 48);
        display.print(F("Serial: 115200 baud"));
    } else {
        const uint8_t mask = solar.validMask(millis());
        display.setCursor(0, 13);
        display.print(F("Temp 1: "));
        if (mask & 1) { display.print(solar.temp1, 1); display.print(F(" C")); }
        else display.print(F("ERROR"));
        display.setCursor(0, 23);
        display.print(F("Temp 2: "));
        if (mask & 2) { display.print(solar.temp2, 1); display.print(F(" C")); }
        else display.print(F("ERROR"));
        display.setCursor(0, 33);
        display.print(F("Tilt X: "));
        if (mask & 4) { display.print(solar.angleX, 1); display.print(F(" deg")); }
        else display.print(F("ERROR"));
        display.setCursor(0, 43);
        display.print(F("Tilt Y: "));
        if (mask & 4) { display.print(solar.angleY, 1); display.print(F(" deg")); }
        else display.print(F("ERROR"));
        display.setCursor(0, 56);
        display.print(F("TX ")); display.print(uplinkCount);
        display.print(F(" RX ")); display.print(downlinkObserver.count);
        display.print(F(" SF")); display.print(currentSpreadingFactor());
    }
    display.display();
    display.setTextWrap(true);
}
#endif

void do_send(osjob_t* j) {
    if (LMIC.opmode & OP_TXRXPEND) {
        Serial.println(F("[LMIC] OP_TXRXPEND, not sending now"));
        return;
    }

    // The nickname goes out as its own uplink on its own port. It carries no
    // sensor data, and the cloud handles it before profile validation, so it
    // never displaces a reading. One data uplink is skipped in its favour;
    // the next one follows on the normal schedule.
    if (nicknameUplinkPending && strlen(nickname)) {
        nicknameUplinkPending = false;
        LMIC_setTxData2(LORA_PORT_NICKNAME, (uint8_t*)nickname,
                        strlen(nickname), 0);
        Serial.print(F("[TX] Nickname uplink on port "));
        Serial.print(LORA_PORT_NICKNAME);
        Serial.print(F(": "));
        Serial.println(nickname);
        return;
    }

    // Use the latest completed conversion; never wait for sensors in a radio job.
    solar.encode(lpp, millis());
#if ENABLE_OLED
    lastPayloadLen = lpp.getSize();
    displayDirty = true;
#endif
    Serial.printf("[TX] Solar valid=0x%02X | %u bytes\n",
                  solar.validMask(millis()), (unsigned)lpp.getSize());

    LMIC_setTxData2(LORA_PORT_DATA, lpp.getBuffer(), lpp.getSize(), 0);
}

void onEvent (ev_t ev) {
    Serial.print(F("[LMIC Event] "));
    Serial.print(os_getTime());
    Serial.print(F(": "));
    switch(ev) {
        case EV_JOINING:
            Serial.println(F("EV_JOINING (Sending OTAA Join Request over LoRa...)"));
#if ENABLE_OLED
            observerJoined = false;
            joinState = "JOINING";
            displayDirty = true;
#endif
            break;
        case EV_JOINED:
            Serial.println(F("EV_JOINED! Device is connected to LoRaWAN Gateway!"));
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
#if ENABLE_OLED
            observerJoined = true;
            joinState = "JOINED";
            displayDirty = true;
#endif
            break;
        case EV_JOIN_FAILED:
            Serial.println(F("EV_JOIN_FAILED. New node? Open discovery and accept it in the web portal. Also check credentials / gateway signal."));
#if ENABLE_OLED
            joinState = "JOIN FAIL";
            displayDirty = true;
#endif
            break;
        case EV_JOIN_TXCOMPLETE:
            // No response cannot distinguish pending approval from RF loss or
            // incorrect credentials. Let LMIC keep its normal join retry timing.
            Serial.println(F("EV_JOIN_TXCOMPLETE: no JoinAccept yet. New node? Accept it in the web portal. OTAA retries continue."));
#if ENABLE_OLED
            joinState = "WAITING JOIN";
            displayDirty = true;
#endif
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
#if ENABLE_OLED
            uplinkCount++;
            joinState = "ONLINE";
            displayDirty = true;
#endif
            scheduleNextUplink();
            break;
        case EV_RESET:
            Serial.println(F("EV_RESET"));
#if ENABLE_OLED
            observerJoined = false;
            displayDirty = true;
#endif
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
    delay(1000);
    Serial.println(F("\n======================================================="));
    Serial.println(F("  Smart Building Management System - LoRaWAN Node"));
    Serial.println(F("======================================================="));

    // Initialize I2C even with the OLED disabled; the sensor needs this bus.
    // display.begin() below must not reinitialize it.
    Wire.begin(SBMS_I2C_SDA, SBMS_I2C_SCL);
    Wire.setTimeOut(50);
#if ENABLE_OLED
    // Bring the screen up before anything else can fail, so a fatal error in
    // setup() is visible without a serial cable attached.
    oledReady = display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDRESS,
                              /*reset=*/true, /*periphBegin=*/false);
    if (!oledReady) {
        Serial.println(F("[WARN] SSD1306 not found; continuing without the display."));
    } else {
        display.clearDisplay();
        display.setTextSize(1);
        display.setTextColor(SSD1306_WHITE);
        display.setCursor(0, 0);
        display.println(F("SBMS LoRaWAN Node"));
        display.println();
        display.println(F("Starting up..."));
        display.display();
    }
#endif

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
    loadNickname();
    if (strlen(nickname) && renameRequested()) {
        Serial.println(F("[SETUP] Startup reset detected: forgetting nickname."));
        saveNickname("-");
    }

    // An unnamed board stops here. It does not join, so it never reaches the
    // cloud as an anonymous device and never consumes an enrollment slot --
    // naming it is what commissions it.
    if (!strlen(nickname)) {
        runProvisioningPortal();
    }

    // Probe sensors after the reset window and naming portal so slow or
    // missing hardware cannot postpone the rename prompt.
    scanI2CBus();
    initSolarSensors();

    WiFi.mode(WIFI_OFF);
    Serial.println(F("[INFO] Wi-Fi & Bluetooth off (Pure LoRa Mode)"));

    // Initialize the radio bus explicitly. The TTGO LoRa32 does not use the
    // ESP32 default VSPI MISO/MOSI mapping.
    SPI.begin(SBMS_LORA_SCK, SBMS_LORA_MISO, SBMS_LORA_MOSI, SBMS_LORA_NSS);

    // Initialize LMIC with the verified pin table and stop cleanly if the
    // SX1276 cannot be initialized.
    if (!os_init_ex((const void*)&lmic_pins)) {
        Serial.println(F("[FATAL] SX1276 initialization failed. Check board revision and LoRa pins."));
#if ENABLE_OLED
        if (oledReady) {
            display.clearDisplay();
            display.setCursor(0, 0);
            display.println(F("LoRa INIT FAILED"));
            display.println();
            display.println(F("Check board revision"));
            display.println(F("and SX1276 pins."));
            display.display();
        }
#endif
        while (true) {
            delay(1000);
        }
    }
    LMIC_reset();

    // Optional: Relax clock tolerance for ESP32 internal RC oscillator
    LMIC_setClockError(MAX_CLOCK_ERROR * 10 / 100);

    // Start OTAA Join and initial transmission
    Serial.println(F("[INFO] Starting LoRaWAN transmission..."));
    do_send(&sendjob);
}

void loop() {
    os_runloop_once();
    applyObservedConfiguration();
    pollSolarSensors();
    pollSerialConsole();
    logObservedDownlink();

#if ENABLE_OLED
    if (observerJoined && downlinkObserver.count && (millis() - lastObserverPageAt) >= 4000) {
        observerPage = (observerPage + 1) % (downlinkObserver.pageCount() + 1);
        lastObserverPageAt = millis();
        displayDirty = true;
    }
    // Refresh at most every 250 ms, and never while a transmission or receive
    // window is pending -- os_runloop_once() has to be serviced promptly, and
    // the I2C framebuffer push is comparatively slow.
    static unsigned long lastRender = 0;
    if (displayDirty && !(LMIC.opmode & OP_TXRXPEND)
        && (millis() - lastRender) > 250) {
        lastRender = millis();
        displayDirty = false;
        renderDisplay();
    }
#endif
}
