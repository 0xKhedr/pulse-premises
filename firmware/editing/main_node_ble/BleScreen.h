#pragma once
#include <stdio.h>
#include "BleRelayProtocol.h"

// Solar main node OLED layout.
namespace BleScreen {
struct Page {
    const char* title;
    char rows[6][22] = {};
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

inline Page gateway(const char* name, const char* radio, bool scanning,
                    const Reception& rx, unsigned wired, const char* ambient, const char* panel) {
    Page page;
    page.title = name;
    snprintf(page.rows[0], 22, "Wired           %u/2", wired);
    snprintf(page.rows[1], 22, "  Ambient  %10s", ambient);
    snprintf(page.rows[2], 22, "  Panel    %10s", panel);
    snprintf(page.rows[3], 22, "BLE %s %2u   Q:%2u", scanning ? "Scan" : "Hold", rx.sensors, rx.pending);
    if (!rx.hasSample) {
        snprintf(page.rows[4], 22, "No recent BLE samples");
    } else if (rx.frame[0] == BleRelay::TiltVersion) {
        snprintf(page.rows[4], 22, "P:%.1f R:%.1f deg",
                 BleRelay::pitch(rx.frame) / 10.0, BleRelay::roll(rx.frame) / 10.0);
    } else if (rx.frame[0] == BleRelay::TrackerVersion) {
        snprintf(page.rows[4], 22, "Tracker %ddBm", rx.rssi);
    } else if (rx.frame[0] == BleRelay::MeterUnreadableVersion) {
        snprintf(page.rows[4], 22, "Meter unreadable");
    } else if (rx.frame[0] == BleRelay::MeterVersion || rx.frame[0] == BleRelay::MeterCandidateVersion) {
        snprintf(page.rows[4], 22, "Meter%s %.2f", rx.frame[0] == BleRelay::MeterVersion ? "" : "?",
                 BleRelay::meterValue100(rx.frame) / 100.0);
    } else {
        const int16_t temperature = int16_t((uint16_t(rx.frame[13]) << 8) | rx.frame[14]);
        snprintf(page.rows[4], 22, "T:%.1fC RH:%.1f%%", temperature / 10.0, rx.frame[15] / 2.0);
    }
    snprintf(page.rows[5], 22, "LoRa      %11s", radio);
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
    for (unsigned row = 0; row < 6; ++row) {
        display.setCursor(0, 11 + row * 9);
        display.print(page.rows[row]);
    }
    display.display();
}
}
