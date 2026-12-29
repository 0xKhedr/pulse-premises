#pragma once
#include <math.h>
#include <string.h>

// Each GPIO has one DS18B20. Skip ROM shortens the timing-sensitive bus
// transactions. Never use this reader on a shared multidrop bus.
struct SolarProbe {
    OneWire& wire;
    uint8_t pin;
    float value = NAN;
    uint32_t measuredAt = 0;
    const char* fault = "Reading";
    bool parasite = false;
    bool identified = false;

    SolarProbe(OneWire& bus, uint8_t gpio) : wire(bus), pin(gpio) {}

    const char* status(uint32_t now) const {
        if (fault) return fault;
        return uint32_t(now - measuredAt) > 10000 ? "Stale" : nullptr;
    }

    bool fail(const char* reason) {
        if (!fault || strcmp(fault, reason) != 0) Serial.printf("[DS18B20] GPIO%u %s\n", pin, reason);
        fault = reason;
        value = NAN;
        identified = false;
        return false;
    }

    bool start() {
        if (!identified) {
            if (!wire.reset()) return fail("Missing");
            wire.write(0x33); // Read ROM on this single-device bus.
            uint8_t rom[8];
            wire.read_bytes(rom, sizeof rom);
            if (OneWire::crc8(rom, 7) != rom[7]) return fail("ROM CRC");
            if (rom[0] != 0x28) return fail("Wrong ID");
            if (!wire.reset()) return fail("Missing");
            wire.skip();
            wire.write(0xB4); // Read Power Supply
            parasite = !wire.read_bit();
            identified = true;
            Serial.printf("[DS18B20] GPIO%u detected, power=%s\n", pin,
                          parasite ? "parasite" : "external");
        }
        if (!wire.reset()) return fail("Missing");
        wire.skip();
        // Leave the line driven high only when the device requests bus power.
        wire.write(0x44, parasite ? 1 : 0);
        return true;
    }

    void finish() {
        if (parasite) wire.depower();
        const char* error = "Missing";
        for (unsigned attempt = 0; attempt < 3; ++attempt) {
            if (!wire.reset()) { error = "Missing"; continue; }
            wire.skip();
            wire.write(0xBE); // Read Scratchpad
            uint8_t bytes[9];
            wire.read_bytes(bytes, sizeof bytes);
            if (OneWire::crc8(bytes, 8) != bytes[8]) { error = "Data CRC"; continue; }
            // An all-zero bus passes CRC. DS18B20 configuration bit 7 is
            // reserved low and bits 0..4 are high at every resolution.
            if ((bytes[4] & 0x9F) != 0x1F) { error = "Bad data"; continue; }
            uint16_t raw = uint16_t(bytes[1]) << 8 | bytes[0];
            const unsigned unused = 3 - ((bytes[4] >> 5) & 3);
            raw &= uint16_t(0xffffu << unused);
            const float sample = int16_t(raw) / 16.0f;
            if (sample < -55 || sample > 125) { error = "Range"; continue; }
            // 0x0550 is also the power-on register value, with a valid CRC.
            // Trust an exact 85 C only in a continuous run near that temperature.
            if (raw == 0x0550 && (status(millis()) || fabsf(value - 85.0f) > 2.0f)) {
                fail("85? Reset");
                return;
            }
            // 0x0550 is also the power-on register value, with a valid CRC.
            // Trust an exact 85 C only in a continuous run near that temperature.
            if (raw == 0x0550 && (status(millis()) || fabsf(value - 85.0f) > 2.0f)) {
                fail("85? Reset");
                return;
            }
            if (fault || attempt)
                Serial.printf("[DS18B20] GPIO%u %.2f C (read %u)\n", pin, sample, attempt + 1);
            value = sample;
            measuredAt = millis();
            fault = nullptr;
            return;
        }
        fail(error);
    }
};

static OneWire solarAmbientBus, solarPanelBus;
static SolarProbe probes[] = {{solarAmbientBus, 4}, {solarPanelBus, 13}};
static const uint32_t solarConversionMs = 800;
static uint8_t solarIndex = 0;
static bool solarConverting = false, solarWaiting = false;
static uint32_t solarStartedAt = 0;

static void solarSensorLoop() {
    if (solarWaiting && uint32_t(millis() - solarStartedAt) < solarConversionMs) return;
    if (solarConverting) probes[solarIndex].finish();
    if (solarWaiting) solarIndex ^= 1;
    solarConverting = probes[solarIndex].start();
    solarStartedAt = millis();
    solarWaiting = true;
}

// Get real readings before enabling BLE and LoRa. Reuse the existing
// double-reset window rather than delaying radio startup.
static void solarStartupWindow() {
    const uint32_t started = millis();
    for (auto& probe : probes) {
        probe.wire.begin(probe.pin);
        if (probe.start()) {
            delay(solarConversionMs);
            probe.finish();
        }
    }
    Serial.printf("[DS18B20] Before radios: GPIO4=%s GPIO13=%s\n",
                  probes[0].fault ? probes[0].fault : "OK",
                  probes[1].fault ? probes[1].fault : "OK");
    const uint32_t elapsed = millis() - started;
    if (elapsed < 3000) delay(3000 - elapsed);
}

// Cayenne LPP channel 1 = ambient, channel 2 = panel.
static bool solarSensorPacket(uint8_t* payload, size_t& length, uint8_t& port) {
    const uint32_t now = millis();
    size_t used = 0;
    for (uint8_t i = 0; i < 2; ++i) {
        if (probes[i].status(now)) continue;
        const int16_t encoded = int16_t(lroundf(probes[i].value * 10));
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
