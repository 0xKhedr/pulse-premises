#pragma once
// Solar main node: authenticated BLE -> LoRaWAN bridge with local temperatures.
#include <Arduino.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <math.h>

static OneWire solarAmbientBus(4), solarPanelBus(13);
static DallasTemperature solarAmbient(&solarAmbientBus), solarPanel(&solarPanelBus);
static bool solarConverting = false, solarMeasured = false;
static uint32_t solarConversionAt = 0, solarMeasuredAt = 0;
static float solarAmbientC = NAN, solarPanelC = NAN;

static void solarSensorSetup() {
    solarAmbient.begin();
    solarPanel.begin();
    solarAmbient.setWaitForConversion(false);
    solarPanel.setWaitForConversion(false);
}

static void solarSensorLoop() {
    const uint32_t now = millis();
    if (!solarConverting) {
        if (solarMeasured && uint32_t(now - solarMeasuredAt) < 2000) return;
        solarAmbient.requestTemperatures();
        solarPanel.requestTemperatures();
        solarConversionAt = now;
        solarConverting = true;
    } else if (uint32_t(now - solarConversionAt) >= 750) {
        solarAmbientC = solarAmbient.getTempCByIndex(0);
        solarPanelC = solarPanel.getTempCByIndex(0);
        solarMeasuredAt = now;
        solarMeasured = true;
        solarConverting = false;
    }
}

// Standard Cayenne LPP: channel 1 = ambient, channel 2 = panel temperature.
// Invalid/disconnected probes are omitted.
static bool solarSensorPacket(uint8_t* payload, size_t& length, uint8_t& port) {
    if (!solarMeasured || uint32_t(millis() - solarMeasuredAt) > 10000) return false;
    size_t used = 0;
    const float values[] = {solarAmbientC, solarPanelC};
    for (uint8_t i = 0; i < 2; ++i) {
        const float value = values[i];
        if (!isfinite(value) || value < -55 || value > 125) continue;
        const int16_t encoded = int16_t(lroundf(value * 10));
        payload[used++] = i + 1;
        payload[used++] = 0x67;
        payload[used++] = uint16_t(encoded) >> 8;
        payload[used++] = uint16_t(encoded) & 0xFF;
    }
    if (!used) return false;
    length = used;
    port = 1;
    return true;
}

#define SBMS_BRIDGE_SENSOR_SETUP() solarSensorSetup()
#define SBMS_BRIDGE_SENSOR_LOOP() solarSensorLoop()
#define SBMS_BRIDGE_SENSOR_PACKET(payload, length, port) solarSensorPacket(payload, length, port)
#include "BleBridge.h"
