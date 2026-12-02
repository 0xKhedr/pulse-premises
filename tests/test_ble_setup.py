"""Run the actual Wi-Fi setup portal with simulated HTTP, NVS and boot resets."""

import shutil
import subprocess
from pathlib import Path

import pytest

FOLDER = Path(__file__).resolve().parents[1] / "firmware/lilygo_ble_gateway"


def test_ble_setup_pages_validate_persist_and_reopen_without_changing_identity(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    (tmp_path / "Arduino.h").write_text(r'''
#pragma once
#include <cstdint>
#include <cstddef>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <string>
#include <cassert>
#define F(x) x
class String {
    std::string text;
public:
    String(const char* value = "") : text(value) {}
    String(const std::string& value) : text(value) {}
    String(unsigned long value) : text(std::to_string(value)) {}
    String(unsigned int value) : text(std::to_string(value)) {}
    size_t length() const { return text.size(); }
    const char* c_str() const { return text.c_str(); }
    char operator[](size_t i) const { return text[i]; }
    String substring(size_t from) const { return text.substr(from); }
    void toCharArray(char* out, size_t size) const { snprintf(out, size, "%s", text.c_str()); }
    void trim() {
        const auto first = text.find_first_not_of(" \r\n\t");
        text = first == std::string::npos ? "" : text.substr(first, text.find_last_not_of(" \r\n\t") - first + 1);
    }
    void replace(const String& from, const String& to) {
        size_t at = 0;
        while ((at = text.find(from.text, at)) != std::string::npos) {
            text.replace(at, from.text.size(), to.text); at += to.text.size();
        }
    }
    bool operator==(const String& other) const { return text == other.text; }
    String& operator+=(const String& other) { text += other.text; return *this; }
    friend String operator+(const String& a, const String& b) { return a.text + b.text; }
};
static uint32_t clockMs = 0, randomValue = 0;
inline void delay(unsigned ms) { clockMs += ms; }
inline uint32_t esp_random() { return ++randomValue; }
struct SerialType { void println(const char*) {} template<class... T> void printf(const char*, T...) {} } Serial;
''', encoding="utf-8")
    (tmp_path / "Preferences.h").write_text(r'''
#pragma once
#include "Arduino.h"
#include <map>
#include <vector>
struct Value { uint32_t number = 0; bool boolean = false; std::string text; std::vector<uint8_t> bytes; };
std::map<std::string, std::map<std::string, Value>> flash;
bool failOpen = false, failWrite = false;
unsigned writes = 0;
class Preferences {
    std::string ns;
public:
    bool begin(const char* name, bool) { ns = name; return !failOpen; }
    void end() {}
    uint32_t getUInt(const char* key, uint32_t fallback) {
        return flash[ns].count(key) ? flash[ns][key].number : fallback;
    }
    size_t putUInt(const char* key, uint32_t value) {
        ++writes; if (failWrite) return 0; flash[ns][key].number = value; return sizeof(uint32_t);
    }
    bool getBool(const char* key, bool fallback) {
        return flash[ns].count(key) ? flash[ns][key].boolean : fallback;
    }
    size_t putBool(const char* key, bool value) {
        ++writes; if (failWrite) return 0; flash[ns][key].boolean = value; return 1;
    }
    String getString(const char* key, const char* fallback) {
        return flash[ns].count(key) ? String(flash[ns][key].text) : String(fallback);
    }
    size_t putString(const char* key, const String& value) {
        ++writes; if (failWrite) return 0; flash[ns][key].text = value.c_str(); return value.length();
    }
    size_t getBytesLength(const char* key) { return flash[ns][key].bytes.size(); }
    size_t getBytes(const char* key, void* output, size_t n) {
        if (flash[ns][key].bytes.size() != n) return 0;
        memcpy(output, flash[ns][key].bytes.data(), n); return n;
    }
    size_t putBytes(const char* key, const void* bytes, size_t n) {
        ++writes; if (failWrite) return 0;
        const auto* first = static_cast<const uint8_t*>(bytes);
        flash[ns][key].bytes.assign(first, first+n); return n;
    }
};
''', encoding="utf-8")
    (tmp_path / "WebServer.h").write_text(r'''
#pragma once
#include "Arduino.h"
#include <map>
#include <deque>
#include <functional>
#define HTTP_GET 0
#define HTTP_POST 1
struct StopPortal {};
class WebServer;
WebServer* lastServer = nullptr;
std::deque<std::function<void(WebServer&)>> requests;
class WebServer {
public:
    std::map<std::string, std::function<void()>> routes;
    std::map<std::string, String> args;
    std::string response;
    int status = 0;
    explicit WebServer(int) {}
    void on(const char* path, int, std::function<void()> fn) { routes[path] = fn; }
    void onNotFound(std::function<void()>) {}
    void begin() { lastServer = this; }
    void stop() {}
    void handleClient() {
        if (requests.empty()) throw StopPortal();
        auto action = requests.front(); requests.pop_front(); action(*this);
    }
    String arg(const char* key) { return args[key]; }
    void send(int code, const char*, const String& body) { status = code; response = body.c_str(); }
};
''', encoding="utf-8")
    (tmp_path / "WiFi.h").write_text(r'''
#pragma once
#include "Arduino.h"
#define WIFI_AP 1
#define WIFI_OFF 0
bool wifiWorks = true;
struct {
    int state = WIFI_OFF;
    std::string ssid, password;
    void mode(int mode) { state = mode; }
    bool softAP(const char* name, const char* key) { ssid = name; password = key; return wifiWorks; }
    void softAPdisconnect(bool) {}
} WiFi;
''', encoding="utf-8")
    source = tmp_path / "ble_portal.cpp"
    source.write_text(r'''
#include "BleSetup.h"
std::string shownSsid, shownPassword;
void showSetup(const char* ssid, const char* password) { shownSsid = ssid; shownPassword = password; }
bool request(BleSetup::Portal& portal, const char* path, std::map<std::string, String> args = {}) {
    requests.clear();
    requests.push_back([=](WebServer& server) { server.args = args; server.routes.at(path)(); });
    try { return portal.run(showSetup); } catch (StopPortal&) { return false; }
}
struct Reset {};
void resetDuringWindow() { throw Reset(); }
int main() {
    BleSetup::Portal gateway(true);
    gateway.identity = "0123456789ABCDEF"; gateway.name = "Office bridge";
    for (unsigned i = 0; i < 16; ++i) gateway.credentials.appKey[i] = uint8_t(i+1);
    const auto original = gateway.credentials;
    assert(gateway.requested(false) && clockMs == 0);
    assert(!request(gateway, "/"));
    assert(lastServer->response.find("BLE gateway setup") != std::string::npos);
    assert(lastServer->response.find("value=\"Office bridge\"") != std::string::npos);
    assert(lastServer->response.find("name=app_key") != std::string::npos);
    assert(shownPassword.size() == 12 && WiFi.password == shownPassword && WiFi.state == WIFI_AP);
    const unsigned priorWrites = writes;
    for (const char* bad : {"", "29", "86401", "-1", "300x", "4294967296", "1e3", "30.5"}) {
        assert(!request(gateway, "/save", {{"name", "Office bridge"}, {"interval", bad}}));
        assert(lastServer->status == 400 && writes == priorWrites);
    }
    assert(!request(gateway, "/save", {{"name", "<bad>"}, {"interval", "60"}}));
    assert(lastServer->status == 400 && writes == priorWrites);
    assert(!request(gateway, "/save", {{"name", "Office bridge"}, {"interval", "60"},
        {"dev_eui", "1122334455667788"}, {"app_key", "bad"}}));
    assert(lastServer->status == 400 && writes == priorWrites && memcmp(&original, &gateway.credentials, sizeof(original)) == 0);
    // Blank credentials preserve existing values; saving shuts Wi-Fi down.
    assert(request(gateway, "/save", {{"name", " Office bridge "}, {"interval", "300"}, {"app_key", " \t"}}));
    assert(lastServer->status == 200 && gateway.interval == 300 && WiFi.state == WIFI_OFF);
    assert(flash["sbms"]["ble_setup"].boolean && flash["sbms"]["bridge_interval"].number == 300);
    assert(memcmp(&original, &gateway.credentials, sizeof(original)) == 0);
    const unsigned beforeDuplicate = writes;
    assert(request(gateway, "/save", {{"name", "Office bridge"}, {"interval", "300"}}));
    assert(writes == beforeDuplicate);
    // Credentials are parsed atomically in displayed byte order and retained.
    assert(request(gateway, "/save", {{"name", "Office bridge"}, {"interval", "300"},
        {"dev_eui", "1122334455667788"}, {"join_eui", "0123456789ABCDEF"},
        {"app_key", "FFEEDDCCBBAA99887766554433221100"}}));
    assert(gateway.credentials.devEui[0] == 0x88 && gateway.credentials.devEui[7] == 0x11);
    assert(gateway.credentials.joinEui[0] == 0xEF && gateway.credentials.appKey[0] == 0xFF);
    BleSetup::Portal rebooted(true); rebooted.load();
    assert(rebooted.interval == 300 && rebooted.name == String("Office bridge"));
    assert(memcmp(&rebooted.credentials, &gateway.credentials, sizeof(original)) == 0);
    // Timer wakes skip the reset window and NVS writes. An interrupted cold
    // window reopens setup without deleting the name or credentials.
    const unsigned beforeTimer = writes; const uint32_t beforeTime = clockMs;
    assert(!rebooted.requested(true) && writes == beforeTimer && clockMs == beforeTime);
    try { rebooted.requested(false, resetDuringWindow); assert(false); } catch (Reset&) {}
    assert(flash["sbms"]["ble_setup_rst"].boolean);
    BleSetup::Portal resetAgain(true); resetAgain.load();
    assert(resetAgain.requested(false) && !flash["sbms"]["ble_setup_rst"].boolean);
    assert(resetAgain.name == String("Office bridge"));
    const uint32_t beforeWindow = clockMs;
    assert(!resetAgain.requested(false) && clockMs - beforeWindow == 3000);
    // Device setup stores only its sample interval and commissioning flag;
    // existing monotonic counter reservations and gateway settings survive.
    flash["sbms_ble"]["seq_next"].number = 4096;
    BleSetup::Portal sensor(false); sensor.identity = "AABBCCDDEE01";
    assert(sensor.requested(false));
    assert(!request(sensor, "/"));
    assert(lastServer->response.find("BLE sensor setup") != std::string::npos);
    assert(lastServer->response.find("AABBCCDDEE01") != std::string::npos);
    assert(lastServer->response.find("name=app_key") == std::string::npos);
    assert(lastServer->response.find("name=name") == std::string::npos);
    assert(request(sensor, "/save", {{"interval", "86400"}}));
    BleSetup::Portal sensorRebooted(false); sensorRebooted.identity = "AABBCCDDEE01"; sensorRebooted.load();
    assert(sensorRebooted.interval == 86400 && !sensorRebooted.requested(true));
    assert(flash["sbms_ble"]["seq_next"].number == 4096 && flash["sbms"]["bridge_interval"].number == 300);
    assert(!request(sensorRebooted, "/"));
    assert(lastServer->response.find("value=\"86400\"") != std::string::npos);
    // Failed storage never closes the page or applies the candidate interval.
    failOpen = true;
    assert(!request(sensorRebooted, "/save", {{"interval", "30"}}) && lastServer->status == 500);
    assert(sensorRebooted.interval == 86400 && sensorRebooted.requested(true));
    failOpen = false; failWrite = true;
    assert(!request(sensorRebooted, "/save", {{"interval", "30"}}) && lastServer->status == 500);
    assert(sensorRebooted.interval == 86400 && flash["sbms_ble"]["interval"].number == 86400);
    failWrite = false;
    flash["sbms_ble"]["interval"].number = UINT32_MAX;
    BleSetup::Portal corrupt(false); corrupt.load(); assert(corrupt.interval == 30);
    wifiWorks = false; assert(!sensorRebooted.run(showSetup) && WiFi.state == WIFI_OFF);
}
''', encoding="utf-8")
    binary = tmp_path / "ble_portal.exe"
    result = subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        "-I", str(tmp_path), "-I", str(FOLDER), str(source), "-o", str(binary),
    ], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    result = subprocess.run([str(binary)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
