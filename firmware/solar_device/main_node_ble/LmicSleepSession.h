#pragma once

#include <lmic.h>
#include <string.h>
#include "EpaperSleep.h"

#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
#include "Lmic6JoinContext.h"
#endif

// This is a same-firmware, Class A EU868 snapshot, used only on timer wake.
// Capture the complete negotiated MAC state (channels, RX parameters, ADR,
// counters, pending MAC answers/ACKs), but never restore scheduler pointers.
namespace LmicSleepSession {
struct Session {
    lmic_t mac;
    uint32_t savedAt;
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
    JoinContext join;
#endif
};

inline bool canResume(const Session& session) {
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
    return session.join.length == 17 || session.join.length == 33;
#else
    (void)session;
    return true;
#endif
}

inline void capture(Session& session) {
    session.mac = LMIC;
    session.savedAt = uint32_t(os_getTime());
    LMIC_getSessionKeys(&session.mac.netid, &session.mac.devaddr,
                        session.mac.nwkKey, session.mac.artKey);
}

inline bool restore(const Session& session, uint64_t elapsedUs) {
    const lmic_client_data_t client = LMIC.client;
    LMIC = session.mac;
    // These refer to the previous scheduler/radio instance, which was lost.
    LMIC.client = client;
    LMIC.osjob = {};
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
    LMIC.osjob_defer = {};
#endif
    LMIC.radio = {};
    LMIC.engineUpdateState = lmic_EngineUpdateState_idle;
    LMIC.opmode = (LMIC.opmode & (OP_LINKDEAD | OP_RNDTX)) | OP_NEXTCHNL;
    LMIC.pendTxLen = 0;
    LMIC.dataBeg = LMIC.dataLen = LMIC.txrxFlags = 0;
    const uint32_t now = uint32_t(os_getTime());
    LMIC.txend = LMIC.rxtime = ostime_t(now);
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
    LMIC.nextRxTime = ostime_t(now);
#endif
    LMIC.globalDutyAvail = ostime_t(EpaperSleep::rebaseTicks(
        uint32_t(session.mac.globalDutyAvail), session.savedAt, now, elapsedUs, US_PER_OSTICK));
    for (unsigned i = 0; i < MAX_BANDS; ++i) {
        LMIC.bands[i].avail = ostime_t(EpaperSleep::rebaseTicks(
            uint32_t(session.mac.bands[i].avail), session.savedAt, now, elapsedUs, US_PER_OSTICK));
    }
#if LMIC_ENABLE_DeviceTimeReq
    // The old DeviceTime reference uses the previous tick epoch.
    LMIC.netDeviceTime = 0;
    LMIC.txDeviceTimeReqState = lmic_RequestTimeState_idle;
#endif
#if ARDUINO_LMIC_VERSION >= ARDUINO_LMIC_VERSION_CALC(6, 0, 0, 0)
    if (!restoreJoinKeys(session.join, session.mac)) return false;
#endif
    return true;
}
}
