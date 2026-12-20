#pragma once
#include <stdio.h>
#include "BleRelayProtocol.h"

// This header is identical in both standalone BLE sketch folders.
namespace BleScreen {
struct Page {
    const char* title;
    char rows[5][22] = {};
};

struct Reception {
    unsigned sensors = 0, pending = 0;
    bool hasSample = false;
    uint8_t frame[BleRelay::FrameSize] = {};
    int rssi = 0;
    uint32_t ageMs = 0;
};

// Call under the queue lock; render only after releasing it.
inline Reception reception(const BleRelay::Queue& queue, uint32_t now) {
    Reception result;
    for (const auto& entry : queue.entries) {
        const uint32_t age = now - entry.receivedAt;
        if (!entry.used || age > BleRelay::MaxAgeMs) continue;
        ++result.sensors;
        if (entry.pending) ++result.pending;
        if (!result.hasSample || age < result.ageMs) {
            result.hasSample = true;
            memcpy(result.frame, entry.frame, sizeof(result.frame));
            result.rssi = entry.rssi;
            result.ageMs = age;
        }
    }
    return result;
}

inline Page gateway(const char* name, const char* identity, const char* radio,
                    bool scanning, uint32_t txCount, bool scheduled,
                    uint32_t deadline, uint32_t interval, uint32_t now,
                    const Reception& rx, bool details) {
    Page page;
    page.title = details ? "GATEWAY DETAILS" : "BLE GATEWAY";
    if (!details) {
        snprintf(page.rows[0], 22, "%.21s", name);
        snprintf(page.rows[1], 22, "LoRa: %.15s", radio);
        snprintf(page.rows[2], 22, "BLE: %s", scanning ? "SCANNING" : "PAUSED");
        snprintf(page.rows[3], 22, "Sensors:%u Queue:%u", rx.sensors, rx.pending);
        if (scheduled) {
            const uint32_t remaining = int32_t(now - deadline) >= 0 ? 0 : (deadline - now + 999) / 1000;
            snprintf(page.rows[4], 22, "TX:%lu Next:%lus", (unsigned long)txCount, (unsigned long)remaining);
        } else snprintf(page.rows[4], 22, "TX:%lu Radio pending", (unsigned long)txCount);
    } else {
        snprintf(page.rows[0], 22, "EUI %.16s", identity);
        snprintf(page.rows[1], 22, "Forward every %lus", (unsigned long)interval);
        if (rx.hasSample) {
            snprintf(page.rows[2], 22, "ID %02X%02X%02X%02X%02X%02X", rx.frame[1], rx.frame[2],
                     rx.frame[3], rx.frame[4], rx.frame[5], rx.frame[6]);
            snprintf(page.rows[3], 22, "%ddBm Age:%lus", rx.rssi, (unsigned long)(rx.ageMs / 1000));
            if (rx.frame[0] == BleRelay::TrackerVersion) {
                snprintf(page.rows[4], 22, "TRACKER Ref:%ddBm", int(int8_t(rx.frame[13])));
            } else if (rx.frame[0] == BleRelay::TiltVersion) {
                snprintf(page.rows[4], 22, "P:%.1f R:%.1f deg",
                         BleRelay::pitch(rx.frame) / 10.0, BleRelay::roll(rx.frame) / 10.0);
            } else {
                const int16_t temperature = int16_t((uint16_t(rx.frame[13]) << 8) | rx.frame[14]);
                snprintf(page.rows[4], 22, "T:%.1fC RH:%.1f%%", temperature / 10.0, rx.frame[15] / 2.0);
            }
        } else snprintf(page.rows[2], 22, "No recent BLE samples");
    }
    return page;
}

inline Page sensor(const char* identity, const char* model, bool valid,
                   float temperature, float humidity, const char* phase, uint32_t interval) {
    Page page;
    page.title = "BLE SENSOR";
    snprintf(page.rows[0], 22, "ID %.12s", identity);
    snprintf(page.rows[1], 22, "%.21s", model);
    if (valid) snprintf(page.rows[2], 22, "T:%.1fC RH:%.1f%%", double(temperature), double(humidity));
    else snprintf(page.rows[2], 22, "No valid reading");
    snprintf(page.rows[3], 22, "%.21s", phase);
    snprintf(page.rows[4], 22, "Sample every %lus", (unsigned long)interval);
    return page;
}

inline Page setup(bool gateway, const char* identity, const char* ssid, const char* password) {
    Page page;
    page.title = gateway ? "GATEWAY SETUP" : "BLE SENSOR SETUP";
    snprintf(page.rows[0], 22, "WiFi:%.16s", ssid);
    snprintf(page.rows[1], 22, "Pass:%.16s", password);
    snprintf(page.rows[2], 22, "Open 192.168.4.1");
    snprintf(page.rows[3], 22, "ID %.16s", identity);
    snprintf(page.rows[4], 22, "Save to start");
    return page;
}

template<class Display>
void draw(Display& display, const Page& page) {
    display.clearDisplay();
    display.setTextSize(1);
    display.setTextWrap(false);
    display.fillRect(0, 0, 128, 10, 1);
    display.setTextColor(0);
    display.setCursor(2, 1);
    for (size_t i = 0; page.title[i] && i < 20; ++i) display.write(page.title[i]);
    display.setTextColor(1);
    for (unsigned row = 0; row < 5; ++row) {
        display.setCursor(0, 14 + row * 10);
        display.print(page.rows[row]);
    }
    display.display();
}
}
