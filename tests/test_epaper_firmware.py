"""Exercise actual display payload validation and refresh scheduling on a host."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("has_color", [False, True], ids=["monochrome", "three_color"])
def test_epaper_renders_normal_and_fast_text_ports_and_logo_layers(tmp_path, has_color):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    folder = ROOT / "firmware/lilygo_epaper_node"
    sketch = (folder / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    start = sketch.index("static void drawEpaperBody(")
    draw = sketch[start:sketch.index("static void refreshEpaperIfDue()", start)]
    source = tmp_path / "epaper_render.cpp"
    source.write_text(r'''
#include <cassert>
#include <cstdint>
#include <string>
#include <vector>
#include "DisplayMessage.h"
#include "EpaperLayout.h"
#include "EpaperConfig.h"
constexpr uint16_t GxEPD_BLACK = 0, GxEPD_WHITE = 0xffff, GxEPD_RED = 0xf800;
const int FreeMonoBold12pt7b = 12, FreeMonoBold9pt7b = 9;
constexpr int GUC_LOGO_W = 80, GUC_LOGO_H = 80;
const uint8_t guc_logo_black[] = {1}, guc_logo_red[] = {2};
struct Bitmap { const uint8_t* data; uint16_t color; };
struct Display {
    struct { bool hasColor = TEST_HAS_COLOR; } epd2;
    uint16_t ink = GxEPD_BLACK;
    const int* font = nullptr;
    std::vector<Bitmap> bitmaps;
    std::vector<uint16_t> bodyColors;
    std::vector<std::string> labels;
    std::string body;
    int width() { return 400; }
    void fillScreen(uint16_t color) { assert(color == GxEPD_WHITE); }
    void setTextColor(uint16_t color) { ink = color; }
    void setFont(const int* value) { font = value; }
    void setTextSize(int) {}
    void setCursor(int, int) {}
    void print(const char* value) { assert(ink == GxEPD_BLACK); labels.emplace_back(value); }
    void drawBitmap(int x, int y, const uint8_t* data, int w, int h, uint16_t color) {
        assert(x == 320 && y == 10 && w == 80 && h == 80);
        bitmaps.push_back({data, color});
    }
    void write(char value) {
        assert(font == &FreeMonoBold12pt7b || font == &FreeMonoBold9pt7b);
        body += value; bodyColors.push_back(ink);
    }
    void drawFastHLine(int, int y, int w, uint16_t color) {
        assert(y == 278 && w == 400 && color == GxEPD_BLACK);
    }
} screen;
Display* epaper = &screen;
''' + draw + r'''
int main() {
    for (uint8_t port : {20, 21, 22, 23}) {
        for (const char* text : {"Office closed", "1\n2\n3\n4\n5\n6\n7\n8"}) {
            screen = {};
            EpaperMessage::Message message;
            assert(EpaperMessage::decode(port, reinterpret_cast<const uint8_t*>(text),
                                         std::string(text).size(), message));
            drawEpaperBody(message, "Status");
            const uint16_t accent = TEST_HAS_COLOR ? GxEPD_RED : GxEPD_BLACK;
            assert(screen.bitmaps.size() == 2);
            assert(screen.bitmaps[0].data == guc_logo_black && screen.bitmaps[0].color == GxEPD_BLACK);
            assert(screen.bitmaps[1].data == guc_logo_red && screen.bitmaps[1].color == accent);
            assert(screen.body == (std::string(text) == "Office closed" ? "Office closed" : "12345678"));
            for (uint16_t color : screen.bodyColors) {
                assert(color == ((port == 21 || port == 23) ? accent : GxEPD_BLACK));
            }
            assert(screen.labels == std::vector<std::string>({EPAPER_ROOM, EPAPER_NAME, EPAPER_ROLE, "Status"}));
        }
    }
}
''', encoding="utf-8")
    executable = tmp_path / "epaper_render.exe"
    subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        f"-DTEST_HAS_COLOR={int(has_color)}", "-I", str(folder),
        str(source), "-o", str(executable),
    ], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)


def test_port_selects_refresh_waveform_and_respects_radio_and_sleep_limits(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    folder = ROOT / "firmware/lilygo_epaper_node"
    sketch = (folder / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    start = sketch.index("static void refreshEpaperIfDue()")
    refresh = sketch[start:sketch.index("void do_send(osjob_t* j)", start)]
    source = tmp_path / "epaper_waveform.cpp"
    source.write_text(r'''
#include <cassert>
#include <cstring>
#include <vector>
#include "DisplayMessage.h"
#define F(x) x
constexpr unsigned OP_TXRXPEND=1, OP_JOINING=2, OP_TXDATA=4, OP_POLL=8;
struct { unsigned devaddr=1, opmode=0; } LMIC;
struct { void println(const char*) {} } Serial;
uint8_t epaperPanelSetting=5;
uint32_t now=0;
bool critical=false, setupWaiting=false;
uint32_t uptimeMs() { return now; }
unsigned sec2osticks(unsigned seconds) { return seconds; }
bool os_queryTimeCriticalJobs(unsigned) { return critical; }
unsigned setupRefreshWaitMs() { return setupWaiting ? 1 : 0; }
void buildEpaperStatus(char* output, size_t, uint8_t) { strcpy(output,"JOINED"); }
EpaperMessage::State epaperState;
char shownEpaperStatus[67]={};
struct Display {
    struct {
        bool fast=false;
        void selectFastFullUpdate(bool value) { fast=value; }
    } epd2;
    std::vector<bool> modes;
    unsigned sleeps=0;
    void setFullWindow() {}
    void firstPage() { modes.push_back(epd2.fast); }
    bool nextPage() { return false; }
    void hibernate() { ++sleeps; }
} screen;
Display* epaper=&screen;
void drawEpaperBody(const EpaperMessage::Message&, const char*) {}
''' + refresh + r'''
void select(uint8_t port, const char* text="Message") {
    assert(EpaperMessage::decode(port,reinterpret_cast<const uint8_t*>(text),strlen(text),epaperState.desired));
}
int main() {
    for (uint8_t panel : {1,3,5}) {
        epaperPanelSetting=panel;
        epaperState={}; screen={}; shownEpaperStatus[0]=0; now=0;
        // Alternating the same text's ports must switch the actual driver mode.
        for (uint8_t port : {20,22,21,23,20}) {
            select(port);
            refreshEpaperIfDue();
            assert(screen.modes.back()==(panel!=1 && (port==22 || port==23)));
            assert(epaperState.shown.port==port);
            assert(screen.sleeps==screen.modes.size());
            now+=EpaperMessage::MinimumRefreshMs;
        }
        select(23); refreshEpaperIfDue();
        const auto count=screen.modes.size();
        // A new fast message still respects the existing 180-second minimum.
        select(22); now+=EpaperMessage::MinimumRefreshMs-1;
        refreshEpaperIfDue(); assert(screen.modes.size()==count);
        ++now;
        critical=true; refreshEpaperIfDue(); assert(screen.modes.size()==count);
        critical=false;
        setupWaiting=true; refreshEpaperIfDue(); assert(screen.modes.size()==count);
        setupWaiting=false;
        for (unsigned flag : {OP_TXRXPEND,OP_JOINING,OP_TXDATA,OP_POLL}) {
            LMIC.opmode=flag; refreshEpaperIfDue(); assert(screen.modes.size()==count);
        }
        LMIC.opmode=0; LMIC.devaddr=0;
        refreshEpaperIfDue(); assert(screen.modes.size()==count);
        LMIC.devaddr=1;
        refreshEpaperIfDue(); assert(screen.modes.size()==count+1);
        assert(screen.modes.back()==(panel!=1));
        // The unchanged screen's daily maintenance uses a normal full refresh.
        now+=EpaperMessage::MaintenanceRefreshMs;
        refreshEpaperIfDue(); assert(screen.modes.size()==count+2);
        assert(!screen.modes.back());
        select(23,"Next message"); now+=EpaperMessage::MinimumRefreshMs;
        refreshEpaperIfDue(); assert(screen.modes.back()==(panel!=1));
    }
}
''', encoding="utf-8")
    executable = tmp_path / "epaper_waveform.exe"
    compiled = subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        "-I", str(folder), str(source), "-o", str(executable),
    ], capture_output=True, text=True)
    assert compiled.returncode == 0, compiled.stderr
    result = subprocess.run([str(executable)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_epaper_message_and_refresh_state(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    source = tmp_path / "epaper_test.cpp"
    source.write_text(r'''
#include <cassert>
#include <cstring>
#include "DisplayMessage.h"
#include "EpaperLayout.h"
using namespace EpaperMessage;
bool text(uint8_t port, const char* value, Message& output) {
    return decode(port, reinterpret_cast<const uint8_t*>(value), strlen(value), output);
}
int main() {
    Message m;
    assert(text(20, "Room 308\r\nMeeting at 14:00", m));
    assert(m.port == 20 && strcmp(m.text, "Room 308\nMeeting at 14:00") == 0);
    assert(text(21, "Closed", m) && m.port == 21);
    assert(text(22, "Fast black", m) && m.port == 22);
    assert(text(23, "Fast red", m) && m.port == 23);
    assert(!fastRefresh(20) && !fastRefresh(21));
    assert(fastRefresh(22) && fastRefresh(23));
    assert(!redText(20) && !redText(22) && redText(21) && redText(23));
    const Message saved = m;
    const uint8_t invalidPorts[] = {0, 19, 24, 42, 223};
    for (uint8_t port : invalidPorts) {
        assert(!text(port, "Closed", m) && equal(m, saved));
    }
    assert(!decode(20, nullptr, 1, m) && equal(m, saved));
    assert(!text(20, "bad\ttext", m) && equal(m, saved));
    assert(!text(20, "bad\rtext", m));
    assert(!text(20, "\xD8\xB9", m)); // unsupported UTF-8
    const uint8_t zero[] = {'a', 0, 'b'};
    assert(!decode(20, zero, sizeof(zero), m));
    char maximum[53]; memset(maximum, 'A', 52); maximum[52] = 0;
    assert(!text(20, maximum, m));
    maximum[51] = 0;
    assert(text(20, maximum, m) && strlen(m.text) == 51);
    assert(text(20, "1\n2\n3\n4\n5\n6\n7\n8", m));
    assert(!text(20, "1\n2\n3\n4\n5\n6\n7\n8\n9", m));
    assert(text(20, "123456789012345678901234567890\n2\n3\n4\n5\n6\n7\n8", m));
    assert(!text(20, "123456789012345678901234567890X\n2\n3\n4\n5\n6\n7\n8", m));
    State state;
    assert(state.due(0));
    state.rendered(state.desired, 1000);
    assert(!state.due(1000 + MinimumRefreshMs)); // unchanged
    assert(!state.due(1000 + MinimumRefreshMs - 1, true)); // footer respects limit
    assert(state.due(1000 + MinimumRefreshMs, true)); // changed footer only
    assert(EpaperLayout::useLargeBody("Out of Office"));
    assert(EpaperLayout::useLargeBody("1\n2\n3\n4\n5"));
    assert(!EpaperLayout::useLargeBody("1\n2\n3\n4\n5\n6"));
    // The 29th character wraps in the reference font; use the smaller font
    // when that wrap would push a valid legacy message past the footer.
    assert(EpaperLayout::useLargeBody("1234567890123456789012345678\n2\n3\n4\n5"));
    assert(!EpaperLayout::useLargeBody("12345678901234567890123456789\n2\n3\n4\n5"));
    text(20, "New message", state.desired);
    assert(!state.due(1000 + MinimumRefreshMs - 1));
    assert(state.due(1000 + MinimumRefreshMs));
    state.rendered(state.desired, 200000);
    assert(!state.due(200000 + MinimumRefreshMs)); // duplicate
    text(21, "New message", state.desired); // color alone is a change
    assert(state.due(200000 + MinimumRefreshMs));
    state.desired = state.shown; // pending change cancelled
    assert(!state.due(200000 + MinimumRefreshMs));
    assert(state.due(200000 + MaintenanceRefreshMs));
    state.rendered(state.desired, UINT32_MAX - 1000);
    text(20, "Across timer wrap", state.desired);
    assert(!state.due(1000));
    assert(state.due(MinimumRefreshMs));
    // If another message arrives while refreshing, rendered() records the
    // actual snapshot rather than falsely acknowledging the new desired body.
    Message snapshot = state.desired;
    text(21, "Later message", state.desired);
    state.rendered(snapshot, 300000);
    assert(!equal(state.desired, state.shown));
    assert(state.due(300000 + MinimumRefreshMs));
    // Mode alone is a meaningful update, including after retained-state restore.
    text(20, "Same text", state.desired);
    state.rendered(state.desired, 500000);
    text(22, "Same text", state.desired);
    State restored = state;
    assert(!equal(restored.desired, restored.shown));
    assert(!restored.due(500000 + MinimumRefreshMs - 1));
    assert(restored.due(500000 + MinimumRefreshMs));
    assert(decode(20, nullptr, 0, m) && m.text[0] == 0);
}
''', encoding="utf-8")
    executable = tmp_path / "epaper_test.exe"
    subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        "-I", str(ROOT / "firmware/lilygo_epaper_node"),
        str(source), "-o", str(executable),
    ], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)


def test_epaper_polls_without_sensors_and_retries_rejected_uplinks(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    folder = ROOT / "firmware/lilygo_epaper_node"
    sketch = (folder / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    start = sketch.index("void do_send(osjob_t* j) {")
    send = sketch[start:sketch.index("void onEvent (ev_t ev)", start)]
    source = tmp_path / "epaper_poll.cpp"
    harness = r'''
#include <cassert>
#include <cstring>
#include <vector>
#include "DisplayMessage.h"
#define ENABLE_OLED 0
#define F(x) x
#define LORA_PORT_NICKNAME 10
#define LORA_PORT_DATA 20
#define LMIC_ERROR_SUCCESS 0
struct osjob_t {};
osjob_t sendjob;
bool ready = true;
bool nicknameUplinkPending = false;
char nickname[49] = "display_308";
EpaperMessage::State epaperState;
unsigned retries = 0, schedules = 0, sends = 0;
uint8_t sentPort = 0;
std::vector<uint8_t> sent;
int result = 0;
bool LMIC_queryTxReady() { return ready; }
int os_getTime() { return 100; }
int sec2osticks(int seconds) { return seconds * 1000; }
void os_setTimedCallback(osjob_t*, int when, void (*)(osjob_t*)) {
    assert(when == 1100); ++retries;
}
void scheduleNextUplink() { ++schedules; }
int LMIC_setTxData2(uint8_t port, uint8_t* bytes, size_t size, uint8_t confirmed) {
    assert(confirmed == 0); ++sends; sentPort = port;
    sent.assign(bytes, bytes + size); return result;
}
struct {
    void println(const char*) {}
    template<typename T> void print(T) {}
} Serial;
'''
    scenarios = r'''
int main() {
    do_send(&sendjob);
    assert(sends == 1 && sentPort == 20 && sent == std::vector<uint8_t>({1, 0, 20}));
    epaperState.hasShown = true; epaperState.shown.port = 21;
    do_send(&sendjob);
    assert(sent == std::vector<uint8_t>({1, 1, 21}));
    ready = false; do_send(&sendjob);
    assert(sends == 2 && retries == 1);
    ready = true; nicknameUplinkPending = true; result = -1;
    do_send(&sendjob);
    assert(nicknameUplinkPending && schedules == 1);
    result = 0; do_send(&sendjob);
    assert(!nicknameUplinkPending && sentPort == 10);
    assert(std::string(sent.begin(), sent.end()) == nickname);
    result = -1; do_send(&sendjob);
    assert(schedules == 2 && sentPort == 20);
}
'''
    source.write_text('#include <string>\n' + harness + send + scenarios, encoding="utf-8")
    executable = tmp_path / "epaper_poll.exe"
    subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Wno-unused-parameter", "-Werror",
        "-I", str(folder), str(source), "-o", str(executable),
    ], check=True, capture_output=True, text=True)
    subprocess.run([str(executable)], check=True, capture_output=True, text=True)
