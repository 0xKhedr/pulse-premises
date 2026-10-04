#pragma once
#include <mbedtls/md.h>
#include "BleRelayProtocol.h"
#if __has_include("ble_network_key.h")
#include "ble_network_key.h"
#else
#error "Run python tools/generate_ble_credentials.py before compiling BLE firmware."
#endif

namespace BleRelay {
inline bool sign(uint8_t* frame) {
    uint8_t digest[32];
    const auto* algorithm = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!algorithm || mbedtls_md_hmac(algorithm, SBMS_BLE_KEY, sizeof(SBMS_BLE_KEY),
                                     frame, BodySize, digest) != 0) return false;
    memcpy(frame + BodySize, digest, 8);
    return true;
}

inline bool authenticated(const uint8_t* frame, size_t length) {
    if (!valid(frame, length)) return false;
    uint8_t copy[FrameSize];
    memcpy(copy, frame, FrameSize);
    if (!sign(copy)) return false;
    uint8_t difference = 0;
    for (size_t i = BodySize; i < FrameSize; ++i) difference |= copy[i] ^ frame[i];
    return difference == 0;
}
}
