"""Host simulations of the actual deep-sleep/session code, without a radio."""

from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
FOLDER = ROOT / "firmware/lilygo_epaper_node"

LMIC_STUB = r'''
#pragma once
#include <cstdint>
#include <cstring>
#define ARDUINO_LMIC_VERSION_CALC(a,b,c,d) ((a)*10000+(b)*100+(c))
#define ARDUINO_LMIC_VERSION ARDUINO_LMIC_VERSION_CALC(TEST_LMIC_MAJOR,0,1,0)
#define US_PER_OSTICK 16
#define MAX_BANDS 3
#define LMIC_ENABLE_DeviceTimeReq 1
using ostime_t = int32_t;
struct osjob_t { osjob_t* next; void (*func)(osjob_t*); ostime_t deadline; };
struct lmic_client_data_t { int clockError; void* context; };
struct band_t { ostime_t avail; int txcap; };
enum {
    OP_JOINING=1, OP_REJOIN=2, OP_TXRXPEND=4, OP_TXDATA=8, OP_POLL=16,
    OP_UNJOIN=32, OP_SCAN=64, OP_TRACK=128, OP_LINKDEAD=256, OP_RNDTX=512,
    OP_NEXTCHNL=1024, OP_SHUTDOWN=2048,
    lmic_EngineUpdateState_idle=0, lmic_RequestTimeState_idle=0
};
struct lmic_t {
    lmic_client_data_t client;
    osjob_t osjob;
#if TEST_LMIC_MAJOR >= 6
    osjob_t osjob_defer;
    ostime_t nextRxTime;
#endif
    struct { void* pFrame; void* pRadioDoneJob; } radio;
    uint8_t engineUpdateState, pendTxLen, dataBeg, dataLen, txrxFlags;
    uint32_t opmode, netid, devaddr, seqnoUp, seqnoDn;
    uint8_t nwkKey[16], artKey[16];
    uint16_t devNonce;
    uint8_t frame[256];
    ostime_t txend, rxtime, globalDutyAvail;
    band_t bands[MAX_BANDS];
    uint32_t channelFreq[16], dn2Freq, netDeviceTime;
    uint16_t channelMap;
    uint8_t datarate, rxDelay, rx1DrOffset, dn2Dr, adrEnabled, dnConf;
    uint8_t pendMacData[15], pendMacLen, txDeviceTimeReqState;
};
extern lmic_t LMIC;
extern ostime_t tickNow;
extern uint8_t cryptoNwk[16], cryptoApp[16];
inline ostime_t os_getTime() { return tickNow; }
inline void LMIC_getSessionKeys(uint32_t* netid, uint32_t* address, uint8_t* nwk, uint8_t* app) {
    *netid=LMIC.netid; *address=LMIC.devaddr;
    memcpy(nwk, cryptoNwk, 16); memcpy(app, cryptoApp, 16);
}
'''

SECURE_ELEMENT_STUB = r'''
#pragma once
enum LMIC_SecureElement_JoinFormat_t { LMIC_SecureElement_JoinFormat_JoinRequest10=0 };
enum LMIC_SecureElement_Error_t { LMIC_SecureElement_Error_OK=0, BadKey=1 };
extern "C" {
typedef LMIC_SecureElement_Error_t LMIC_SecureElement_decodeJoinAccept_t(
    const uint8_t*, uint8_t, uint8_t*, LMIC_SecureElement_JoinFormat_t);
}
'''

AES_STUB = r'''
#pragma once
#define MBEDTLS_AES_DECRYPT 0
struct mbedtls_aes_context {};
inline void mbedtls_aes_init(mbedtls_aes_context*) {}
inline void mbedtls_aes_free(mbedtls_aes_context*) {}
inline int mbedtls_aes_setkey_dec(mbedtls_aes_context*, const uint8_t*, unsigned bits) {
    return bits==128 ? 0 : -1;
}
inline int mbedtls_aes_crypt_ecb(mbedtls_aes_context*, int mode, const uint8_t* input, uint8_t* output) {
    if (mode!=MBEDTLS_AES_DECRYPT) return -1;
    for (unsigned i=0; i<16; ++i) output[i]=~input[i];
    return 0;
}
'''

