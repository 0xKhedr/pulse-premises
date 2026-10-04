import hashlib
import hmac
import shutil
import subprocess
from pathlib import Path

import pytest

from tools.generate_ble_credentials import generate

ROOT = Path(__file__).resolve().parents[1]
GATEWAY = ROOT / "firmware/lilygo_ble_gateway"
SENSOR = ROOT / "firmware/lilygo_environment_ble_node"


def test_ble_protocol_and_bounded_latest_sample_queue(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    source = tmp_path / "ble_test.cpp"
    source.write_text(r'''
#include <cassert>
#include "BleRelayProtocol.h"
using namespace BleRelay;
int main() {
    static_assert(FrameSize+2+2+3==31,"Fits a legacy BLE advertisement with flags");
    static_assert(RelaySize<=51,"Fits the smallest supported EU868 application payload");
    uint8_t id[6]={0xAA,0xBB,0xCC,0xDD,0xEE,1}, frame[FrameSize]={}, relay[RelaySize];
    body(frame,id,0x010203040506ULL,-45,95);
    assert(valid(frame,sizeof(frame)) && sequence(frame)==0x010203040506ULL);
    assert(frame[13]==0xFF && frame[14]==0xD3 && frame[15]==95);
    Queue queue;
    assert(queue.ingest(frame,sizeof(frame),-65,1000));
    assert(!queue.ingest(frame,sizeof(frame),-65,5000)); // duplicate does not renew age
    size_t slot;
    assert(queue.next(relay,slot,6000));
    assert(relay[24]==uint8_t(-65) && relay[25]==0 && relay[26]==5);
    // Failed radio queueing leaves the selected sample pending for retry.
    assert(queue.next(relay,slot,7000));
    const uint64_t sent=sequence(relay);
    body(frame,id,sent+1,235,100);
    assert(queue.ingest(frame,sizeof(frame),-60,7500));
    queue.sent(slot,sent); // a newer sample arriving while TX completes survives
    assert(queue.next(relay,slot,8000) && sequence(relay)==sent+1);
    queue.sent(slot,sent+1);
    assert(!queue.next(relay,slot,9000));
    body(frame,id,sent+2,235,100);
    assert(queue.ingest(frame,sizeof(frame),-65,10000));
    assert(!queue.next(relay,slot,10000+MaxAgeMs+1));
    // Fixed 32-entry capacity; no unbounded allocation or starvation.
    Queue full;
    for (unsigned i=0;i<Slots;++i) { id[5]=i; body(frame,id,1,0,0); assert(full.ingest(frame,sizeof(frame),-50,0)); }
    id[5]=99; body(frame,id,1,0,0); assert(!full.ingest(frame,sizeof(frame),-50,0));
    for (unsigned i=0;i<Slots;++i) { assert(full.next(relay,slot,1)); full.sent(slot,1); }
    assert(!full.next(relay,slot,2));
    assert(full.ingest(frame,sizeof(frame),-50,MaxAgeMs+1));
    Queue wrap;
    assert(wrap.ingest(frame,sizeof(frame),-50,UINT32_MAX-999));
    assert(wrap.next(relay,slot,1000) && relay[26]==2);
    assert(!wrap.next(relay,slot,MaxAgeMs+1000));
    frame[15]=201; assert(!valid(frame,sizeof(frame)));
    assert(!valid(nullptr,FrameSize));
}
''', encoding="utf-8")
    executable = tmp_path / "ble_test.exe"
    subprocess.run([compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror", "-I", str(GATEWAY), str(source), "-o", str(executable)], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)


def test_both_sketches_share_protocol_and_secret_generation_is_idempotent(tmp_path, capsys):
    for name in ("BleRelayProtocol.h", "BleAuth.h", "BleScreen.h", "BleSetup.h"):
        assert (GATEWAY / name).read_bytes() == (SENSOR / name).read_bytes()
    env = tmp_path / ".env"
    env.write_text("LORAWAN_APP_KEY=do-not-change\n", encoding="utf-8")
    targets = generate(env, tmp_path / "firmware")
    first = env.read_text()
    generate(env, tmp_path / "firmware")
    assert env.read_text() == first and "LORAWAN_APP_KEY=do-not-change" in first
    assert targets[0].read_bytes() == targets[1].read_bytes()
    assert capsys.readouterr().out == ""
    key = first.split("BLE_RELAY_KEY=")[1].strip()
    assert len(bytes.fromhex(key)) == 32
    assert "ble_network_key.h" in (ROOT / ".dockerignore").read_text()
    assert "ble_network_key.h" in (ROOT / ".gitignore").read_text()


def test_sensor_reserves_monotonic_counter_ranges_before_broadcast(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required")
    sketch = (SENSOR / "lilygo_environment_ble_node.ino").read_text()
    actual = sketch[sketch.index("static bool reserveSequence("):sketch.index("static void coldBootConsole(")]
    harness = r'''
#include <cassert>
#include "BleRelayProtocol.h"
#define ESP_SLEEP_WAKEUP_TIMER 1
static uint64_t nextSequence=0, sequenceLimit=0, storedLimit=0;
static uint32_t sequenceMagic=0;
int wakeCause=0;
unsigned writes=0;
bool storageWorks=true;
int esp_sleep_get_wakeup_cause() { return wakeCause; }
struct Preferences {
    bool begin(const char*,bool) { return storageWorks; }
    uint64_t getULong64(const char*,uint64_t) { return storedLimit; }
    size_t putULong64(const char*,uint64_t value) { ++writes; storedLimit=value; return sizeof(uint64_t); }
    void end() {}
};
'''
    cases = r'''
int main() {
    uint64_t counter;
    assert(reserveSequence(counter) && counter==0 && writes==1 && storedLimit==256);
    wakeCause=ESP_SLEEP_WAKEUP_TIMER;
    for (unsigned i=1;i<256;++i) assert(reserveSequence(counter) && counter==i);
    assert(writes==1); // ordinary deep-sleep cycles do not wear flash
    assert(reserveSequence(counter) && counter==256 && writes==2 && storedLimit==512);
    wakeCause=0; // manual reset / power loss discards unused reserved counters
    assert(reserveSequence(counter) && counter==512 && storedLimit==768);
    storageWorks=false;
    assert(!reserveSequence(counter)); // cannot advertise with an unreserved value
    storageWorks=true;
    storedLimit=BleRelay::MaxSequence-255;
    assert(!reserveSequence(counter)); // no counter wrap/replay
    storedLimit=1024; sequenceMagic=0; wakeCause=ESP_SLEEP_WAKEUP_TIMER;
    assert(reserveSequence(counter) && counter==1024); // invalid RTC state uses NVS
}
'''
    source = tmp_path / "counter.cpp"
    source.write_text(harness + actual + cases)
    executable = tmp_path / "counter.exe"
    subprocess.run([compiler,"-std=c++11","-Wall","-Wextra","-Werror","-I",str(GATEWAY),str(source),"-o",str(executable)], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)


def test_real_firmware_hmac_wrapper_matches_platform_frame(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required")
    # Execute the actual signing/verifying wrapper against an independent
    # SHA-256 HMAC vector, substituting only mbedTLS's external primitive.
    key = bytes.fromhex("23" * 32)
    body = b"\xb1" + bytes.fromhex("AABBCCDDEE01") + (1).to_bytes(6,"big") + (235).to_bytes(2,"big",signed=True) + bytes([95])
    digest = hmac.new(key, body, hashlib.sha256).digest()
    include = tmp_path / "mbedtls"
    include.mkdir()
    (include / "md.h").write_text(r'''
#pragma once
#include <cassert>
#include <cstring>
#define MBEDTLS_MD_SHA256 1
struct mbedtls_md_info_t {};
inline const mbedtls_md_info_t* mbedtls_md_info_from_type(int) { static mbedtls_md_info_t info; return &info; }
int mbedtls_md_hmac(const mbedtls_md_info_t*, const unsigned char*, size_t, const unsigned char*, size_t, unsigned char*);
''')
    # A local copy ensures no private developer key can shadow the test header.
    for name in ("BleRelayProtocol.h", "BleAuth.h"):
        (tmp_path / name).write_bytes((GATEWAY / name).read_bytes())
    (tmp_path / "ble_network_key.h").write_text("static const uint8_t SBMS_BLE_KEY[32]={" + ",".join(map(str,key)) + "};")
    cpp = tmp_path / "auth.cpp"
    cpp.write_text("#include <cassert>\n#include <cstring>\n#include \"BleAuth.h\"\n"
                   + "const uint8_t expected[]={" + ",".join(map(str,body)) + "};\n"
                   + "const uint8_t digest[]={" + ",".join(map(str,digest)) + "};\n" + r'''
int mbedtls_md_hmac(const mbedtls_md_info_t*,const unsigned char* key,size_t nkey,const unsigned char* body,size_t n,unsigned char* output) {
    assert(nkey==32 && key[0]==0x23 && n==16);
    if (memcmp(body,expected,16)!=0) { memset(output,0,32); return 0; }
    memcpy(output,digest,32); return 0;
}
int main() {
    uint8_t frame[BleRelay::FrameSize]={}; memcpy(frame,expected,16);
    assert(BleRelay::sign(frame)); assert(memcmp(frame+16,digest,8)==0);
    assert(BleRelay::authenticated(frame,sizeof(frame)));
    frame[14]^=1; assert(!BleRelay::authenticated(frame,sizeof(frame)));
}
''')
    executable = tmp_path / "auth.exe"
    subprocess.run([compiler,"-std=c++11","-Wall","-Wextra","-Werror","-I",str(tmp_path),str(cpp),"-o",str(executable)], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)
