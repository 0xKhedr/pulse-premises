#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string.h>

namespace BleRelay {
constexpr uint8_t Version = 0xB1;
constexpr uint8_t TrackerVersion = 0xB2;
constexpr uint8_t TiltVersion = 0xB3;
constexpr uint8_t MeterVersion = 0xB4;
constexpr uint8_t MeterCandidateVersion = 0xB5;
constexpr uint8_t MeterUnreadableVersion = 0xB6;
constexpr uint8_t DataPort = 30;
constexpr uint8_t HeartbeatPort = 32;
constexpr size_t BodySize = 16;
constexpr size_t FrameSize = 24;
constexpr size_t RelaySize = 27;
constexpr uint32_t MaxAgeMs = 300000;
constexpr size_t Slots = 32;
constexpr uint64_t MaxSequence = 0xFFFFFFFFFFFFULL;

inline uint64_t sequence(const uint8_t* frame) {
    uint64_t value = 0;
    for (size_t i = 7; i < 13; ++i) value = (value << 8) | frame[i];
    return value;
}

inline void body(uint8_t* frame, const uint8_t* identity, uint64_t counter, int16_t temperature, uint8_t humidity) {
    frame[0] = Version;
    memcpy(frame + 1, identity, 6);
    for (int i = 12; i >= 7; --i) { frame[i] = counter & 0xFF; counter >>= 8; }
    frame[13] = uint16_t(temperature) >> 8;
    frame[14] = uint16_t(temperature) & 0xFF;
    frame[15] = humidity;
}

// Two signed 12-bit angles (tenths of a degree) fit the existing 3-byte data
// area, preserving the 16-byte authenticated body and 31-byte advertisement.
inline int16_t signedAngle(uint16_t value) {
    return value & 0x800 ? int16_t(value) - 4096 : int16_t(value);
}
inline int16_t pitch(const uint8_t* frame) {
    return signedAngle((uint16_t(frame[13]) << 4) | (frame[14] >> 4));
}
inline int16_t roll(const uint8_t* frame) {
    return signedAngle((uint16_t(frame[14] & 0x0F) << 8) | frame[15]);
}
inline void tiltBody(uint8_t* frame, const uint8_t* identity, uint64_t counter,
                     int16_t pitch10, int16_t roll10) {
    body(frame, identity, counter, 0, 0);
    frame[0] = TiltVersion;
    const uint16_t p = uint16_t(pitch10) & 0xFFF;
    const uint16_t r = uint16_t(roll10) & 0xFFF;
    frame[13] = p >> 4;
    frame[14] = (p << 4) | (r >> 8);
    frame[15] = r & 0xFF;
}

// Meter values are sent in hundredths (18.48 -> 1848) using the 24-bit data area.
inline uint32_t meterValue100(const uint8_t* frame) {
    return (uint32_t(frame[13]) << 16) | (uint32_t(frame[14]) << 8) | frame[15];
}
inline void meterBody(uint8_t* frame, const uint8_t* identity, uint64_t counter,
                      uint32_t value100, uint8_t version = MeterVersion) {
    body(frame, identity, counter, 0, 0);
    frame[0] = version;
    frame[13] = uint8_t(value100 >> 16);
    frame[14] = uint8_t(value100 >> 8);
    frame[15] = uint8_t(value100);
}
inline void meterUnreadableBody(uint8_t* frame, const uint8_t* identity, uint64_t counter) {
    body(frame, identity, counter, 0, 0);
    frame[0] = MeterUnreadableVersion;
}

inline bool valid(const uint8_t* frame, size_t length) {
    if (!frame || length != FrameSize) return false;
    if (frame[0] == TiltVersion) {
        if (pitch(frame) < -1800 || pitch(frame) > 1800
            || roll(frame) < -1800 || roll(frame) > 1800) return false;
    } else if (frame[0] == TrackerVersion) {
        const int8_t referenceRssi = int8_t(frame[13]);
        if (referenceRssi < -100 || referenceRssi > -20 || frame[14] || frame[15]) return false;
    } else if (frame[0] == Version) {
        const int16_t temperature = int16_t((uint16_t(frame[13]) << 8) | frame[14]);
        if (temperature < -800 || temperature > 1250 || frame[15] > 200) return false;
    } else if (frame[0] == MeterVersion || frame[0] == MeterCandidateVersion) {
        // Any nonnegative 24-bit value is valid; units are hundredths.
    } else if (frame[0] == MeterUnreadableVersion) {
        if (frame[13] || frame[14] || frame[15]) return false;
    } else return false;
    bool allZero = true, allFF = true;
    for (size_t i = 1; i < 7; ++i) { allZero &= frame[i] == 0; allFF &= frame[i] == 0xFF; }
    return !allZero && !allFF;
}

struct Entry {
    bool used = false, pending = false;
    uint8_t frame[FrameSize] = {};
    int8_t rssi = 0;
    uint32_t receivedAt = 0;
};

struct Queue {
    Entry entries[Slots];
    size_t cursor = 0;

    bool ingest(const uint8_t* frame, size_t length, int rssi, uint32_t now) {
        if (!valid(frame, length) || rssi < -127 || rssi > 0) return false;
        size_t slot = Slots, spare = Slots;
        for (size_t i = 0; i < Slots; ++i) {
            if (entries[i].used && memcmp(entries[i].frame + 1, frame + 1, 6) == 0) { slot = i; break; }
            if (!entries[i].used || uint32_t(now - entries[i].receivedAt) > MaxAgeMs) spare = i;
        }
        if (slot == Slots) slot = spare;
        if (slot == Slots) return false;
        Entry& entry = entries[slot];
        if (entry.used && memcmp(entry.frame + 1, frame + 1, 6) == 0
            && sequence(frame) <= sequence(entry.frame)) return false;
        memcpy(entry.frame, frame, FrameSize);
        entry.used = entry.pending = true;
        entry.rssi = int8_t(rssi);
        entry.receivedAt = now;
        return true;
    }

    bool next(uint8_t* relay, size_t& slot, uint32_t now) {
        for (size_t offset = 0; offset < Slots; ++offset) {
            const size_t i = (cursor + offset) % Slots;
            Entry& entry = entries[i];
            const uint32_t age = uint32_t(now - entry.receivedAt);
            if (!entry.used || !entry.pending) continue;
            if (age > MaxAgeMs) { entry.pending = false; continue; }
            memcpy(relay, entry.frame, FrameSize);
            relay[24] = uint8_t(entry.rssi);
            relay[25] = uint16_t(age / 1000) >> 8;
            relay[26] = uint16_t(age / 1000) & 0xFF;
            slot = i;
            cursor = (i + 1) % Slots;
            return true;
        }
        return false;
    }

    void sent(size_t slot, uint64_t counter) {
        if (slot < Slots && sequence(entries[slot].frame) == counter) entries[slot].pending = false;
    }
};
}