DECODER_STUB = r'''
#if TEST_LMIC_MAJOR >= 6
extern bool keyRestoreFails;
extern "C" inline LMIC_SecureElement_Error_t LMIC_SecureElement_Default_decodeJoinAccept(
    const uint8_t* encrypted, uint8_t length, uint8_t* clear, LMIC_SecureElement_JoinFormat_t) {
    if (keyRestoreFails || LMIC.devNonce!=2) return BadKey;
    assert(length==17 || length==33);
    assert(encrypted[0]==0x20 && encrypted[1]==uint8_t(~0x42));
    clear[0]=encrypted[0];
    for (unsigned i=1; i<length; ++i) clear[i]=~encrypted[i];
    memset(cryptoNwk,0,16); memset(cryptoApp,0,16);
    cryptoNwk[0]=1; cryptoNwk[1]=2; cryptoNwk[2]=3;
    cryptoApp[0]=4; cryptoApp[1]=5; cryptoApp[2]=6;
    return LMIC_SecureElement_Error_OK;
}
#endif
'''

GLOBALS = r'''
#include <cassert>
#include <initializer_list>
#include <cstring>
#include <cstdio>
#include <sys/time.h>
#include "DisplayMessage.h"
#include "LmicSleepSession.h"
lmic_t LMIC = {};
ostime_t tickNow = 100;
uint8_t cryptoNwk[16] = {1,2,3}, cryptoApp[16] = {4,5,6};
bool keyRestoreFails = false;
''' + DECODER_STUB


def compile_and_run(tmp_path, source, major=6):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    (tmp_path / "lmic.h").write_text(LMIC_STUB, encoding="utf-8")
    secure = tmp_path / "se/i"
    secure.mkdir(parents=True, exist_ok=True)
    (secure / "lmic_secure_element_interface.h").write_text(SECURE_ELEMENT_STUB, encoding="utf-8")
    aes = tmp_path / "mbedtls"
    aes.mkdir(exist_ok=True)
    (aes / "aes.h").write_text(AES_STUB, encoding="utf-8")
    cpp = tmp_path / "sleep_test.cpp"
    cpp.write_text(source, encoding="utf-8")
    executable = tmp_path / "sleep_test.exe"
    subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror", f"-DTEST_LMIC_MAJOR={major}",
        "-I", str(tmp_path), "-I", str(FOLDER), str(cpp), "-o", str(executable),
    ], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)


