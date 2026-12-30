#pragma once

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <esp_mac.h>
#include "BleAuth.h"
#include "PulseControl.h"

namespace CameraMeterBle {
static PulseControl control;
static std::mutex publishLock;
static constexpr uint8_t CompanyId[] = {0xFF, 0xFF};
static constexpr uint32_t MaxHundredths = 0xFFFFFFUL;
static uint8_t sensorIdentity[6] = {};
static uint64_t nextSequence = 0;
static uint64_t sequenceLimit = 0;
static NimBLEAdvertising* advertiser = nullptr;
static bool initialized = false;

inline bool parseHundredths(const char* text, uint32_t& value100) {
  if (!text || !*text) return false;
  uint64_t whole = 0;
  uint8_t fractional = 0;
  uint8_t fractionalDigits = 0;
  bool decimalPoint = false;
  bool hasDigit = false;

  for (const char* p = text; *p; ++p) {
    if (*p >= '0' && *p <= '9') {
      hasDigit = true;
      const uint8_t digit = uint8_t(*p - '0');
      if (!decimalPoint) {
        whole = whole * 10 + digit;
        if (whole > MaxHundredths / 100) return false;
      } else if (fractionalDigits < 2) {
        fractional = uint8_t(fractional * 10 + digit);
        ++fractionalDigits;
      } else {
        // Additional zeroes are harmless; reject precision that hundredths cannot keep.
        if (digit != 0) return false;
      }
    } else if (*p == '.' && !decimalPoint) {
      decimalPoint = true;
    } else {
      return false;
    }
  }

  if (!hasDigit) return false;
  if (fractionalDigits == 1) fractional *= 10;
  const uint64_t scaled = whole * 100 + fractional;
  if (scaled > MaxHundredths) return false;
  value100 = uint32_t(scaled);
  return true;
}

inline bool reserveSequence(uint64_t& sequence) {
  if (nextSequence >= sequenceLimit) {
    Preferences prefs;
    if (!prefs.begin("cam_meter", false)) return false;
    const uint64_t first = prefs.getULong64("seq_next", 0);
    if (first > BleRelay::MaxSequence - 256) {
      prefs.end();
      return false;
    }
    const uint64_t limit = first + 256;
    const bool saved = prefs.putULong64("seq_next", limit) == sizeof(uint64_t);
    prefs.end();
    if (!saved) return false;
    nextSequence = first;
    sequenceLimit = limit;
  }
  sequence = nextSequence++;
  return true;
}

inline bool begin() {
  if (initialized) return advertiser != nullptr;
  if (esp_read_mac(sensorIdentity, ESP_MAC_WIFI_STA) != ESP_OK) return false;

  NimBLEDevice::init("Meter_Camera_Node");
  advertiser = NimBLEDevice::getAdvertising();
  if (!advertiser) return false;
  advertiser->setConnectableMode(BLE_GAP_CONN_MODE_NON);
  NimBLEAdvertisementData scanResponse;
  scanResponse.setName("Meter_Camera_Node");
  advertiser->setScanResponseData(scanResponse);
  advertiser->enableScanResponse(true);
  advertiser->setMinInterval(160);
  advertiser->setMaxInterval(240);
  if (!control.begin(advertiser, sensorIdentity)) Serial.println("[Pulse] Control unavailable");
  initialized = true;
  return true;
}

inline bool publish(const char* reading, bool uncertain = false) {
  std::lock_guard<std::mutex> lock(publishLock);
  uint32_t value100;
  if (!parseHundredths(reading, value100) || !begin()) return false;

  uint64_t sequence;
  if (!reserveSequence(sequence)) return false;

  uint8_t manufacturer[BleRelay::FrameSize + sizeof(CompanyId)];
  memcpy(manufacturer, CompanyId, sizeof(CompanyId));
  BleRelay::meterBody(manufacturer + sizeof(CompanyId), sensorIdentity, sequence,
                      value100, uncertain ? BleRelay::MeterCandidateVersion : BleRelay::MeterVersion);
  if (!BleRelay::sign(manufacturer + sizeof(CompanyId))) return false;

  if (!control.publish(manufacturer + sizeof(CompanyId))) return false;

  Serial.printf(uncertain ? "[BLE METER?] Advertising candidate %.2f (sequence %llu)\n"
                          : "[BLE METER] Advertising %.2f (sequence %llu)\n",
                value100 / 100.0, (unsigned long long)sequence);
  return true;
}

inline bool publishUnreadable() {
  std::lock_guard<std::mutex> lock(publishLock);
  if (!begin()) return false;
  uint64_t sequence;
  if (!reserveSequence(sequence)) return false;

  uint8_t manufacturer[BleRelay::FrameSize + sizeof(CompanyId)];
  memcpy(manufacturer, CompanyId, sizeof(CompanyId));
  BleRelay::meterUnreadableBody(manufacturer + sizeof(CompanyId), sensorIdentity, sequence);
  if (!BleRelay::sign(manufacturer + sizeof(CompanyId))) return false;

  if (!control.publish(manufacturer + sizeof(CompanyId))) return false;
  Serial.printf("[BLE METER] Advertising OCR unreadable status (sequence %llu)\n",
                (unsigned long long)sequence);
  return true;
}
inline void stop() {
  control.stop();
  advertiser = nullptr;
  initialized = false;
}
}  // namespace CameraMeterBle
