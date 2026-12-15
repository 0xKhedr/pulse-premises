#include <assert.h>
#include "../ble_gateway/BleRelayProtocol.h"
int main() {
    uint8_t frame[BleRelay::FrameSize] = {0xB2,1,2,3,4,5,6};
    frame[12] = 1; frame[13] = uint8_t(-59);
    assert(BleRelay::valid(frame, sizeof(frame)));
    BleRelay::Queue queue;
    assert(queue.ingest(frame,sizeof(frame),-65,1000));
    assert(!queue.ingest(frame,sizeof(frame),-50,2000)); // repeats cannot refresh age/RSSI
    uint8_t relay[BleRelay::RelaySize]; size_t slot;
    assert(queue.next(relay,slot,3000));
    assert(relay[0]==0xB2 && int8_t(relay[24])==-65 && relay[26]==2);
    frame[12] = 2;
    assert(queue.ingest(frame,sizeof(frame),-60,4000));
    queue.sent(slot,1); // in-flight older TX must not discard the newer sample
    assert(queue.next(relay,slot,5000) && BleRelay::sequence(relay)==2);
    queue.sent(slot,2);
    assert(!queue.next(relay,slot,6000));
    frame[12] = 3; frame[14] = 1;
    assert(!queue.ingest(frame,sizeof(frame),-60,7000));
    frame[14] = 0; frame[13] = uint8_t(-19);
    assert(!BleRelay::valid(frame,sizeof(frame)));
    frame[13] = uint8_t(-59);
    assert(queue.ingest(frame,sizeof(frame),-60,8000));
    assert(!queue.next(relay,slot,8000+BleRelay::MaxAgeMs+1));
    uint8_t identity[6] = {1,2,3,4,5,7};
    BleRelay::body(frame,identity,10,235,110);
    assert(BleRelay::valid(frame,sizeof(frame))); // existing B1 sensors still work
}
