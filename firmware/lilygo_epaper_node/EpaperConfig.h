#pragma once

#include <stdint.h>

// Rev 2.1 / 2.2 is the adapter PCB revision, not the panel controller. Default to
// the older Waveshare 4.2-inch (B), GDEW042Z15 / IL0398. Match the panel label:
// 1 = GDEW042Z15 (GxEPD2_420c)
// 2 = GDEQ042Z21 (GxEPD2_420c_Z21)
// 3 = GDEY042Z98 (GxEPD2_420c_GDEY042Z98)
// 4 = GDEY042T81 (GxEPD2_420_GDEY042T81), black/white, SSD1683
// 5 = GYE042A87 (GxEPD2_420_GYE042A87), black/white, SSD1683
// Rev 2.2 black/white modules may use 4 or 5; match the panel/ribbon label.
// This is the factory default; the setup page saves a runtime override in NVS.
// There is no automatic panel detection. Settings 1-3 are black/white/red.
#ifndef SBMS_EPAPER_PANEL
#define SBMS_EPAPER_PANEL 1
#endif
#if SBMS_EPAPER_PANEL < 1 || SBMS_EPAPER_PANEL > 5
#error "Select SBMS_EPAPER_PANEL 1, 2, 3, 4, or 5 in EpaperConfig.h"
#endif

namespace EpaperPanelConfig {
inline bool valid(uint32_t setting) { return setting >= 1 && setting <= 5; }
inline bool parse(const char* text, uint8_t& setting) {
    if (!text || text[0] < '1' || text[0] > '5' || text[1] != '\0') return false;
    setting = uint8_t(text[0] - '0');
    return true;
}
}

// Office heading from the reference signage; edit these for another office.
constexpr char EPAPER_ROOM[] = "Rm: C4.313";
constexpr char EPAPER_NAME[] = "Prof. Tallal Elshabrawy";
constexpr char EPAPER_ROLE[] = "IET Faculty Dean";

// Dedicated HSPI bus: never change the onboard SX1276's SPI wiring.
constexpr int EPAPER_CLK = 14;
constexpr int EPAPER_DIN = 13;
constexpr int EPAPER_CS = 15;
constexpr int EPAPER_DC = 25;
constexpr int EPAPER_RST = 4;
constexpr int EPAPER_BUSY = 34;
