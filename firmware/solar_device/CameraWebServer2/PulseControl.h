#pragma once
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <mutex>
#include "BleAuth.h"

// Shared by the standalone camera and tilt sketches. Keep copies identical.
// Only the loop writes flash or changes advertisements. The scan callback
// authenticates frames and hands them to the loop through a bounded queue.
class PulseControl : public NimBLEScanCallbacks {
    struct LegacyState {
        uint64_t sequence = 0;
        uint32_t seconds = 0;
        uint16_t checksum = 0;
        uint8_t length = 0;
    };
    struct State {
        uint64_t sequence = 0;
        uint32_t seconds = 0;
        uint16_t checksum = 0;
        uint8_t length = 0;
        uint8_t lastKind = 0; // 0=interval, 1=message, 2=sleep
        uint32_t lastSleep = 0;
    } saved;
    BleControl::MessageBuffer message;
    QueueHandle_t inbox = nullptr;
    NimBLEAdvertising* radio = nullptr;
    uint8_t id[6] = {}, latest[BleRelay::FrameSize] = {};
    bool haveSample = false, acknowledging = false;
    uint32_t ackAt = 0;
    uint32_t pendingSleep = 0;
    std::mutex radioLock;

    void onResult(const NimBLEAdvertisedDevice* device) override {
        const auto data = device->getManufacturerData();
        if (data.size() != BleControl::FrameSize + 2 || uint8_t(data[0]) != 255 || uint8_t(data[1]) != 255) return;
        const auto* f = reinterpret_cast<const uint8_t*>(data.data() + 2);
        if ((f[0] == BleControl::Interval || f[0] == BleControl::Sleep
             || f[0] == BleControl::MessageStart || f[0] == BleControl::MessagePart)
            && !memcmp(f + 1, id, 6) && BleRelay::controlAuthenticated(f, BleControl::FrameSize))
            xQueueSend(inbox, f, 0);
    }

    bool advertise(const uint8_t* frame) {
        uint8_t data[BleRelay::FrameSize + 2] = {0xff, 0xff};
        memcpy(data + 2, frame, BleRelay::FrameSize);
        NimBLEAdvertisementData packet;
        packet.setFlags(0x06);
        packet.setManufacturerData(data, sizeof(data));
        radio->stop();
        return radio->setAdvertisementData(packet) && radio->start();
    }

    bool apply(const uint8_t* f) {
        const uint64_t seq = BleControl::sequence(f);
        if (seq < saved.sequence) return false;
        if (seq == saved.sequence) {
            // A lost ACK may be requested again without rewriting flash.
            if (saved.lastKind == 2) return f[0] == BleControl::Sleep && BleControl::argument(f) == saved.lastSleep;
            return saved.length ? f[0] == BleControl::MessageStart && f[13] == saved.length
                                : f[0] == BleControl::Interval && BleControl::argument(f) == saved.seconds;
        }
        State next = saved;
        next.sequence = seq;
        if (f[0] == BleControl::Interval) {
            next.seconds = BleControl::argument(f);
            next.length = 0;
            next.checksum = 0;
            next.lastKind = 0;
        } else if (f[0] == BleControl::Sleep) {
            // Preserve saved daytime interval while recording one-shot sleep.
            next.lastSleep = BleControl::argument(f);
            next.lastKind = 2;
        } else {
            if (!message.ingest(f) || !message.complete()) return false;
            next.length = message.length;
            next.checksum = BleControl::checksum(message.bytes, message.length);
            next.lastKind = 1;
        }
        Preferences prefs;
        if (!prefs.begin("pulse_ctrl", false)) return false;
        const bool ok = prefs.putBytes("state", &next, sizeof(next)) == sizeof(next);
        prefs.end();
        if (!ok) return false;
        saved = next;
        if (saved.lastKind == 2) {
            pendingSleep = saved.lastSleep;
            Serial.printf("[Pulse] One-shot deep sleep queued: %lu s (daytime interval preserved: %lu s)\n",
                          (unsigned long)saved.lastSleep, (unsigned long)saved.seconds);
        } else if (saved.lastKind == 1) {
            Serial.printf("[Pulse] %.*s\n", int(saved.length), reinterpret_cast<char*>(message.bytes));
        } else {
            Serial.printf("[Pulse] Interval saved: %lu s\n", (unsigned long)saved.seconds);
        }
        message = {};
        return true;
    }

public:
    bool begin(NimBLEAdvertising* advertiser, const uint8_t* identity) {
        radio = advertiser;
        memcpy(id, identity, sizeof(id));
        Preferences prefs;
        if (!prefs.begin("pulse_ctrl", false)) return false;
        bool ok = false;
        if (!prefs.isKey("state")) {
            ok = true;
        } else {
            const size_t len = prefs.getBytesLength("state");
            if (len == sizeof(saved) && prefs.getBytes("state", &saved, sizeof(saved)) == sizeof(saved)) {
                ok = saved.sequence && saved.sequence <= BleControl::MaxSequence && saved.length <= BleControl::MaxMessage
                    && saved.lastKind <= 2 && (saved.seconds == 0 || saved.seconds >= 1);
            } else if (len == sizeof(LegacyState)) {
                LegacyState legacy;
                if (prefs.getBytes("state", &legacy, sizeof(legacy)) == sizeof(legacy)
                    && legacy.sequence && legacy.sequence <= BleControl::MaxSequence && legacy.length <= BleControl::MaxMessage) {
                    saved = {};
                    saved.sequence = legacy.sequence;
                    saved.seconds = legacy.seconds;
                    saved.checksum = legacy.checksum;
                    saved.length = legacy.length;
                    saved.lastKind = legacy.length ? 1 : 0;
                    ok = true;
                }
            }
        }
        prefs.end();
        if (!ok) return false;
        inbox = xQueueCreate(24, BleControl::FrameSize);
        if (!inbox) return false;
        auto* scan = NimBLEDevice::getScan();
        scan->setScanCallbacks(this, true);
        scan->setActiveScan(false);
        scan->setInterval(160);
        scan->setWindow(64);
        scan->setMaxResults(0);
        return scan->start(0);
    }

