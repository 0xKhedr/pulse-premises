"""Host checks for actual BLE OLED rendering and radio-safe refresh scheduling."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
GATEWAY = ROOT / "firmware/lilygo_ble_gateway"


def compile_and_run(tmp_path, code):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    source = tmp_path / "ble_screens.cpp"
    source.write_text(code, encoding="utf-8")
    binary = tmp_path / "ble_screens.exe"
    result = subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror", "-I", str(GATEWAY),
        str(source), "-o", str(binary),
    ], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    result = subprocess.run([str(binary)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


DISPLAY_SPY = r'''
#include <cassert>
#include <string>
#include <vector>
#include "BleScreen.h"
bool locked = false;
struct Display {
    unsigned frames = 0;
    std::vector<std::string> lines;
    std::string title;
    void clearDisplay() { assert(!locked); lines.clear(); title.clear(); }
    void setTextSize(int size) { assert(size == 1); }
    void setTextWrap(bool wrap) { assert(!wrap); }
    void fillRect(int x, int y, int w, int h, int color) {
        assert(x == 0 && y == 0 && w == 128 && h == 10 && color == 1);
    }
    void setTextColor(int) {}
    void setCursor(int x, int y) { assert(x >= 0 && x < 128 && y >= 0 && y + 8 <= 64); }
    void write(char c) { title += c; }
    void print(const char* text) { assert(strlen(text) <= 21); lines.emplace_back(text); }
    void display() { assert(!locked && lines.size() == 5); ++frames; }
} display;
'''


def test_oled_pages_keep_real_readings_ids_errors_and_queue_freshness(tmp_path):
    compile_and_run(tmp_path, DISPLAY_SPY + r'''
int main() {
    BleRelay::Queue queue;
    uint8_t id[6] = {0xAA,0xBB,0xCC,0xDD,0xEE,1}, frame[BleRelay::FrameSize] = {};
    BleRelay::body(frame, id, 1, -45, 95);
    assert(queue.ingest(frame, sizeof(frame), -65, UINT32_MAX-999));
    auto rx = BleScreen::reception(queue, 1000);
    assert(rx.sensors == 1 && rx.pending == 1 && rx.hasSample && rx.ageMs == 2000);
    auto page = BleScreen::gateway("Office BLE bridge", "0123456789ABCDEF", "JOINED",
        true, 7, true, 1500, 60, 1000, rx, false);
    BleScreen::draw(display, page);
    assert(display.lines[1] == "LoRa: JOINED" && display.lines[2] == "BLE: SCANNING");
    assert(display.lines[3] == "Sensors:1 Queue:1" && display.lines[4] == "TX:7 Next:1s");
    page = BleScreen::gateway("Office", "0123456789ABCDEF", "JOINED", false, 7,
        true, 1500, 60, 1000, rx, true);
    BleScreen::draw(display, page);
    assert(display.lines[0] == "EUI 0123456789ABCDEF");
    assert(display.lines[2] == "ID AABBCCDDEE01" && display.lines[4] == "T:-4.5C RH:47.5%");
    // A sent sample still counts as recently heard, but is no longer queued.
    uint8_t relay[BleRelay::RelaySize]; size_t slot;
    assert(queue.next(relay, slot, 1000)); queue.sent(slot, 1);
    rx = BleScreen::reception(queue, 1000);
    assert(rx.sensors == 1 && rx.pending == 0);
    rx = BleScreen::reception(queue, BleRelay::MaxAgeMs+1001);
    assert(!rx.hasSample && rx.sensors == 0 && rx.pending == 0);
    BleScreen::draw(display, BleScreen::gateway("Office", "0123456789ABCDEF", "JOINING",
        false, 0, false, 0, 86400, 1000, rx, true));
    assert(display.lines[2] == "No recent BLE samples" && display.lines[4].empty());
    BleScreen::draw(display, BleScreen::sensor("AABBCCDDEE01", "SHT30/31/35", true,
        23.5f, 47.5f, "BLE: ADVERTISING", 30));
    assert(display.lines[0] == "ID AABBCCDDEE01" && display.lines[2] == "T:23.5C RH:47.5%");
    BleScreen::draw(display, BleScreen::sensor("AABBCCDDEE01", "NOT DETECTED", false,
        0, 0, "Check sensor wiring", 86400));
    assert(display.lines[2] == "No valid reading" && display.lines[3] == "Check sensor wiring");
    BleScreen::draw(display, BleScreen::setup(false, "AABBCCDDEE01", "SBMS-BLE-DDEE01", "abcdefgh1234"));
    assert(display.lines[0] == "WiFi:SBMS-BLE-DDEE01");
    assert(display.lines[1] == "Pass:abcdefgh1234" && display.lines[2] == "Open 192.168.4.1");
    BleScreen::draw(display, BleScreen::gateway("A name longer than twenty one characters", "0123456789ABCDEF",
        "JOINED", true, UINT32_MAX, true, 1000+86400000, 86400, 1000, rx, false));
    assert(display.lines[0].size() == 21);
}
''')


def test_gateway_defers_oled_io_during_radio_activity_and_releases_queue_lock(tmp_path):
    sketch = (GATEWAY / "lilygo_ble_gateway.ino").read_text(encoding="utf-8")
    refresh = sketch[sketch.index("static void refreshGatewayScreen("):
                     sketch.index("class SensorScan")]
    compile_and_run(tmp_path, DISPLAY_SPY + r'''
#define OP_TXRXPEND 1
#define portENTER_CRITICAL(x) do { assert(!locked); locked = true; } while (0)
#define portEXIT_CRITICAL(x) do { assert(locked); locked = false; } while (0)
uint32_t now = 1000;
uint32_t millis() { return now; }
bool critical = false;
int sec2osticks(int seconds) { assert(seconds == 2); return seconds; }
bool os_queryTimeCriticalJobs(int) { return critical; }
struct { unsigned opmode = 0; } LMIC;
struct Scanner { bool isScanning() { return true; } } scan;
Scanner* scanner = &scan;
bool oledReady = false, scheduled = true;
uint32_t completedTransmissions = 0, nextSendAt = 61000, intervalSeconds = 60;
const char *nickname = "Bridge", *devEuiText = "0123456789ABCDEF", *radioState = "JOINED";
BleRelay::Queue samples;
''' + refresh + r'''
int main() {
    refreshGatewayScreen(); assert(display.frames == 0);
    oledReady = true; LMIC.opmode = OP_TXRXPEND;
    refreshGatewayScreen(); assert(display.frames == 0);
    LMIC.opmode = 0; critical = true;
    refreshGatewayScreen(); assert(display.frames == 0);
    critical = false; refreshGatewayScreen(); assert(display.frames == 1 && !locked);
    now = 1999; refreshGatewayScreen(); assert(display.frames == 1);
    now = 2000; refreshGatewayScreen(); assert(display.frames == 2);
    now = UINT32_MAX-999; refreshGatewayScreen(); assert(display.frames == 3);
    now = 1000; refreshGatewayScreen(); assert(display.frames == 4);
}
''')
