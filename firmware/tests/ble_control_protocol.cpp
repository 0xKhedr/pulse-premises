#include <assert.h>
#include <string.h>
#include "../ble_gateway/BleControlProtocol.h"
using namespace BleControl;
static void header(uint8_t* frame,uint8_t kind,uint64_t sequence) {
    memset(frame,0,MaxCommand);frame[0]=kind;
    for(int i=1;i<7;++i)frame[i]=i;
    for(int i=12;i>=7;--i){frame[i]=sequence&0xFF;sequence>>=8;}
}
int main() {
    uint8_t command[MaxCommand];header(command,Interval,100);
    command[14]=1;command[15]=44; // 300 seconds
    assert(valid(command,24));assert(argument(command)==300);
    Queue queue;assert(queue.accept(command,24));
    uint8_t frame[MaxCommand]={};assert(queue.nextBroadcast(frame));assert(frame[0]==Interval);
    frame[0]=IntervalAck;assert(queue.acknowledge(frame));
    size_t slot;assert(queue.nextAck(frame,slot));
    assert(queue.accept(command,24)); // retry retains already received ack
    assert(queue.nextAck(frame,slot));
    uint8_t newer[MaxCommand];header(newer,Interval,101);newer[15]=60;
    assert(queue.accept(newer,24));queue.sent(slot,100);
    assert(!queue.nextAck(frame,slot));assert(queue.nextBroadcast(frame));assert(sequence(frame)==101);
    assert(!queue.accept(command,24)); // stale interval cannot replace newer command

    header(command,Message,102);const char* text="hello from the platform!";
    command[13]=uint8_t(strlen(text));memcpy(command+14,text,command[13]);
    assert(queue.accept(command,22+command[13]));
    MessageBuffer message;
    for(unsigned i=0;i<1+(strlen(text)+1)/2;++i){
        assert(queue.nextBroadcast(frame));assert(valid(frame,24));
        assert(message.ingest(frame));
    }
    assert(message.complete());assert(message.length==strlen(text));assert(memcmp(message.bytes,text,strlen(text))==0);
    header(frame,MessageAck,102);frame[13]=message.length;
    uint16_t crc=checksum(message.bytes,message.length);frame[14]=crc>>8;frame[15]=crc;
    assert(ackMatches(command,22+command[13],frame));
    frame[15]^=1;assert(!queue.acknowledge(frame));frame[15]^=1;
    assert(queue.acknowledge(frame));assert(queue.nextAck(frame,slot));queue.sent(slot,102);
    assert(!queue.nextBroadcast(frame));

    // All supported message sizes round-trip, with dropped fragments and repeated
    // start frames across wake windows; one-byte messages fit too.
    for(unsigned length=1;length<=MaxMessage;++length){
        Queue q;MessageBuffer receive;header(command,Message,1000+length);command[13]=length;
        for(unsigned i=0;i<length;++i)command[14+i]=uint8_t(i+32);
        assert(valid(command,22+length));assert(q.accept(command,22+length));
        for(unsigned cycle=0;cycle<4 && !receive.complete();++cycle)
            for(unsigned i=0;i<1+(length+1)/2;++i){
                assert(q.nextBroadcast(frame));
                if(cycle==0 && frame[0]==MessagePart && frame[13]%2==0)continue;
                assert(receive.ingest(frame));
            }
        assert(receive.complete());assert(memcmp(receive.bytes,command+14,length)==0);
    }
    assert(checksum(reinterpret_cast<const uint8_t*>("123456789"),9)==0x29B1);
    Queue full;
    for(size_t i=0;i<Slots;++i){header(command,Interval,1);command[6]=uint8_t(i+1);command[15]=30;assert(full.accept(command,24));}
    header(command,Interval,1);command[6]=99;command[15]=30;assert(!full.accept(command,24));
}
