#pragma once
#include <mbedtls/md.h>
#include "BleRelayProtocol.h"
#include "BleControlProtocol.h"
#if __has_include("ble_network_key.h")
#include "ble_network_key.h"
#else
#error "Missing ble_network_key.h. Obtain the matching BLE key header from the deployment administrator."
#endif

namespace BleRelay {
inline bool signBytes(uint8_t* frame,size_t bodySize) {
    uint8_t digest[32];
    const auto* algorithm = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!algorithm || mbedtls_md_hmac(algorithm, SBMS_BLE_KEY, sizeof(SBMS_BLE_KEY),frame,bodySize,digest)!=0) return false;
    memcpy(frame+bodySize,digest,8);return true;
}
inline bool controlAuthenticated(const uint8_t* frame,size_t length) {
    if (!BleControl::valid(frame,length)) return false;
    uint8_t copy[BleControl::MaxCommand];memcpy(copy,frame,length);
    if (!signBytes(copy,length-8)) return false;
    uint8_t difference=0;
    for(size_t i=length-8;i<length;++i) difference |= copy[i]^frame[i];
    return difference==0;
}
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
