#pragma once

#include <new>
#define ENABLE_GxEPD2_GFX 1
#include <GxEPD2_3C.h>
#include <GxEPD2_BW.h>
#include "EpaperConfig.h"

// Allocate only the selected driver's framebuffer, once per boot. Changing
// the panel in setup restarts the device before the new driver is used.
inline GxEPD2_GFX* createEpaperDisplay(uint8_t setting) {
    switch (setting) {
        case 1:
            return new (std::nothrow) GxEPD2_3C<GxEPD2_420c, 300>(
                GxEPD2_420c(EPAPER_CS, EPAPER_DC, EPAPER_RST, EPAPER_BUSY));
        case 2:
            return new (std::nothrow) GxEPD2_3C<GxEPD2_420c_Z21, 300>(
                GxEPD2_420c_Z21(EPAPER_CS, EPAPER_DC, EPAPER_RST, EPAPER_BUSY));
        case 3:
            return new (std::nothrow) GxEPD2_3C<GxEPD2_420c_GDEY042Z98, 300>(
                GxEPD2_420c_GDEY042Z98(EPAPER_CS, EPAPER_DC, EPAPER_RST, EPAPER_BUSY));
        case 4:
            return new (std::nothrow) GxEPD2_BW<GxEPD2_420_GDEY042T81, 300>(
                GxEPD2_420_GDEY042T81(EPAPER_CS, EPAPER_DC, EPAPER_RST, EPAPER_BUSY));
        case 5:
            return new (std::nothrow) GxEPD2_BW<GxEPD2_420_GYE042A87, 300>(
                GxEPD2_420_GYE042A87(EPAPER_CS, EPAPER_DC, EPAPER_RST, EPAPER_BUSY));
        default:
            return nullptr;
    }
}
