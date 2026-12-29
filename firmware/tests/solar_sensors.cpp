#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static uint32_t now = UINT32_MAX - 400;
uint32_t millis() { return now; }
void delay(uint32_t ms) { now += ms; }
struct { void printf(const char*, ...) {} } Serial;

static unsigned active = 0;
struct OneWire {
    uint8_t pin, command, config = 0x7f;
    bool connected = true, parasite = false, powered = false, badRom = false;
    int16_t raw = 0;
    unsigned corrupt = 0;
    uint32_t started = 0;
    void begin(uint8_t gpio) { pin = gpio; }
    bool reset() { assert(!powered); return connected; }
    void skip() {}
    bool read_bit() { assert(command == 0xb4); return !parasite; }
    void depower() { assert(powered); powered = false; }
    void write(uint8_t cmd, bool power = false) {
        command = cmd;
        if (cmd == 0x44) {
            assert(power == parasite && active == 0);
            powered = power;
            active = pin;
            started = now;
        }
    }
    static uint8_t crc8(const uint8_t* p, unsigned n) {
        uint8_t crc = 0;
        while (n--) {
            crc ^= *p++;
            for (int i = 0; i < 8; ++i) crc = (crc >> 1) ^ ((crc & 1) ? 0x8c : 0);
        }
        return crc;
    }
    void read_bytes(uint8_t* data, unsigned n) {
        memset(data, 0, n);
        if (command == 0x33) {
            assert(n == 8);
            data[0] = 0x28;
            data[7] = crc8(data, 7) ^ badRom;
        } else {
            assert(command == 0xbe && n == 9 && uint32_t(now - started) >= 800);
            active = 0;
            data[0] = uint8_t(raw);
            data[1] = uint16_t(raw) >> 8;
            data[4] = config;
            data[8] = crc8(data, 8);
            if (corrupt) { --corrupt; data[8] ^= 1; }
        }
    }
};
#include "../solar_device/main_node_ble/SolarSensors.h"

int main() {
    auto& a = solarAmbientBus;
    auto& b = solarPanelBus;
    a.raw = -72;
    b.raw = 408;
    b.parasite = true;
    uint32_t boot = now;
    solarStartupWindow();
    assert(uint32_t(now-boot) == 3000 && !active && !b.powered);
    assert(a.pin == 4 && b.pin == 13);
    uint8_t data[8], port = 32;
    size_t length = 1;
    auto packet = [&]() { return solarSensorPacket(data, length, port); };
    const uint8_t expected[] = {1,0x67,0xff,0xd3,2,0x67,0,255};
    assert(packet() && length == 8 && port == 1 && !memcmp(data, expected, 8));
    auto tick = [] { delay(800); solarSensorLoop(); };
    solarSensorLoop();
    delay(799); solarSensorLoop();
    assert(active == 4);
    a.corrupt = 2;
    delay(1); solarSensorLoop();
    assert(!a.corrupt && active == 13 && b.powered && packet() && length == 8);
    b.corrupt = 3;
    tick();
    assert(!strcmp(probes[1].fault, "Data CRC") && !b.powered);
    assert(packet() && length == 4 && data[0] == 1);
    b.connected = false;
    tick();
    assert(!strcmp(probes[1].fault, "Missing"));
    tick();
    b.connected = true;
    b.badRom = true;
    tick();
    assert(!strcmp(probes[1].fault, "ROM CRC"));
    b.badRom = false;
    tick(); tick(); tick();
    assert(packet() && length == 8);
    a.raw = 0;
    a.config = 0;
    tick();
    assert(!strcmp(probes[0].fault, "Bad data"));
    assert(packet() && length == 4 && data[0] == 2);
    a.config = 0x7f;
    tick(); tick();
    assert(packet() && length == 8 && probes[0].value == 0);
    delay(10001);
    assert(!packet() && !strcmp(probes[0].status(now), "Stale"));
    a.raw = b.raw = 0x0550;
    tick(); tick();
    assert(!packet() && !strcmp(probes[0].fault, "85? Reset"));
    assert(!strcmp(probes[1].fault, "85? Reset"));
    a.raw = 84 * 16;
    tick(); tick();
    assert(packet() && length == 4 && data[0] == 1);
    a.raw = 85 * 16;
    tick(); tick();
    assert(packet() && length == 4 && probes[0].value == 85);
}
