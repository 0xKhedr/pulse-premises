#pragma once

#include <stdint.h>

namespace EpaperSleep {
// All application deadlines are at most 24 hours away, below the signed
// half-range of this clock. Unsigned subtraction also works across rollover.
inline uint32_t remainingMs(uint32_t deadline, uint32_t now) {
    const int32_t remaining = int32_t(deadline - now);
    return remaining > 0 ? uint32_t(remaining) : 0;
}

// LMIC's micros()-based clock restarts after deep sleep. Preserve any duty
// restriction still outstanding, using measured RTC elapsed time, not the
// requested sleep duration. Expired deadlines become immediately available.
inline uint32_t rebaseTicks(uint32_t deadline, uint32_t savedAt, uint32_t now,
                            uint64_t elapsedUs, uint32_t tickUs) {
    const int32_t remaining = int32_t(deadline - savedAt);
    if (remaining <= 0) return now;
    const uint64_t waitUs = uint64_t(remaining) * tickUs;
    if (elapsedUs >= waitUs) return now;
    return now + uint32_t((waitUs - elapsedUs + tickUs - 1) / tickUs);
}
}
