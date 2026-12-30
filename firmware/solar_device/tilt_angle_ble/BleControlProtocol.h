#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string.h>

// Authenticated store-and-forward BLE control. Advertising frames fit 31 bytes.
namespace BleControl {
constexpr uint8_t DownlinkPort = 43, AckPort = 31;
constexpr uint8_t Interval = 0xC1, IntervalAck = 0xC2;
constexpr uint8_t Sleep = 0xC3, SleepAck = 0xC4;
constexpr uint8_t Message = 0xD1, MessageStart = 0xD2, MessagePart = 0xD3, MessageAck = 0xD4;
constexpr size_t FrameSize = 24, BodySize = 16, MaxMessage = 29, MaxCommand = 51, Slots = 8;
constexpr uint64_t MaxSequence = 0xFFFFFFFFFFFFULL;

inline uint64_t sequence(const uint8_t* frame) {
    uint64_t value = 0;
    for (size_t i=7;i<13;++i) value = (value<<8)|frame[i];
    return value;
}
inline uint32_t argument(const uint8_t* frame) {
    return (uint32_t(frame[13])<<16)|(uint32_t(frame[14])<<8)|frame[15];
}
inline uint16_t checksum(const uint8_t* data, size_t length) {
    uint16_t crc=0xFFFF;
    for (size_t i=0;i<length;++i) {
        crc ^= uint16_t(data[i])<<8;
        for (unsigned b=0;b<8;++b) crc = crc&0x8000 ? uint16_t((crc<<1)^0x1021) : uint16_t(crc<<1);
    }
    return crc;
}
inline bool identityValid(const uint8_t* frame) {
    bool zero=true,ff=true;
    for (size_t i=1;i<7;++i) {zero &= frame[i]==0;ff &= frame[i]==0xFF;}
    return !zero && !ff && sequence(frame)>0;
}
inline bool valid(const uint8_t* frame,size_t length) {
    if (!frame || length<22 || !identityValid(frame)) return false;
    if (frame[0]==Message) return frame[13]>0 && frame[13]<=MaxMessage && length==size_t(22+frame[13]);
    if (length!=FrameSize) return false;
    if (frame[0]==Interval || frame[0]==IntervalAck || frame[0]==Sleep || frame[0]==SleepAck) return argument(frame)>=1;
    if (frame[0]==MessageStart) return frame[13]>0 && frame[13]<=MaxMessage && frame[14]==0 && frame[15]==0;
    if (frame[0]==MessagePart) return frame[13]<(MaxMessage+1)/2;
    if (frame[0]==MessageAck) return frame[13]>0 && frame[13]<=MaxMessage;
    return false;
}
inline bool ackMatches(const uint8_t* command,size_t length,const uint8_t* ack) {
    if (!valid(command,length) || !valid(ack,FrameSize)
        || memcmp(command+1,ack+1,12)!=0) return false;
    if (command[0]==Interval) return ack[0]==IntervalAck && argument(command)==argument(ack);
    if (command[0]==Sleep) return ack[0]==SleepAck && argument(command)==argument(ack);
    if (command[0]!=Message || ack[0]!=MessageAck || ack[13]!=command[13]) return false;
    return checksum(command+14,command[13])==uint16_t((uint16_t(ack[14])<<8)|ack[15]);
}

struct Entry {
    uint8_t length=0;
    uint8_t command[MaxCommand]={};
    uint8_t ack[FrameSize]={};
    bool acknowledged=false;
    uint8_t part=0;
};
struct Queue {
    uint32_t magic=0x434D4431;
    Entry entries[Slots];
    size_t cursor=0;
    bool accept(const uint8_t* frame,size_t length) {
        if (!valid(frame,length) || (frame[0]!=Interval && frame[0]!=Sleep && frame[0]!=Message)) return false;
        size_t slot=Slots,spare=Slots;
        for (size_t i=0;i<Slots;++i) {
            if (!entries[i].length) spare=i;
            else if (memcmp(entries[i].command+1,frame+1,6)==0) {slot=i;break;}
        }
        if (slot==Slots) slot=spare;
        if (slot==Slots) return false;
        Entry& entry=entries[slot];
        if (entry.length) {
            if (sequence(frame)<sequence(entry.command)) return false;
            if (sequence(frame)==sequence(entry.command))
                return length==entry.length && memcmp(frame,entry.command,length)==0;
        }
        entry=Entry{};entry.length=uint8_t(length);memcpy(entry.command,frame,length);
        return true;
    }
    bool acknowledge(const uint8_t* frame) {
        for (auto& entry:entries) {
            if (entry.length && ackMatches(entry.command,entry.length,frame)) {
                if(entry.acknowledged && memcmp(entry.ack,frame,FrameSize)==0)return false;
                memcpy(entry.ack,frame,FrameSize);entry.acknowledged=true;return true;
            }
        }
        return false;
    }
    // Caller signs the synthesized BLE frame before advertising it.
    bool nextBroadcast(uint8_t* frame) {
        for (size_t offset=0;offset<Slots;++offset) {
            size_t i=(cursor+offset)%Slots;Entry& entry=entries[i];
            if (!entry.length || entry.acknowledged) continue;
            memcpy(frame,entry.command,FrameSize);
            if (entry.command[0]==Message) {
                memset(frame+13,0,3);
                if (entry.part==0) {frame[0]=MessageStart;frame[13]=entry.command[13];}
                else {
                    frame[0]=MessagePart;frame[13]=entry.part-1;
                    const size_t index=(entry.part-1)*2;
                    frame[14]=entry.command[14+index];
                    frame[15]=index+1<entry.command[13] ? entry.command[15+index] : 0;
                }
                entry.part=(entry.part+1)%(1+(entry.command[13]+1)/2);
            }
            cursor=(i+1)%Slots;return true;
        }
        return false;
    }
    bool nextAck(uint8_t* frame,size_t& slot) const {
        for(size_t i=0;i<Slots;++i) if(entries[i].length && entries[i].acknowledged) {
            memcpy(frame,entries[i].ack,FrameSize);slot=i;return true;
        }
        return false;
    }
    void sent(size_t slot,uint64_t counter) {
        if(slot<Slots && entries[slot].acknowledged && sequence(entries[slot].command)==counter) entries[slot]=Entry{};
    }
};

// Retained in RTC memory across sensor deep sleep, so long messages can arrive
// over several wake windows. Every fragment is authenticated before ingestion.
struct MessageBuffer {
    uint64_t counter=0;
    uint16_t received=0;
    uint8_t length=0;
    uint8_t bytes[MaxMessage]={};
    bool ingest(const uint8_t* frame) {
        if (frame[0]==MessageStart) {
            if (counter!=sequence(frame)) {counter=sequence(frame);received=0;length=frame[13];memset(bytes,0,sizeof(bytes));}
            return length==frame[13];
        }
        if (frame[0]!=MessagePart || !length || counter!=sequence(frame) || frame[13]>=(length+1)/2) return false;
        const size_t index=frame[13]*2;
        bytes[index]=frame[14];if(index+1<length)bytes[index+1]=frame[15];
        received |= uint16_t(1)<<frame[13];return true;
    }
    bool complete() const {return length && received==uint16_t((uint16_t(1)<<((length+1)/2))-1);}
};
}
