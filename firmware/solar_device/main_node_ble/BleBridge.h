#pragma once
/* BLE environment advertisements -> LoRaWAN Class A, TTGO LoRa32 V2.1.
 * NimBLE-Arduino 2.5.x; MCCI LMIC EU868/SX1276. OLED status + Wi-Fi setup.
 * One latest sample per sensor, max 32 sensors, one uplink per configured
 * interval (default 60s). LMIC retains normal duty-cycle enforcement/ADR.
 */
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <Wire.h>
#include <SPI.h>
#include <esp_mac.h>
#include <lmic.h>
#include <hal/hal.h>
#include <Adafruit_SSD1306.h>
#include "BleScreen.h"
#include "BleSetup.h"
#include "BleAuth.h"
#include "SendRateConfig.h"
#include "lorawan_credentials.h"

#if !defined(CFG_eu868) || !defined(CFG_sx1276_radio)
#error "Configure LMIC for EU868 and SX1276."
#endif

using OtaaCredentials = BleSetup::Credentials;
static OtaaCredentials credentials = {{SBMS_JOIN_EUI_LSB_BYTES}, {SBMS_APP_KEY_BYTES}, {}};
static const uint8_t euiMask[] = {SBMS_DEV_EUI_XOR_LSB_BYTES};
static uint8_t (&devEui)[8] = credentials.devEui;
void os_getArtEui(u1_t* out) { memcpy(out, credentials.joinEui, 8); }
void os_getDevEui(u1_t* out) { memcpy(out, devEui, 8); }
void os_getDevKey(u1_t* out) { memcpy(out, credentials.appKey, 16); }
const lmic_pinmap lmic_pins = {.nss=18,.rxtx=LMIC_UNUSED_PIN,.rst=23,.dio={26,33,32}};

static BleRelay::Queue samples;
static portMUX_TYPE sampleLock = portMUX_INITIALIZER_UNLOCKED;
static NimBLEScan* scanner = nullptr;
static osjob_t sendJob;
static bool joined = false, txActive = false, scheduled = false, nicknamePending = true;
static uint32_t nextSendAt = 0, intervalSeconds = 60;
static uint16_t sinceNickname = 0;
static char nickname[49] = "";
static size_t sendingSlot = BleRelay::Slots;
static uint64_t sendingSequence = 0;
static bool localTelemetryDue = true;
static uint8_t pendingConfig[6];
static bool configPending = false;
static BleSetup::Portal setupPortal(true);
static Adafruit_SSD1306 display(128, 64, &Wire, -1);
static bool oledReady = false;
static char devEuiText[17] = "";
static const char* radioState = "STARTING";
static uint32_t completedTransmissions = 0;
static BleControl::Queue commands;
static NimBLEAdvertising* controlAdvertiser = nullptr;
static uint8_t pendingControl[BleControl::MaxCommand], pendingAck[BleControl::FrameSize];
static size_t pendingControlLength = 0, sendingControl = BleControl::Slots;
static bool controlAckPending = false, controlSavePending = false;
static uint64_t sendingControlSequence = 0;

static bool saveCommands(const BleControl::Queue& value) {
    Preferences prefs;
    if (!prefs.begin("sbms_control",false)) return false;
    const bool saved=prefs.putBytes("queue",&value,sizeof(value))==sizeof(value);
    prefs.end();return saved;
}
static void loadCommands() {
    Preferences prefs;if (!prefs.begin("sbms_control",true)) return;
    BleControl::Queue stored;
    const bool found=prefs.getBytesLength("queue")==sizeof(stored)
        && prefs.getBytes("queue",&stored,sizeof(stored))==sizeof(stored);
    prefs.end();
    if (!found || stored.magic!=commands.magic) return;
    for (const auto& entry:stored.entries) if (entry.length) {
        if (entry.length>BleControl::MaxCommand || !BleRelay::controlAuthenticated(entry.command,entry.length)
            || (entry.acknowledged && (!BleRelay::controlAuthenticated(entry.ack,BleControl::FrameSize)
                || !BleControl::ackMatches(entry.command,entry.length,entry.ack)))) return;
    }
    commands=stored;
    for(auto& entry:commands.entries)entry.part=0;
    commands.cursor=0;
}
static void processControl() {
    if (os_queryTimeCriticalJobs(sec2osticks(2))) return;
    if (pendingControlLength) {
        BleControl::Queue candidate=commands;
        if (BleRelay::controlAuthenticated(pendingControl,pendingControlLength)
            && candidate.accept(pendingControl,pendingControlLength) && saveCommands(candidate)) {
            commands=candidate;Serial.println(F("[BLE CONTROL] Command stored; waiting for sensor."));
        } else Serial.println(F("[BLE CONTROL] Command rejected or queue storage unavailable; retry from platform."));
        pendingControlLength=0;
    }
    uint8_t ack[BleControl::FrameSize];bool received=false;
    portENTER_CRITICAL(&sampleLock);
    if (controlAckPending) {memcpy(ack,pendingAck,sizeof(ack));controlAckPending=false;received=true;}
    portEXIT_CRITICAL(&sampleLock);
    if (received) {
        BleControl::Queue candidate=commands;
        if (candidate.acknowledge(ack) && saveCommands(candidate)) {
            commands=candidate;Serial.println(F("[BLE CONTROL] Sensor applied command; acknowledgement queued."));
        }
    }
    if (controlSavePending && saveCommands(commands)) controlSavePending=false;
    static uint32_t lastBroadcast=0;
    if (!controlAdvertiser || uint32_t(millis()-lastBroadcast)<250) return;
    lastBroadcast=millis();
    uint8_t manufacturer[BleControl::FrameSize+2]={0xFF,0xFF};
    controlAdvertiser->stop();
    if (!commands.nextBroadcast(manufacturer+2) || !BleRelay::signBytes(manufacturer+2,BleControl::BodySize)) return;
    NimBLEAdvertisementData data;data.setFlags(0x06);data.setManufacturerData(manufacturer,sizeof(manufacturer));
    if (controlAdvertiser->setAdvertisementData(data)) controlAdvertiser->start();
}