    bool publish(const uint8_t* frame) {
        std::lock_guard<std::mutex> lock(radioLock);
        memcpy(latest, frame, sizeof(latest));
        haveSample = true;
        return acknowledging || advertise(latest);
    }

    void clearSample() {
        std::lock_guard<std::mutex> lock(radioLock);
        haveSample = false;
        if (!acknowledging) radio->stop();
    }

    bool isAcknowledging() const { return acknowledging; }

    // Returns pending one-shot sleep duration only after the signed SleepAck finishes advertising.
    uint32_t takeSleepSeconds() {
        if (!pendingSleep || acknowledging) return 0;
        const uint32_t seconds = pendingSleep;
        pendingSleep = 0;
        return seconds;
    }

    uint32_t poll(uint32_t defaultMs) {
        if (!inbox) return defaultMs;
        if (!NimBLEDevice::getScan()->isScanning()) NimBLEDevice::getScan()->start(0);
        if (acknowledging && uint32_t(millis() - ackAt) >= 1500) {
            std::lock_guard<std::mutex> lock(radioLock);
            acknowledging = false;
            radio->stop();
            if (haveSample && !pendingSleep) advertise(latest);
        }
        uint8_t f[BleControl::FrameSize];
        while (xQueueReceive(inbox, f, 0) == pdTRUE) {
            if (!apply(f) || acknowledging || (ackAt && uint32_t(millis() - ackAt) < 3000)) continue;
            if (f[0] == BleControl::Sleep) {
                f[0] = BleControl::SleepAck;
            } else if (f[0] == BleControl::Interval) {
                f[0] = BleControl::IntervalAck;
            } else {
                f[0] = BleControl::MessageAck;
                f[13] = saved.length;
                f[14] = saved.checksum >> 8;
                f[15] = uint8_t(saved.checksum);
            }
            if (!BleRelay::signBytes(f, BleControl::BodySize)) continue;
            std::lock_guard<std::mutex> lock(radioLock);
            if (advertise(f)) {
                acknowledging = true;
                ackAt = millis();
            } else if (haveSample) advertise(latest);
        }
        return saved.seconds ? saved.seconds * 1000UL : defaultMs;
    }

    void runWakeWindow(uint32_t defaultMs, uint32_t minWindowMs = 6000, uint32_t maxWindowMs = 10000) {
        const uint32_t started = millis();
        while (uint32_t(millis() - started) < maxWindowMs) {
            poll(defaultMs);
            const uint32_t elapsed = uint32_t(millis() - started);
            if (elapsed >= minWindowMs && !acknowledging) break;
            delay(5);
        }
        if (acknowledging) {
            while (acknowledging && uint32_t(millis() - ackAt) < 1600) {
                poll(defaultMs);
                delay(5);
            }
        }
    }

    void stop() {
        auto* scan = NimBLEDevice::getScan();
        if (scan) scan->stop();
        if (radio) radio->stop();
        NimBLEDevice::deinit(true);
        inbox = nullptr;
        radio = nullptr;
    }
};
