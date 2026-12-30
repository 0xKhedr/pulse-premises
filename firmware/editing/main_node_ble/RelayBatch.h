#pragma once
#include "BleRelayProtocol.h"

namespace RelayBatch {
using namespace BleRelay;
constexpr uint8_t Port = 33;
constexpr uint32_t GraceMs = 2500;

// Deadlines are relative to a fixed clock, never to the end of the RX windows.
struct Clock {
    uint32_t due = 0, period = 0;
    void reset(uint32_t now, uint32_t seconds) {
        period = seconds * 1000UL;
        due = now + period + GraceMs;
    }
    bool take(uint32_t now) {
        if (!period || int32_t(now - due) < 0) return false;
        due += (1 + (now - due) / period) * period;
        return true;
    }
};

// EU868. Reserve 13 bytes for LoRaWAN framing and all 15 possible FOpts.
inline size_t capacity(uint8_t dr, size_t maxFrame) {
    const size_t regional = dr <= 2 ? 64 : dr == 3 ? 128 : 250;
    return (maxFrame < regional ? maxFrame : regional) - 28;
}

// Freeze one generation per sensor. Continuous advertisers must not keep
// extending the current cycle or replace a slower sensor awaiting its turn.
struct Batch {
    struct Item { Entry sample; size_t slot; };
    Item items[Slots];
    size_t first = 0, end = 0, inFlight = 0;
    uint8_t local[8];
    size_t localBytes = 0;

    void capture(Queue& queue, uint32_t now) {
        first = end = inFlight = 0;
        for (size_t i = 0; i < Slots; ++i) {
            Entry& e = queue.entries[i];
            if (!e.pending) continue;
            if (uint32_t(now - e.receivedAt) > MaxAgeMs) { e.pending = false; continue; }
            items[end++] = {e, i};
        }
    }
    bool pending() const { return localBytes || first < end; }

    // FPort 33: D0 + number of LPP probes, then their 4-byte LPP records,
    // then intact 27-byte relays. Keep legacy ports for single reports.
    size_t pack(uint8_t* out, size_t limit, uint8_t& port, uint32_t now) {
        inFlight = 0;
        if (limit < 1 + localBytes + RelaySize) return 0;
        size_t used = 1 + localBytes;
        out[0] = 0xD0 + localBytes / 4;
        memcpy(out + 1, local, localBytes);
        while (first + inFlight < end && used + RelaySize <= limit) {
            const size_t i = first + inFlight;
            const Entry& e = items[i].sample;
            const uint32_t age = now - e.receivedAt;
            if (age > MaxAgeMs) {
                items[i] = items[--end];
                continue;
            }
            memcpy(out + used, e.frame, FrameSize);
            out[used + 24] = uint8_t(e.rssi);
            out[used + 25] = uint8_t((age / 1000) >> 8);
            out[used + 26] = uint8_t(age / 1000);
            used += RelaySize;
            ++inFlight;
        }
        if (inFlight == 0 || (!localBytes && inFlight == 1)) {
            port = localBytes ? 1 : DataPort;
            memmove(out, out + 1, used - 1);
            return used - 1;
        }
        port = Port;
        return used;
    }

    // Call only on successful TX completion. Queue::sent compares sequence
    // numbers so a newer advertisement remains available for the next cycle.
    void complete(Queue& queue) {
        localBytes = 0;
        while (inFlight) {
            const Item& item = items[first++];
            if (memcmp(queue.entries[item.slot].frame + 1, item.sample.frame + 1, 6) == 0)
                queue.sent(item.slot, sequence(item.sample.frame));
            --inFlight;
        }
    }
};
}
