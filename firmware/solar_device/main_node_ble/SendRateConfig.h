#pragma once

#include <stddef.h>
#include <stdint.h>

// FPort 42:
//   version 1, command 1, uint32 big-endian -> persistent reporting interval (seconds >= 1)
//   version 1, command 2, uint32 big-endian -> one-shot deep sleep duration (seconds >= 1)
namespace SendRateConfig {
    static const uint8_t Port = 42;
    static const uint8_t CommandInterval = 1;
    static const uint8_t CommandSleep = 2;
    static const uint32_t DefaultSeconds = 30;
    static const uint32_t MinSeconds = 1;
    static const uint32_t MaxSeconds = 0xFFFFFFFFUL;

    inline bool valid(uint32_t seconds) {
        return seconds >= MinSeconds && seconds <= MaxSeconds;
    }

    inline bool decodeCommand(uint8_t port, const uint8_t* bytes, size_t length, uint8_t expectedCommand, uint32_t& seconds) {
        if (port != Port || !bytes || length != 6 || bytes[0] != 1 || bytes[1] != expectedCommand) return false;
        const uint32_t value = (uint32_t(bytes[2]) << 24) | (uint32_t(bytes[3]) << 16)
                             | (uint32_t(bytes[4]) << 8) | uint32_t(bytes[5]);
        if (!valid(value)) return false;
        seconds = value;
        return true;
    }

    inline bool decode(uint8_t port, const uint8_t* bytes, size_t length, uint32_t& seconds) {
        return decodeCommand(port, bytes, length, CommandInterval, seconds);
    }

    inline bool decodeSleep(uint8_t port, const uint8_t* bytes, size_t length, uint32_t& seconds) {
        return decodeCommand(port, bytes, length, CommandSleep, seconds);
    }
}
