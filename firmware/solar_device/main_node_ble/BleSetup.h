#pragma once
#include <Arduino.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>

// Kept identical in both standalone BLE sketch folders.
namespace BleSetup {
struct Credentials { uint8_t joinEui[8], appKey[16], devEui[8]; };

inline bool parseInterval(const char* text, uint32_t& seconds) {
    if (!text || !text[0]) return false;
    uint64_t value = 0;
    for (size_t i = 0; text[i]; ++i) {
        if (i >= 10 || text[i] < '0' || text[i] > '9') return false;
        value = value * 10 + uint64_t(text[i] - '0');
        if (value > 0xFFFFFFFFULL) return false;
    }
    if (value < 1) return false;
    seconds = uint32_t(value);
    return true;
}

inline bool validName(const String& name) {
    if (!name.length() || name.length() > 48) return false;
    for (size_t i = 0; i < name.length(); ++i) {
        const unsigned char c = name[i];
        if (!isalnum(c) && c != ' ' && c != '_' && c != '.' && c != '-' && c != '/' && c != '#') return false;
    }
    return true;
}

inline int hexDigit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

inline bool optionalHex(String text, uint8_t* bytes, size_t length, bool reverse) {
    text.trim();
    if (!text.length()) return true;
    if (text.length() != length * 2) return false;
    for (size_t i = 0; i < length; ++i) {
        const int high = hexDigit(text[i * 2]), low = hexDigit(text[i * 2 + 1]);
        if (high < 0 || low < 0) return false;
        bytes[reverse ? length - i - 1 : i] = uint8_t(high * 16 + low);
    }
    return true;
}

inline String escaped(String value) {
    value.replace("&", "&amp;"); value.replace("\"", "&quot;");
    value.replace("<", "&lt;"); value.replace(">", "&gt;");
    return value;
}

class Portal {
    bool gateway;
    WebServer server{80};
    bool complete = false;
    const char* storageNamespace() const { return gateway ? "sbms" : "sbms_ble"; }
    const char* intervalKey() const { return gateway ? "bridge_interval" : "interval"; }

    void root() {
        String page = F("<!doctype html><html lang=en><meta charset=utf-8>"
            "<meta name=viewport content='width=device-width,initial-scale=1'>"
            "<title>BLE device setup</title><style>"
            "body{font:16px system-ui;margin:0;background:#0f172a;color:#e2e8f0;padding:24px}"
            "main{max-width:480px;margin:auto}h1{font-size:24px}p{color:#cbd5e1;line-height:1.5}"
            "label{display:block;margin:18px 0 6px}input,button{box-sizing:border-box;width:100%;"
            "font:inherit;padding:12px;border:1px solid #475569;border-radius:8px;background:#1e293b;color:#fff}"
            "button{margin-top:24px;background:#2563eb;border:0;font-weight:600}small{color:#94a3b8}"
            "</style><main><h1>");
        page += gateway ? "BLE gateway setup" : "BLE sensor setup";
        page += "</h1><p>Device " + escaped(identity) + "</p><form method=post action=/save>";
        if (gateway) {
            page += "<label for=name>Gateway name</label><input id=name name=name maxlength=48 required value=\"";
            page += escaped(name) + "\">";
        }
        page += gateway ? "<label for=interval>Forwarding interval (seconds)</label>"
                        : "<label for=interval>Sampling interval (seconds)</label>";
        page += "<input id=interval name=interval type=number min=30 max=86400 step=1 required value=\"";
        page += String(interval) + "\"><p>Choose 30 to 86400 seconds.</p>";
        if (gateway) {
            page += F("<p>Optional LoRaWAN credentials. Leave fields blank to keep their current values.</p>"
                "<label for=dev>DevEUI (16 hex characters)</label>"
                "<input id=dev name=dev_eui maxlength=16 pattern='[0-9A-Fa-f]{16}' autocomplete=off>"
                "<label for=join>JoinEUI / AppEUI (16 hex characters)</label>"
                "<input id=join name=join_eui maxlength=16 pattern='[0-9A-Fa-f]{16}' autocomplete=off>"
                "<label for=key>AppKey (32 hex characters)</label>"
                "<input id=key name=app_key type=password maxlength=32 pattern='[0-9A-Fa-f]{32}' autocomplete=new-password>");
        } else {
            page += F("<p>The sensor broadcasts to your BLE gateway. Register the device ID above in Smart Building.</p>");
        }
        page += F("<button>Save and restart</button></form>"
                  "<p><small>To change these settings later, reset twice within three seconds.</small></p></main></html>");
        server.send(200, "text/html", page);
    }