static void showGatewayMessage(const char* message) {
    if (!oledReady) return;
    BleScreen::Page page;
    page.title = "BLE GATEWAY";
    snprintf(page.rows[0], 22, "%.21s", message);
    snprintf(page.rows[1], 22, "EUI %.16s", devEuiText);
    BleScreen::draw(display, page);
}

static void showGatewaySetup(const char* ssid, const char* password) {
    if (oledReady) BleScreen::draw(display, BleScreen::setup(true, devEuiText, ssid, password));
}

static void refreshGatewayScreen(bool force = false) {
    if (!oledReady) return;
    const uint32_t now = millis();
    static uint32_t lastDrawAt = 0;
    if (!force && (uint32_t(now - lastDrawAt) < 1000 || (LMIC.opmode & OP_TXRXPEND)
                   || os_queryTimeCriticalJobs(sec2osticks(2)))) return;
    BleScreen::Reception rx;
    portENTER_CRITICAL(&sampleLock);
    rx = BleScreen::reception(samples, now);
    portEXIT_CRITICAL(&sampleLock);
    unsigned wired = 0;
    char readings[2][11];
    for (unsigned i = 0; i < 2; ++i) {
        const char* status = probes[i].status(now);
        if (status) snprintf(readings[i], sizeof(readings[i]), "%s", status);
        else {
            ++wired;
            snprintf(readings[i], sizeof(readings[i]), "%.1f C", probes[i].value);
        }
    }
    const auto page = BleScreen::gateway(nickname, radioState, scanner && scanner->isScanning(),
                                         rx, wired, readings[0], readings[1]);
    BleScreen::draw(display, page);
    lastDrawAt = now;
}

class SensorScan : public NimBLEScanCallbacks {
    void onResult(const NimBLEAdvertisedDevice* device) override {
        const std::string data = device->getManufacturerData();
        if (data.size() != BleRelay::FrameSize + 2 || uint8_t(data[0]) != 0xFF || uint8_t(data[1]) != 0xFF) return;
        const auto* frame = reinterpret_cast<const uint8_t*>(data.data() + 2);
        if (frame[0]==BleControl::IntervalAck || frame[0]==BleControl::MessageAck) {
            if (!BleRelay::controlAuthenticated(frame,BleControl::FrameSize)) return;
            portENTER_CRITICAL(&sampleLock);
            memcpy(pendingAck,frame,BleControl::FrameSize);controlAckPending=true;
            portEXIT_CRITICAL(&sampleLock);
            return;
        }
        if (!BleRelay::authenticated(frame, BleRelay::FrameSize)) return;
        portENTER_CRITICAL(&sampleLock);
        samples.ingest(frame, BleRelay::FrameSize, device->getRSSI(), millis());
        portEXIT_CRITICAL(&sampleLock);
    }
};
static SensorScan scanCallbacks;

static void scheduleSend() { scheduled = true; nextSendAt = millis() + intervalSeconds * 1000UL; }