@pytest.mark.parametrize("major", [4, 6])
def test_retains_negotiated_session_and_rebases_duty_cycle(tmp_path, major):
    compile_and_run(tmp_path, GLOBALS + r'''
int main() {
    using namespace EpaperSleep;
    assert(remainingMs(100, 50) == 50);
    assert(remainingMs(100, 101) == 0);
    assert(remainingMs(100, UINT32_MAX - 50) == 151);
    assert(rebaseTicks(2000,1000,5,8000,16) == 505);
    assert(rebaseTicks(2000,1000,5,15999,16) == 6); // round conservatively
    assert(rebaseTicks(2000,1000,5,16000,16) == 5);
    assert(rebaseTicks(999,1000,5,0,16) == 5);
    assert(rebaseTicks(100,UINT32_MAX-99,5,1600,16) == 105);
    assert(rebaseTicks(2000,1000,5,86400000000ULL,16) == 5); // 24-hour sleep
    LMIC.netid=13; LMIC.devaddr=0x26012345; LMIC.seqnoUp=2345; LMIC.seqnoDn=67;
    LMIC.channelFreq[9]=867900000; LMIC.channelMap=0x27F;
    LMIC.rxDelay=3; LMIC.rx1DrOffset=2; LMIC.dn2Dr=3; LMIC.dn2Freq=869525000;
    LMIC.datarate=5; LMIC.adrEnabled=1; LMIC.dnConf=0x20;
    LMIC.pendMacData[0]=0x03; LMIC.pendMacLen=1;
    LMIC.osjob.next=&LMIC.osjob;
#if TEST_LMIC_MAJOR >= 6
    LMIC.osjob_defer.next=&LMIC.osjob;
#endif
    LMIC.radio.pFrame=&LMIC; LMIC.radio.pRadioDoneJob=&LMIC.osjob;
    LMIC.client.context=&LMIC;
    LMIC.engineUpdateState=2; LMIC.opmode=OP_RNDTX|OP_TXRXPEND;
    LMIC.globalDutyAvail=ostime_t(uint32_t(tickNow)+625000); // 10 s remaining
    LMIC.bands[0].avail=ostime_t(uint32_t(tickNow)+1250000); // 20 s remaining
    LMIC.bands[1].avail=tickNow-1; LMIC.bands[0].txcap=100;
    LMIC.netDeviceTime=123; LMIC.txDeviceTimeReqState=2;
    LmicSleepSession::Session snapshot;
#if TEST_LMIC_MAJOR >= 6
    LMIC.dataLen=33; LMIC.devNonce=2; LMIC.frame[0]=0x20; LMIC.frame[1]=0x42;
    uint8_t appKey[16]={};
    assert(LmicSleepSession::rememberJoin(snapshot.join,appKey));
    assert(snapshot.join.length==33 && snapshot.join.nextNonce==2);
    LMIC.devNonce=88; // restore must not replace the current session nonce
#endif
    LmicSleepSession::capture(snapshot);
    assert(snapshot.mac.nwkKey[0]==1 && snapshot.mac.artKey[0]==4);
    LMIC={}; LMIC.client.clockError=99; tickNow=10;
    memset(cryptoNwk,0,16); memset(cryptoApp,0,16);
    assert(LmicSleepSession::restore(snapshot,15000000ULL));
    assert(LMIC.devaddr==0x26012345 && LMIC.seqnoUp==2345 && LMIC.seqnoDn==67);
    assert(LMIC.channelFreq[9]==867900000 && LMIC.channelMap==0x27F);
    assert(LMIC.rxDelay==3 && LMIC.rx1DrOffset==2 && LMIC.dn2Dr==3 && LMIC.dn2Freq==869525000);
    assert(LMIC.datarate==5 && LMIC.adrEnabled==1 && LMIC.dnConf==0x20);
    assert(LMIC.pendMacLen==1 && LMIC.pendMacData[0]==0x03);
    assert(LMIC.globalDutyAvail==tickNow);
    assert(LMIC.bands[0].avail==tickNow+312500 && LMIC.bands[1].avail==tickNow);
    assert(LMIC.bands[0].txcap==100);
    assert(!LMIC.osjob.next && !LMIC.radio.pFrame);
#if TEST_LMIC_MAJOR >= 6
    assert(!LMIC.osjob_defer.next && LMIC.nextRxTime==tickNow);
#endif
    assert(!LMIC.radio.pRadioDoneJob && !LMIC.client.context && LMIC.client.clockError==99);
    assert(LMIC.opmode==(OP_RNDTX|OP_NEXTCHNL) && LMIC.engineUpdateState==0);
    assert(LMIC.netDeviceTime==0 && LMIC.txDeviceTimeReqState==0);
#if TEST_LMIC_MAJOR >= 6
    assert(cryptoNwk[0]==1 && cryptoApp[0]==4);
    assert(LMIC.devNonce==88);
    keyRestoreFails=true;
    assert(!LmicSleepSession::restore(snapshot,15000000ULL));
#endif
}
''', major)


