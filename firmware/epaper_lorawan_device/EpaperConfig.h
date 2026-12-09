#pragma once

#include <stdint.h>

// Three remaining options: new 1 = old 1, new 2 = old 3, new 3 = old 4.
// Keep stored IDs 1, 3, and 5 stable; the third option (ID 5) replaces old 5:
// 1 = Rev 2.1 color: GDEW042Z15 (GxEPD2_420c)
// 3 = Rev 2.2 color: GDEY042Z98 (GxEPD2_420c_GDEY042Z98)
// 5 = Rev 2.2 black and white: GDEY042T81 (GxEPD2_420_GDEY042T81)
// Profiles 2 and 4 have been removed.
// This is the factory default; the setup page saves a runtime override in NVS.
// There is no automatic panel detection. Settings 1 and 3 support red.
#ifndef SBMS_EPAPER_PANEL
#define SBMS_EPAPER_PANEL 1
#endif
#if SBMS_EPAPER_PANEL != 1 && SBMS_EPAPER_PANEL != 3 && SBMS_EPAPER_PANEL != 5
#error "Select SBMS_EPAPER_PANEL 1, 3, or 5 in EpaperConfig.h"
#endif

namespace EpaperPanelConfig {
inline bool valid(uint32_t setting) { return setting == 1 || setting == 3 || setting == 5; }
inline bool parse(const char* text, uint8_t& setting) {
    if (!text || text[0] < '1' || text[0] > '5' || text[1] != '\0') return false;
    if (!valid(uint32_t(text[0] - '0'))) return false;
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
