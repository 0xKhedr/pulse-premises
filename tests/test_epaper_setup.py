"""Exercise the e-paper setup page and saved panel selection on a host."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_three_remaining_options_keep_two_color_panels_and_use_old_four_for_bw(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    folder = ROOT / "firmware/lilygo_epaper_node"
    # Substitute only the library boundary; execute the actual driver factory.
    (tmp_path / "GxEPD2_3C.h").write_text(r'''
#pragma once
#include <cstdint>
struct GxEPD2_GFX { virtual ~GxEPD2_GFX() {} };
struct GxEPD2_420c { GxEPD2_420c(int, int, int, int) {} };
struct GxEPD2_420c_GDEY042Z98 { GxEPD2_420c_GDEY042Z98(int, int, int, int) {} };
template<class Driver, unsigned Height> struct GxEPD2_3C : GxEPD2_GFX {
    explicit GxEPD2_3C(Driver) {}
};
''', encoding="utf-8")
    (tmp_path / "GxEPD2_BW.h").write_text(r'''
#pragma once
#include "GxEPD2_3C.h"
struct GxEPD2_420_GDEY042T81 { GxEPD2_420_GDEY042T81(int, int, int, int) {} };
struct GxEPD2_420_GYE042A87 { GxEPD2_420_GYE042A87(int, int, int, int) {} };
template<class Driver, unsigned Height> struct GxEPD2_BW : GxEPD2_GFX {
    explicit GxEPD2_BW(Driver) {}
};
''', encoding="utf-8")
    source = tmp_path / "epaper_profiles.cpp"
    source.write_text(r'''
#include <cassert>
#include "EpaperDriver.h"
int main() {
    auto* first = createEpaperDisplay(1); // New 1 = old 1: color.
    auto* second = createEpaperDisplay(3); // New 2 = old 3: color.
    auto* third = createEpaperDisplay(5); // New 3 = old 4: black and white.
    assert((dynamic_cast<GxEPD2_3C<GxEPD2_420c, 300>*>(first)));
    assert((dynamic_cast<GxEPD2_3C<GxEPD2_420c_GDEY042Z98, 300>*>(second)));
    assert((dynamic_cast<GxEPD2_BW<GxEPD2_420_GDEY042T81, 300>*>(third)));
    assert(createEpaperDisplay(2) == nullptr && createEpaperDisplay(4) == nullptr);
    delete first; delete second; delete third;
}
''', encoding="utf-8")
    executable = tmp_path / "epaper_profiles.exe"
    compiled = subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        "-I", str(tmp_path), "-I", str(folder), str(source), "-o", str(executable),
    ], capture_output=True, text=True)
    assert compiled.returncode == 0, compiled.stderr
    result = subprocess.run([str(executable)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_panel_setup_persists_preselects_validates_and_restarts(tmp_path):
    compiler = shutil.which("g++")
    if not compiler:
        pytest.skip("g++ is required for the firmware simulation")
    folder = ROOT / "firmware/lilygo_epaper_node"
    sketch = (folder / "lilygo_epaper_node.ino").read_text(encoding="utf-8")
    settings = sketch[sketch.index("static bool nicknameIsAcceptable("):
                      sketch.index("static int credentialHexDigit(")]
    handlers = sketch[sketch.index("static void handleProvisionRoot()"):
                      sketch.index("// Blocks until setup is confirmed.")]
    source = tmp_path / "epaper_setup.cpp"
    source.write_text(r'''
#include <cassert>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include "EpaperConfig.h"
#define PROGMEM
#define FPSTR(x) x
#define NICKNAME_MAX_LENGTH 48
class String {
    std::string value;
public:
    String(const char* text = "") : value(text) {}
    String(const std::string& text) : value(text) {}
    String(unsigned number) : value(std::to_string(number)) {}
    size_t length() const { return value.size(); }
    const char* c_str() const { return value.c_str(); }
    char operator[](size_t index) const { return value[index]; }
    void trim() {
        const auto first = value.find_first_not_of(" \r\n\t");
        value = first == std::string::npos ? "" :
            value.substr(first, value.find_last_not_of(" \r\n\t") - first + 1);
    }
    void replace(const String& from, const String& to) {
        size_t at = 0;
        while ((at = value.find(from.value, at)) != std::string::npos) {
            value.replace(at, from.value.size(), to.value); at += to.value.size();
        }
    }
    String& operator+=(const String& other) { value += other.value; return *this; }
};
std::map<std::string, uint32_t> flash;
bool failOpen = false, failWrite = false, credentialsValid = true;
unsigned writes = 0, credentialSaves = 0, nicknameSaves = 0, restarts = 0, waited = 0;
struct Preferences {
    bool begin(const char* ns, bool) { assert(std::string(ns) == "sbms"); return !failOpen; }
    uint32_t getUInt(const char* key, uint32_t fallback) {
        return flash.count(key) ? flash[key] : fallback;
    }
    size_t putUInt(const char* key, uint32_t value) {
        ++writes;
        if (failWrite) return 0;
        flash[key] = value; return sizeof(uint32_t);
    }
    void end() {}
};
struct {
    std::map<std::string, String> args;
    int status = 0;
    std::string response;
    String arg(const char* key) { return args[key]; }
    void send(int code, const char*, const String& body) { status = code; response = body.c_str(); }
} provisioningServer;
char nickname[49] = "Office";
uint8_t DEVEUI[8] = {};
bool provisioningComplete = false;
void saveNickname(const String& name) {
    ++nicknameSaves; strcpy(nickname, name.c_str());
}
bool saveProvisionCredentials() {
    ++credentialSaves;
    if (!credentialsValid) provisioningServer.send(400, "text/plain", "Invalid credentials");
    return credentialsValid;
}
void delay(unsigned ms) { waited += ms; }
struct Restart {};
struct {
    void restart() {
        assert(provisioningServer.status == 200 && waited >= 1200);
        ++restarts; throw Restart();
    }
} ESP;
''' + settings + handlers + r'''
void submit(const char* panel, const char* name = "Office") {
    provisioningServer.args.clear();
    provisioningServer.args["nickname"] = name;
    if (panel) provisioningServer.args["epaper_panel"] = panel;
    provisioningComplete = false; waited = 0;
    try { handleProvisionSave(); } catch (Restart&) {}
}
void checkPage(unsigned panel) {
    handleProvisionRoot();
    assert(provisioningServer.status == 200);
    const auto& page = provisioningServer.response;
    assert(page.find("name=\"epaper_panel\"") != std::string::npos);
    assert(page.find("value='" + std::to_string(panel) + "'") != std::string::npos);
    assert(page.find("value=\"Office\"") != std::string::npos);
    assert(page.find("__PANEL__") == std::string::npos && page.find("__NICK__") == std::string::npos);
    for (unsigned option = 1; option <= 5; ++option) {
        const bool listed = page.find("<option value=\"" + std::to_string(option) + "\">") != std::string::npos;
        assert(listed == (option == 1 || option == 3 || option == 5));
    }
    assert(page.find("<option value=\"1\">Rev 2.1 color</option>") != std::string::npos);
    assert(page.find("<option value=\"3\">Rev 2.2 color</option>") != std::string::npos);
    assert(page.find("<option value=\"5\">Rev 2.2 black and white (GDEY042T81)</option>") != std::string::npos);
}
int main() {
    loadEpaperPanel(); assert(epaperPanelSetting == SBMS_EPAPER_PANEL);
    checkPage(SBMS_EPAPER_PANEL);
    // All three profiles are available from the same firmware. A change persists
    // before restart and is used after reboot, without changing the nickname.
    for (unsigned panel : {1u, 3u, 5u}) {
        const uint8_t old = epaperPanelSetting;
        const unsigned before = restarts;
        submit(std::to_string(panel).c_str());
        assert(provisioningServer.status == 200);
        assert(epaperPanelSetting == old); // Active driver changes only on reboot.
        assert(restarts == before + unsigned(old != panel));
        assert(provisioningComplete == (old == panel));
        loadEpaperPanel(); assert(epaperPanelSetting == panel);
        checkPage(panel);
        const unsigned priorWrites = writes;
        submit(std::to_string(panel).c_str());
        assert(writes == priorWrites && provisioningComplete && restarts == before + unsigned(old != panel));
    }
    const auto saved = flash;
    unsigned priorWrites = writes, priorNicknames = nicknameSaves, priorCredentials = credentialSaves;
    for (const char* bad : {"0", "2", "4", "6", "-1", "03", "260", "3junk", "3.0"}) {
        submit(bad);
        assert(provisioningServer.status == 400 && !provisioningComplete);
        assert(flash == saved && writes == priorWrites && nicknameSaves == priorNicknames);
        assert(credentialSaves == priorCredentials);
    }
    // Missing/blank selectors from older clients preserve the active setting.
    submit(nullptr); submit(" \t");
    assert(provisioningComplete && writes == priorWrites);
    submit("3", "bad <name>"); assert(provisioningServer.status == 400 && writes == priorWrites);
    credentialsValid = false; submit("3");
    assert(provisioningServer.status == 400 && !provisioningComplete && writes == priorWrites);
    credentialsValid = true;
    priorNicknames = nicknameSaves;
    const unsigned priorRestarts = restarts;
    failOpen = true; submit("3");
    assert(provisioningServer.status == 500 && !provisioningComplete && writes == priorWrites);
    failOpen = false; failWrite = true; submit("3");
    assert(provisioningServer.status == 500 && !provisioningComplete);
    assert(flash == saved && nicknameSaves == priorNicknames && restarts == priorRestarts);
    failWrite = false; submit(" 3 "); loadEpaperPanel(); assert(epaperPanelSetting == 3);
    // Reject corrupt/out-of-range NVS before narrowing to uint8_t.
    const uint32_t corruptSettings[] = {0, 2, 4, 6, 260, UINT32_MAX};
    for (uint32_t corrupt : corruptSettings) {
        flash["epaper_panel"] = corrupt; loadEpaperPanel();
        assert(epaperPanelSetting == SBMS_EPAPER_PANEL);
    }
    failOpen = true; epaperPanelSetting = 3; loadEpaperPanel();
    assert(epaperPanelSetting == SBMS_EPAPER_PANEL);
    // Nicknames set over Serial may contain HTML; prefill must escape it.
    strcpy(nickname, "A\"<&>"); handleProvisionRoot();
    assert(provisioningServer.response.find("value=\"A&quot;&lt;&amp;&gt;\"") != std::string::npos);
}
''', encoding="utf-8")
    executable = tmp_path / "epaper_portal.exe"
    compiled = subprocess.run([
        compiler, "-std=c++11", "-Wall", "-Wextra", "-Werror",
        "-I", str(folder), str(source), "-o", str(executable),
    ], capture_output=True, text=True)
    assert compiled.returncode == 0, compiled.stderr
    result = subprocess.run([str(executable)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