def test_sleep_cycle_retains_panel_and_blocks_sleep_during_radio_activity(tmp_path):
    sketch = (FOLDER / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    state_code = sketch[sketch.index("struct SleepState {"):sketch.index("static void serviceRadioWhileDisplayBusy")]
    compile_and_run(tmp_path, GLOBALS + r'''
#define RTC_DATA_ATTR
#define NICKNAME_MAX_LENGTH 48
#define F(x) x
#define ESP_SLEEP_WAKEUP_TIMER 1
#define ESP_OK 0
#define WIFI_OFF 0
struct OtaaCredentials { uint8_t joinEui[8], appKey[16], devEui[8]; };
OtaaCredentials otaaCredentials = {};
char nickname[49]="office";
bool nicknameUplinkPending=false;
uint16_t uplinksSinceNickname=59;
uint32_t uptimeBaseMs=0, clockMs=5000, nextUplinkAt=65000, epaperNotBefore=0;
bool resumedFromSleep=false, sendScheduled=true, setupRefreshWaiting=false;
uint32_t txIntervalSeconds=60;
EpaperMessage::State epaperState;
char shownEpaperStatus[67]="";
osjob_t sendjob={};
int wakeReason=1, timerResult=0;
bool critical=false;
uint64_t timerUs=0;
int64_t wallUs=5000000;
unsigned sleeps=0, shutdowns=0, hibernations=0;
uint32_t millis() { return clockMs; }
uint32_t uptimeMs() { return uptimeBaseMs+millis(); }
uint8_t currentSpreadingFactor() { return 7; }
int esp_sleep_get_wakeup_cause() { return wakeReason; }
int sec2osticks(int seconds) { return seconds*62500; }
bool os_queryTimeCriticalJobs(int) { return critical; }
int esp_sleep_enable_timer_wakeup(uint64_t us) { timerUs=us; return timerResult; }
void LMIC_shutdown() { ++shutdowns; }
void os_clearCallback(osjob_t*) {}
void btStop() {}
struct { void mode(int) {} } WiFi;
struct { void hibernate() { ++hibernations; } } panel;
auto* epaper = &panel;
struct { void println(const char*) {} template<class... T> void printf(const char*,T...) {} void flush() {} } Serial;
struct Slept {};
void esp_deep_sleep_start() { ++sleeps; throw Slept(); }
int fakeGettimeofday(timeval* now, void*) {
    now->tv_sec=wallUs/1000000; now->tv_usec=wallUs%1000000; return 0;
}
#define gettimeofday fakeGettimeofday
''' + state_code + r'''
int main() {
    LMIC.devaddr=0x26012345; LMIC.seqnoUp=42; LMIC.seqnoDn=9; LMIC.datarate=5;
    LMIC.dataLen=17; LMIC.devNonce=2; LMIC.frame[0]=0x20; LMIC.frame[1]=0x42;
    assert(LmicSleepSession::rememberJoin(sleepState.session.join,otaaCredentials.appKey));
    strcpy(epaperState.desired.text,"Keep this message");
    epaperState.rendered(epaperState.desired,5000);
    buildEpaperStatus(shownEpaperStatus,sizeof(shownEpaperStatus),20);
    for (uint32_t flag : { OP_JOINING,OP_REJOIN,OP_TXRXPEND,OP_TXDATA,OP_POLL,OP_UNJOIN,OP_SCAN,OP_TRACK }) {
        LMIC.opmode=flag; sleepIfIdle(); assert(sleeps==0);
    }
    LMIC.opmode=0; critical=true; sleepIfIdle(); assert(sleeps==0);
    critical=false; sendScheduled=false; sleepIfIdle(); assert(sleeps==0);
    sendScheduled=true; timerResult=-1; sleepIfIdle(); assert(sleeps==0 && shutdowns==0);
    timerResult=0;
    try { sleepIfIdle(); assert(false); } catch (Slept&) {}
    assert(sleeps==1 && shutdowns==1 && hibernations==1 && timerUs==60000000);
    // Boot-time state starts over, RTC memory and the physical panel survive.
    wallUs+=60000000; clockMs=100; uptimeBaseMs=0;
    epaperState={}; shownEpaperStatus[0]=0; sendScheduled=false; LMIC={};
    nicknameUplinkPending=true; uplinksSinceNickname=0;
    restoreSleepState(); validateRestoredIdentity();
    assert(resumedFromSleep && sendScheduled && uptimeMs()==65000);
    assert(uplinksSinceNickname==59 && !nicknameUplinkPending);
    assert(epaperState.hasShown && strcmp(epaperState.shown.text,"Keep this message")==0);
    assert(!epaperState.due(uptimeMs()) && nextDisplayWaitMs()==86400000-60000);
    assert(EpaperSleep::remainingMs(nextUplinkAt,uptimeMs())==0);
    assert(LmicSleepSession::restore(sleepState.session,sleepElapsedUs));
    assert(LMIC.seqnoUp==42 && LMIC.seqnoDn==9);
    // A deferred message wakes for its refresh even with a 24-hour poll rate.
    strcpy(epaperState.desired.text,"New downlink");
    nextUplinkAt=uptimeMs()+86400000;
    try { sleepIfIdle(); assert(false); } catch (Slept&) {}
    assert(timerUs==120000000 && sleeps==2);
    // Timer wakes must not silently reuse a session for changed credentials.
    otaaCredentials.appKey[0]=99; validateRestoredIdentity(); assert(!resumedFromSleep);
    otaaCredentials.appKey[0]=0;
    sleepRecord[0]^=1; restoreSleepState(); assert(!resumedFromSleep); // checksum
    sleepRecord[0]^=1; wakeReason=0; restoreSleepState(); assert(!resumedFromSleep); // cold reset
}
''')


def test_oled_has_no_rendering_or_driver_dependency():
    sketch = (FOLDER / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    assert "Adafruit_SSD1306" not in sketch
    assert "display.display()" not in sketch
    assert "Wire.write(uint8_t(0xAE))" in sketch
    assert "!resumedFromSleep && strlen(nickname) && renameRequested()" in sketch
