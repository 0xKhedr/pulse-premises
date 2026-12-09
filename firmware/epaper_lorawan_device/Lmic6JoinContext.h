#pragma once

#include <mbedtls/aes.h>
#include <se/i/lmic_secure_element_interface.h>

// MCCI 6.0.1 declares session-key setters but its default software secure
// element does not implement them. Its verified JoinAccept decoder does.
// Use the interface header: 6.0.1's API header has an unmatched C++ linkage
// terminator and cannot be included directly by an Arduino C++ sketch.
extern "C" {
LMIC_SecureElement_decodeJoinAccept_t LMIC_SecureElement_Default_decodeJoinAccept;
}

namespace LmicSleepSession {
struct JoinContext {
    uint8_t accept[33];
    uint8_t length;
    uint16_t nextNonce;
};

inline bool rememberJoin(JoinContext& context, const uint8_t* appKey) {
    context.length = 0;
    if (LMIC.dataLen != 17 && LMIC.dataLen != 33) return false;
    // EV_JOINED exposes the authenticated, decrypted JoinAccept in frame.
    // LoRaWAN JoinAccept ciphertext is AES-decrypt(plaintext, AppKey).
    // Reconstruct that same frame locally; nothing is sent to the network.
    memcpy(context.accept, LMIC.frame, LMIC.dataLen);
    mbedtls_aes_context aes;
    mbedtls_aes_init(&aes);
    int result = mbedtls_aes_setkey_dec(&aes, appKey, 128);
    for (size_t offset = 1; result == 0 && offset < LMIC.dataLen; offset += 16) {
        result = mbedtls_aes_crypt_ecb(&aes, MBEDTLS_AES_DECRYPT,
                                     LMIC.frame + offset, context.accept + offset);
    }
    mbedtls_aes_free(&aes);
    if (result != 0) return false;
    context.nextNonce = LMIC.devNonce;
    context.length = LMIC.dataLen;
    return true;
}

inline bool restoreJoinKeys(const JoinContext& context, const lmic_t& saved) {
    if (context.length != 17 && context.length != 33) return false;
    uint8_t clear[33];
    const uint16_t nextNonce = LMIC.devNonce;
    LMIC.devNonce = context.nextNonce;
    // This decoder only authenticates/decrypts and derives the private keys;
    // it does not join, reset counters, modify channels, or queue radio work.
    const auto result = LMIC_SecureElement_Default_decodeJoinAccept(
        context.accept, context.length, clear, LMIC_SecureElement_JoinFormat_JoinRequest10);
    LMIC.devNonce = nextNonce;
    if (result != LMIC_SecureElement_Error_OK) return false;
    uint32_t netid, address;
    uint8_t nwk[16], app[16];
    LMIC_getSessionKeys(&netid, &address, nwk, app);
    return memcmp(nwk, saved.nwkKey, sizeof(nwk)) == 0
        && memcmp(app, saved.artKey, sizeof(app)) == 0;
}
}
