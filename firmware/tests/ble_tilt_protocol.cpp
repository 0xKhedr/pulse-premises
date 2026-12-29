#include <assert.h>
#include <string.h>
#include "../solar_device/main_node_ble/BleRelayProtocol.h"
#include "../solar_device/main_node_ble/BleScreen.h"

int main() {
    const uint8_t identity[] = {0xA1,0xB2,0xC3,0xD4,0xE5,0xF6};
    uint8_t frame[BleRelay::FrameSize] = {};
    BleRelay::tiltBody(frame, identity, 42, 123, -45);
    // Shared interoperability vector used by the Pulse decoder test.
    const uint8_t expected[] = {0xB3,0xA1,0xB2,0xC3,0xD4,0xE5,0xF6,
                               0,0,0,0,0,42,0x07,0xBF,0xD3};
    assert(memcmp(frame, expected, sizeof(expected)) == 0);
    assert(BleRelay::valid(frame, sizeof(frame)));
    const int16_t angles[] = {-1800, -1, 0, 1, 1800};
    for (auto pitch : angles) for (auto roll : angles) {
        BleRelay::tiltBody(frame, identity, 42, pitch, roll);
        assert(BleRelay::valid(frame, sizeof(frame)));
        assert(BleRelay::pitch(frame) == pitch && BleRelay::roll(frame) == roll);
    }
    BleRelay::tiltBody(frame, identity, 42, 1801, 0);
    assert(!BleRelay::valid(frame, sizeof(frame)));
    BleRelay::tiltBody(frame, identity, 42, 0, -1801);
    assert(!BleRelay::valid(frame, sizeof(frame)));
    BleRelay::tiltBody(frame, identity, 42, 123, -45);
    BleRelay::Queue queue;
    assert(queue.ingest(frame, sizeof(frame), -65, 1000));
    assert(!queue.ingest(frame, sizeof(frame), -50, 2000));
    uint8_t relay[BleRelay::RelaySize]; size_t slot;
    assert(queue.next(relay, slot, 3000));
    assert(memcmp(frame, relay, sizeof(frame)) == 0);
    assert(int8_t(relay[24]) == -65 && relay[25] == 0 && relay[26] == 2);
    auto rx = BleScreen::reception(queue, 3000);
    auto page = BleScreen::gateway("Solar", "JOINED", true, rx, 1, "22.5 C", "Missing");
    assert(!strcmp(page.title, "Solar"));
    assert(strstr(page.rows[0], "Wired") && strstr(page.rows[0], "1/2"));
    assert(strstr(page.rows[1], "22.5 C") && strstr(page.rows[2], "Missing"));
    assert(strstr(page.rows[3], "BLE Scan  1") && strstr(page.rows[4], "12.3 R:-4.5"));
    assert(strstr(page.rows[5], "JOINED"));
    page = BleScreen::gateway("Solar", "JOIN FAILED", false, {}, 2, "21.5 C", "31.2 C");
    assert(strstr(page.rows[0], "2/2") && strstr(page.rows[3], "BLE Hold  0"));
    assert(!strcmp(page.rows[4], "No recent BLE samples"));
    assert(strstr(page.rows[5], "JOIN FAILED"));
    BleRelay::tiltBody(frame, identity, 43, -100, 200);
    assert(queue.ingest(frame, sizeof(frame), -60, 4000));
    queue.sent(slot, 42);
    assert(queue.next(relay, slot, 5000) && BleRelay::sequence(relay) == 43);
    assert(!queue.next(relay, slot, 4000 + BleRelay::MaxAgeMs + 1));
}