    void save() {
        String intervalText = server.arg("interval"); intervalText.trim();
        uint32_t candidateInterval = 0;
        String candidateName = gateway ? server.arg("name") : String(""); candidateName.trim();
        Credentials candidate = credentials;
        if (!parseInterval(intervalText.c_str(), candidateInterval)) {
            server.send(400, "text/plain", "Use a whole number of seconds from 30 to 86400. Go back to retry.");
            return;
        }
        if (gateway && !validName(candidateName)) {
            server.send(400, "text/plain", "Use a name of 1 to 48 characters with letters, numbers, space _ . - / #. Go back to retry.");
            return;
        }
        if (gateway && (!optionalHex(server.arg("dev_eui"), candidate.devEui, 8, true)
            || !optionalHex(server.arg("join_eui"), candidate.joinEui, 8, true)
            || !optionalHex(server.arg("app_key"), candidate.appKey, 16, false))) {
            server.send(400, "text/plain", "Invalid LoRaWAN credentials. Leave fields blank to keep current values, or enter the required hex digits.");
            return;
        }
        Preferences prefs;
        if (!prefs.begin(storageNamespace(), false)) {
            server.send(500, "text/plain", "Cannot open settings. Go back to retry."); return;
        }
        bool saved = prefs.getUInt(intervalKey(), 0) == candidateInterval
            || prefs.putUInt(intervalKey(), candidateInterval) == sizeof(uint32_t);
        if (saved && gateway) {
            saved = prefs.getString("nick", "") == candidateName
                || prefs.putString("nick", candidateName) == candidateName.length();
            if (saved && memcmp(&candidate, &credentials, sizeof(candidate)) != 0)
                saved = prefs.putBytes("otaa_creds", &candidate, sizeof(candidate)) == sizeof(candidate);
        }
        if (saved && !prefs.getBool("ble_setup", false)) saved = prefs.putBool("ble_setup", true) == 1;
        prefs.end();
        if (!saved) { server.send(500, "text/plain", "Cannot save settings. Go back to retry."); return; }
        interval = candidateInterval;
        if (gateway) { name = candidateName; credentials = candidate; }
        server.send(200, "text/html", F("<meta name=viewport content='width=device-width,initial-scale=1'>"
            "<body style='font:18px system-ui;padding:24px'><h1>Saved</h1>Restarting with your settings. You can disconnect.</body>"));
        delay(1200);
        complete = true;
    }

public:
    String identity, name;
    uint32_t interval;
    Credentials credentials{};

    explicit Portal(bool isGateway) : gateway(isGateway), interval(isGateway ? 60 : 30) {}

    void load() {
        Preferences prefs;
        if (!prefs.begin(storageNamespace(), true)) return;
        const uint32_t stored = prefs.getUInt(intervalKey(), interval);
        if (stored >= 1) interval = stored;
        if (gateway) {
            String storedName = prefs.getString("nick", "");
            if (validName(storedName)) name = storedName;
            Credentials storedCredentials;
            if (prefs.getBytesLength("otaa_creds") == sizeof(storedCredentials)
                && prefs.getBytes("otaa_creds", &storedCredentials, sizeof(storedCredentials)) == sizeof(storedCredentials))
                credentials = storedCredentials;
        }
        prefs.end();
    }

    bool requested(bool timerWake, void (*startupWindow)() = nullptr) {
        Preferences prefs;
        if (!prefs.begin(storageNamespace(), false)) return true;
        const bool configured = prefs.getBool("ble_setup", false);
        if (!configured) { prefs.end(); return true; }
        if (timerWake) { prefs.end(); return false; }
        const bool interrupted = prefs.getBool("ble_setup_rst", false);
        const bool armed = prefs.putBool("ble_setup_rst", !interrupted) == 1;
        prefs.end();
        if (interrupted && armed) return true;
        Serial.println(F("[SETUP] Press RST again within 3 seconds to open Wi-Fi setup."));
        if (startupWindow) startupWindow(); else delay(3000);
        if (armed && prefs.begin(storageNamespace(), false)) { prefs.putBool("ble_setup_rst", false); prefs.end(); }
        return false;
    }

    bool run(void (*show)(const char*, const char*)) {
        char ssid[22], password[13];
        const char* alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
        const String suffix = identity.substring(identity.length() > 6 ? identity.length() - 6 : 0);
        snprintf(ssid, sizeof(ssid), "SBMS-%s-%s", gateway ? "GW" : "BLE", suffix.c_str());
        for (unsigned i = 0; i < 12; ++i) password[i] = alphabet[esp_random() % strlen(alphabet)];
        password[12] = 0;
        WiFi.mode(WIFI_AP);
        if (!WiFi.softAP(ssid, password)) { WiFi.mode(WIFI_OFF); return false; }
        Serial.printf("[SETUP] Wi-Fi: %s Password: %s Open http://192.168.4.1\n", ssid, password);
        if (show) show(ssid, password);
        complete = false;
        server.on("/", HTTP_GET, [this]() { root(); });
        server.on("/save", HTTP_POST, [this]() { save(); });
        server.onNotFound([this]() { root(); });
        server.begin();
        while (!complete) { server.handleClient(); delay(10); }
        server.stop();
        WiFi.softAPdisconnect(true);
        WiFi.mode(WIFI_OFF);
        return true;
    }
};
}
