// Seeed nRF52 Boards (non-mbed), XIAO nRF52840 / Sense.
// Authenticated B2 RSSI tracker; no environmental readings or GATT connection.
#include <Arduino.h>
#include <Adafruit_TinyUSB.h>
#include <bluefruit.h>
#include <Adafruit_LittleFS.h>
#include <InternalFileSystem.h>
#include <Adafruit_nRFCrypto.h>
#include <nrf_cc310/include/crys_hmac.h>
#include "ble_network_key.h"

using namespace Adafruit_LittleFS_Namespace;
constexpr uint32_t SampleMs = 1000;
constexpr int8_t ReferenceRssi = -59; // Calibrate measured RSSI at one meter.
constexpr uint64_t MaxCounter = 0xFFFFFFFFFFFFULL;
constexpr uint64_t Block = 4096;
static uint64_t counter = 0, ceiling = 0;
static uint8_t identity[6];
static uint32_t lastSample = 0;
static const char* CounterPath = "/sbms-tracker-counter";

static void fail(const char* message) {
    Serial.println(message);
    Bluefruit.Advertising.stop();
    while (true) delay(1000);
}

// Atomically rename a closed, verified reservation BEFORE using its counters.
// On reset, skip the unused part of the last block. Never restore old flash.
static bool reserve() {
    if (ceiling > MaxCounter - Block) return false;
    const uint64_t nextCeiling = ceiling + Block;
    uint64_t record[2] = {nextCeiling, ~nextCeiling};
    File file(InternalFS);
    if (!file.open("/sbms-counter-tmp", FILE_O_WRITE)) return false;
    bool ok = file.truncate(0) && file.write(reinterpret_cast<uint8_t*>(record), sizeof(record)) == sizeof(record);
    file.close();
    uint64_t verify[2] = {};
    if (!file.open("/sbms-counter-tmp", FILE_O_READ)) return false;
    ok = ok && file.read(verify, sizeof(verify)) == sizeof(verify) && memcmp(record, verify, sizeof(record)) == 0;
    file.close();
    if (!ok || !InternalFS.rename("/sbms-counter-tmp", CounterPath)) return false;
    ceiling = nextCeiling;
    return true;
}

static void advertise() {
    if (counter >= ceiling && !reserve()) fail("Counter reservation failed; radio stopped.");
    uint8_t manufacturer[26] = {0xFF, 0xFF, 0xB2};
    uint8_t* frame = manufacturer + 2;
    memcpy(frame + 1, identity, 6);
    uint64_t sequence = counter++;
    for (int i = 12; i >= 7; --i) { frame[i] = sequence & 0xFF; sequence >>= 8; }
    frame[13] = uint8_t(ReferenceRssi);
    CRYS_HASH_Result_t digest;
    uint8_t key[32];
    memcpy(key, SBMS_BLE_KEY, sizeof(key));
    if (CRYS_HMAC(CRYS_HASH_SHA256_mode, key, sizeof(key), frame, 16, digest) != CRYS_OK)
        fail("HMAC failed; radio stopped.");
    memcpy(frame + 16, digest, 8);
    Bluefruit.Advertising.stop();
    Bluefruit.Advertising.clearData();
    if (!Bluefruit.Advertising.addFlags(BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE)
        || !Bluefruit.Advertising.addManufacturerData(manufacturer, sizeof(manufacturer))
        || !Bluefruit.Advertising.start(0)) fail("Advertising failed.");
}

void setup() {
    Serial.begin(115200); // Runs on battery without waiting for USB.
    if (!Bluefruit.begin(0, 0)) fail("BLE initialization failed.");
    if (!nRFCrypto.begin() || !InternalFS.begin()) fail("Crypto/storage initialization failed.");
    const uint32_t lo = NRF_FICR->DEVICEID[0], hi = NRF_FICR->DEVICEID[1];
    for (int i = 0; i < 4; ++i) identity[i] = uint8_t(lo >> (24 - 8*i));
    identity[4] = uint8_t(hi >> 8); identity[5] = uint8_t(hi);
    Serial.print("Tracker ID: ");
    for (uint8_t b : identity) { if (b < 16) Serial.print('0'); Serial.print(b, HEX); }
    Serial.println();
    File file(InternalFS);
    if (InternalFS.exists(CounterPath)) {
        uint64_t record[2] = {};
        if (!file.open(CounterPath, FILE_O_READ)) fail("Cannot open counter.");
        const bool ok = file.size() == sizeof(record) && file.read(record, sizeof(record)) == sizeof(record);
        file.close();
        if (!ok || record[1] != ~record[0] || record[0] > MaxCounter) fail("Invalid counter; radio stopped.");
        counter = ceiling = record[0];
    }
    if (!reserve()) fail("Cannot reserve counter block.");
    Bluefruit.setTxPower(0);
    Bluefruit.Advertising.setType(BLE_GAP_ADV_TYPE_NONCONNECTABLE_NONSCANNABLE_UNDIRECTED);
    Bluefruit.Advertising.setInterval(160, 160); // 100 ms, eleven-ish repeats per sample.
    advertise();
    lastSample = millis();
}

void loop() {
    if (uint32_t(millis() - lastSample) >= SampleMs) { advertise(); lastSample = millis(); }
    delay(10);
}