static void sendPacket(osjob_t*) {
    if (!LMIC_queryTxReady()) {
        os_setTimedCallback(&sendJob, os_getTime() + sec2osticks(1), sendPacket);
        return;
    }
    if (scanner) scanner->stop();
    if (controlAdvertiser) controlAdvertiser->stop();
    txActive = true;
    sendingSlot = BleRelay::Slots;
    sendingControl = BleControl::Slots;
    uint8_t payload[BleRelay::RelaySize] = {BleRelay::Version};
    size_t length = 1;
    uint8_t port = BleRelay::HeartbeatPort;
    const bool hasAck=commands.nextAck(payload,sendingControl);
    bool namePacket = nicknamePending && !hasAck;
    if (hasAck) {
        port=BleControl::AckPort;length=BleControl::FrameSize;
        sendingControlSequence=BleControl::sequence(payload);
    } else if (namePacket) {
        port = 10;
    } else {
        bool local = localTelemetryDue && solarSensorPacket(payload, length, port);
        if (!local) {
            portENTER_CRITICAL(&sampleLock);
            const bool found = samples.next(payload, sendingSlot, millis());
            portEXIT_CRITICAL(&sampleLock);
            if (found) {
                port = BleRelay::DataPort; length = sizeof(payload);
                sendingSequence = BleRelay::sequence(payload);
            } else local = solarSensorPacket(payload, length, port);
        }
        // Alternate local and child telemetry so neither starves the other.
        localTelemetryDue = !local;
    }
    const int result = namePacket
        ? LMIC_setTxData2(port, reinterpret_cast<uint8_t*>(nickname), strlen(nickname), 0)
        : LMIC_setTxData2(port, payload, length, 0);
    if (result != LMIC_ERROR_SUCCESS) {
        txActive = false;
        sendingSlot = BleRelay::Slots;
        scheduleSend();
        Serial.println(F("[TX] Queue rejected; sample retained for retry."));
    } else if (namePacket) nicknamePending = false;
    else if (port == 1) Serial.printf("[TX] Wired temperatures queued on FPort 1 (%u channels)\n", unsigned(length / 4));
}

void onEvent(ev_t event) {
    switch (event) {
        case EV_JOINED:
            joined = true;
            radioState = "JOINED";
            LMIC_setLinkCheckMode(0);
            LMIC_setAdrMode(1);
            Serial.println(F("[LORA] Joined; approve this device as an intermediate bridge in SBMS."));
            break;
        case EV_TXCOMPLETE:
            ++completedTransmissions;
            radioState = "JOINED";
            portENTER_CRITICAL(&sampleLock);
            samples.sent(sendingSlot, sendingSequence);
            portEXIT_CRITICAL(&sampleLock);
            sendingSlot = BleRelay::Slots;
            if (sendingControl<BleControl::Slots) {
                commands.sent(sendingControl,sendingControlSequence);controlSavePending=true;
            }
            sendingControl=BleControl::Slots;
            txActive = false;
            if ((LMIC.txrxFlags & TXRX_PORT) && LMIC.dataBeg > 0 && LMIC.dataLen == sizeof(pendingConfig)
                && size_t(LMIC.dataBeg) + LMIC.dataLen <= sizeof(LMIC.frame)
                && LMIC.frame[LMIC.dataBeg - 1] == SendRateConfig::Port) {
                memcpy(pendingConfig, LMIC.frame + LMIC.dataBeg, sizeof(pendingConfig));
                configPending = true;
            }
            if ((LMIC.txrxFlags & TXRX_PORT) && LMIC.dataBeg>0
                && LMIC.dataLen>=22 && LMIC.dataLen<=BleControl::MaxCommand
                && size_t(LMIC.dataBeg)+LMIC.dataLen<=sizeof(LMIC.frame)
                && LMIC.frame[LMIC.dataBeg-1]==BleControl::DownlinkPort) {
                memcpy(pendingControl,LMIC.frame+LMIC.dataBeg,LMIC.dataLen);
                pendingControlLength=LMIC.dataLen;
            }
            if (++sinceNickname >= 60) { sinceNickname = 0; nicknamePending = true; }
            scheduleSend();
            break;
        case EV_TXCANCELED:
            radioState = "TX RETRY";
            txActive = false;
            sendingSlot = BleRelay::Slots;
            nicknamePending = true;
            scheduleSend();
            break;
        case EV_JOINING:
            joined = false;
            radioState = "JOINING";
            Serial.println(F("[LORA] Joining; accept the join in SBMS discovery."));
            break;
        case EV_JOIN_FAILED:
            radioState = "JOIN FAILED";
            break;
        case EV_JOIN_TXCOMPLETE:
            radioState = "JOIN RETRY";
            break;
        case EV_TXSTART:
            radioState = joined ? "TX / RX" : "JOINING";
            break;
        default: break;
    }
}

