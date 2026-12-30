#include "../solar_device/main_node_ble/RelayBatch.h"
#include <assert.h>

int main() {
    RelayBatch::Clock schedule;
    schedule.reset(0xfffffff0u, 30);
    assert(!schedule.take(29984));
    assert(schedule.take(32484));
    assert(!schedule.take(62483));
    assert(schedule.take(62484));
    assert(schedule.take(152484));
    assert(!schedule.take(152485));
    BleRelay::Queue queue;
    RelayBatch::Batch batch;
    uint8_t id[6] = {1}, frame[24] = {}, out[255], port;
    for (unsigned i = 0; i < 32; ++i) {
        id[5] = i;
        BleRelay::meterBody(frame, id, i + 1, 1848);
        assert(queue.ingest(frame, 24, -58, 1000));
    }
    batch.capture(queue, 3500);
    batch.localBytes = 8;
    const uint8_t probes[] = {1, 103, 0, 200, 2, 103, 0, 215};
    memcpy(batch.local, probes, 8);
    assert(batch.pack(out, RelayBatch::capacity(0,255), port, 3500) == 36);
    assert(out[0] == 0xd2 && port == 33 && out[35] == 2 && out[33] == uint8_t(-58));
    // Retrying the same snapshot after rejection must not consume anything.
    assert(batch.pack(out, 63, port, 3500) == 63 && batch.inFlight == 2);
    assert(!memcmp(out + 1, probes, 8) && out[9] == 0xb4 && out[36] == 0xb4);
    BleRelay::meterBody(frame, id, 100, 1999);
    assert(queue.ingest(frame, 24, -60, 3600));
    batch.complete(queue);
    unsigned forwarded = 2;
    while (batch.pending()) {
        const size_t bytes = batch.pack(out, RelayBatch::capacity(5,255), port, 5000);
        assert(port == 33 && out[0] == 0xd0 && bytes <= 222 && bytes == 1 + 27 * batch.inFlight);
        forwarded += batch.inFlight;
        batch.complete(queue);
    }
    assert(forwarded == 32);
    batch.capture(queue, 5100);
    assert(batch.pack(out, 36, port, 5100) == 27 && port == 30 && BleRelay::sequence(out) == 100);
    batch.complete(queue);
    batch.capture(queue, 5500);
    assert(!batch.pending());
    batch.localBytes = 4;
    assert(batch.pack(out, 36, port, 5500) == 4 && port == 1 && !memcmp(out, probes, 4));
}