static void serialConsole() {
    static String line;
    while (Serial.available()) {
        const char c = Serial.read();
        if (c == '\r') continue;
        if (c != '\n') { if (line.length() < 80) line += c; continue; }
        line.trim();
        if (line.startsWith("nick ")) {
            String value = line.substring(5); value.trim();
            bool valid = value.length() > 0 && value.length() <= 48;
            for (size_t i = 0; i < value.length(); ++i) {
                const char v = value[i];
                valid &= isalnum(static_cast<unsigned char>(v)) || v == ' ' || v == '_' || v == '.' || v == '-' || v == '/' || v == '#';
            }
            if (valid) {
                Preferences prefs;
                if (prefs.begin("sbms", false)) {
                    if (prefs.putString("nick", value) == value.length()) {
                        value.toCharArray(nickname, sizeof(nickname)); nicknamePending = true;
                    }
                    prefs.end();
                }
            }
        }
        Serial.printf("[NAME] %s (set with: nick <name>)\n", nickname);
        line = "";
    }
}

void setup() {
    Serial.begin(115200);
    Wire.begin(21,22); Wire.setTimeOut(50);
    Wire.beginTransmission(0x3C);
    oledReady = Wire.endTransmission() == 0
        && display.begin(SSD1306_SWITCHCAPVCC, 0x3C, true, false);
    if (!oledReady) Serial.println(F("[OLED] Unavailable; continuing with Serial and Wi-Fi setup."));
    showGatewayMessage("Starting hardware...");
    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK) {
        Serial.println(F("MAC unavailable")); showGatewayMessage("MAC unavailable"); while (true) delay(1000);
    }
    uint8_t derived[] = {mac[5],mac[4],mac[3],0xFE,0xFF,mac[2],mac[1],mac[0]};
    for (size_t i=0;i<8;++i) devEui[i] = derived[i] ^ euiMask[i];
    setupPortal.credentials = credentials;
    setupPortal.load();
    credentials = setupPortal.credentials;
    setupPortal.name.toCharArray(nickname, sizeof(nickname));
    intervalSeconds = setupPortal.interval;
    for (int i = 0; i < 8; ++i) snprintf(devEuiText + i * 2, 3, "%02X", devEui[7 - i]);
    Serial.print(F("[EUI] ")); for (int i=7;i>=0;--i) Serial.printf("%02X",devEui[i]); Serial.println();
    if (!nickname[0]) snprintf(nickname,sizeof(nickname),"BLE Bridge %02X%02X",devEui[1],devEui[0]);
    setupPortal.name = nickname;
    setupPortal.identity = devEuiText;
    Serial.printf("[NAME] %s\n",nickname);
    showGatewayMessage("Double RST for setup");
    if (setupPortal.requested(false, solarStartupWindow)) {
        if (!setupPortal.run(showGatewaySetup)) {
            showGatewayMessage("Wi-Fi setup failed"); while (true) delay(1000);
        }
        ESP.restart();
        return;
    }
    WiFi.mode(WIFI_OFF);
    NimBLEDevice::init("");
    loadCommands();
    controlAdvertiser=NimBLEDevice::getAdvertising();
    controlAdvertiser->setConnectableMode(BLE_GAP_CONN_MODE_NON);
    controlAdvertiser->enableScanResponse(false);
    controlAdvertiser->setMinInterval(100);controlAdvertiser->setMaxInterval(100);
    scanner = NimBLEDevice::getScan();
    scanner->setScanCallbacks(&scanCallbacks,true);
    scanner->setActiveScan(false);
    scanner->setInterval(100); scanner->setWindow(80); scanner->setMaxResults(0);
    Serial.println(F("[DS18B20] Live sampling enabled"));
    SPI.begin(5,19,27,18);
    if (!os_init_ex(&lmic_pins)) {
        Serial.println(F("SX1276 initialization failed")); showGatewayMessage("LoRa radio failed"); while (true) delay(1000);
    }
    LMIC_reset();
    LMIC_setClockError(MAX_CLOCK_ERROR * 10 / 100);
    radioState = "JOINING";
    refreshGatewayScreen(true);
    sendPacket(&sendJob);
}

void loop() {
    os_runloop_once();
    if (LMIC.opmode & OP_TXRXPEND) return;
    if (!os_queryTimeCriticalJobs(sec2osticks(2))) solarSensorLoop();
    serialConsole();
    if (configPending) {
        configPending = false;
        uint32_t seconds;
        if (SendRateConfig::decode(SendRateConfig::Port,pendingConfig,sizeof(pendingConfig),seconds) && seconds != intervalSeconds) {
            Preferences prefs;
            if (prefs.begin("sbms",false)) {
                if (prefs.putUInt("bridge_interval",seconds) == sizeof(seconds)) { intervalSeconds=seconds; scheduleSend(); }
                prefs.end();
            }
        }
    }
    if (joined && !txActive && !scanner->isScanning()) scanner->start(0);
    if (joined && !txActive) processControl();
    if (scheduled && int32_t(millis()-nextSendAt) >= 0) {
        scheduled = false;
        sendPacket(&sendJob);
    }
    refreshGatewayScreen();
}
