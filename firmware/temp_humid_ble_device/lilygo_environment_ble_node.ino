/* Real temperature/humidity over authenticated BLE advertisements.
 * ESP32, SDA21/SCL22; SHT2x/3x/4x, AHT10/20, BME280. OLED + Wi-Fi setup.
 * NimBLE-Arduino 2.5.x. A LilyGO bridge forwards these frames on FPort 30.
 */
#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>
#include <NimBLEDevice.h>
#include <esp_mac.h>
#include <esp_sleep.h>
#include <math.h>
#include <SHTSensor.h>
#include <Adafruit_AHTX0.h>
#include <Adafruit_BME280.h>
#include <Adafruit_SSD1306.h>
#include "BleAuth.h"
#include "BleScreen.h"
#include "BleSetup.h"

RTC_DATA_ATTR static uint64_t nextSequence = 0;
RTC_DATA_ATTR static uint64_t sequenceLimit = 0;
RTC_DATA_ATTR static uint32_t sequenceMagic = 0;
static uint32_t intervalSeconds = 30;
static BleSetup::Portal setupPortal(false);
static Adafruit_SSD1306 display(128, 64, &Wire, -1);
static bool oledReady = false;
static char sensorIdText[13] = "";
#ifndef SBMS_STATUS_LED_PIN
#define SBMS_STATUS_LED_PIN 25
#endif
struct ControlState {
    uint64_t sequence=0;
    uint32_t interval=30;
    uint32_t magic=0x424C4331;
    uint8_t kind=0, length=0;
    uint16_t checksum=0;
};
static ControlState controlState;
RTC_DATA_ATTR static BleControl::MessageBuffer incomingMessage;
static uint8_t sensorIdentity[6], receivedControl[BleControl::FrameSize];
static portMUX_TYPE controlLock=portMUX_INITIALIZER_UNLOCKED;
static bool controlPending=false;
static NimBLEAdvertising* advertiser=nullptr;
static uint32_t ackStartedAt=0;

static bool persistControl(const ControlState& state) {
    Preferences prefs;if (!prefs.begin("sbms_ble",false)) return false;
    const bool saved=prefs.putBytes("control",&state,sizeof(state))==sizeof(state);
    prefs.end();return saved;
}
static bool loadControl() {
    controlState.interval=intervalSeconds;
    Preferences prefs;if (!prefs.begin("sbms_ble",false)) return false;
    const size_t length=prefs.getBytesLength("control");
    const bool loaded=length==0 || (length==sizeof(controlState)
        && prefs.getBytes("control",&controlState,sizeof(controlState))==sizeof(controlState));
    prefs.end();
    if (!loaded || controlState.magic!=0x424C4331 || controlState.sequence>BleControl::MaxSequence
        || controlState.interval<30 || controlState.interval>86400) return false;
    intervalSeconds=controlState.interval;
    if (esp_sleep_get_wakeup_cause()!=ESP_SLEEP_WAKEUP_TIMER) incomingMessage=BleControl::MessageBuffer{};
    return true;
}
static void acknowledgeControl() {
    uint8_t manufacturer[BleControl::FrameSize+2]={0xFF,0xFF};
    auto* frame=manufacturer+2;
    frame[0]=controlState.kind==BleControl::Message ? BleControl::MessageAck : BleControl::IntervalAck;
    memcpy(frame+1,sensorIdentity,6);
    uint64_t sequence=controlState.sequence;
    for(int i=12;i>=7;--i){frame[i]=sequence&0xFF;sequence>>=8;}
    if(frame[0]==BleControl::IntervalAck) {
        frame[13]=controlState.interval>>16;frame[14]=controlState.interval>>8;frame[15]=controlState.interval;
    } else {
        frame[13]=controlState.length;frame[14]=controlState.checksum>>8;frame[15]=controlState.checksum;
    }
    if (!BleRelay::signBytes(frame,BleControl::BodySize)) return;
    advertiser->stop();
    NimBLEAdvertisementData data;data.setFlags(0x06);data.setManufacturerData(manufacturer,sizeof(manufacturer));
    if(advertiser->setAdvertisementData(data) && advertiser->start() && !ackStartedAt)ackStartedAt=millis();
}
static void processSensorControl() {
    uint8_t frame[BleControl::FrameSize];bool pending=false;
    portENTER_CRITICAL(&controlLock);
    if(controlPending){memcpy(frame,receivedControl,sizeof(frame));controlPending=false;pending=true;}
    portEXIT_CRITICAL(&controlLock);
    if(!pending)return;
    const uint64_t sequence=BleControl::sequence(frame);
    if(sequence<controlState.sequence)return;
    if(sequence==controlState.sequence) {
        if((frame[0]==BleControl::Interval && controlState.kind==BleControl::Interval && BleControl::argument(frame)==controlState.interval)
            || (frame[0]==BleControl::MessageStart && controlState.kind==BleControl::Message && frame[13]==controlState.length)) acknowledgeControl();
        return;
    }
    ControlState next=controlState;next.sequence=sequence;
    if(frame[0]==BleControl::Interval) {
        next.kind=BleControl::Interval;next.interval=BleControl::argument(frame);next.length=0;next.checksum=0;
    } else {
        if((incomingMessage.counter && sequence<incomingMessage.counter) || !incomingMessage.ingest(frame) || !incomingMessage.complete())return;
        next.kind=BleControl::Message;next.length=incomingMessage.length;
        next.checksum=BleControl::checksum(incomingMessage.bytes,incomingMessage.length);
    }
    if(!persistControl(next)){Serial.println(F("[CONTROL] Save failed; command not acknowledged."));return;}
    controlState=next;intervalSeconds=next.interval;
    if(next.kind==BleControl::Message) {
        Serial.print(F("[MESSAGE] "));Serial.write(incomingMessage.bytes,incomingMessage.length);Serial.println();
        for(unsigned i=0;i<2;++i){digitalWrite(SBMS_STATUS_LED_PIN,HIGH);delay(150);digitalWrite(SBMS_STATUS_LED_PIN,LOW);delay(150);}
        incomingMessage=BleControl::MessageBuffer{};
    } else Serial.printf("[CONTROL] Sampling interval saved: %lu seconds\n",(unsigned long)intervalSeconds);
    acknowledgeControl();
}
class ControlScan : public NimBLEScanCallbacks {
    void onResult(const NimBLEAdvertisedDevice* device) override {
        const std::string data=device->getManufacturerData();
        if(data.size()!=BleControl::FrameSize+2 || uint8_t(data[0])!=0xFF || uint8_t(data[1])!=0xFF)return;
        const auto* frame=reinterpret_cast<const uint8_t*>(data.data()+2);
        if((frame[0]!=BleControl::Interval && frame[0]!=BleControl::MessageStart && frame[0]!=BleControl::MessagePart)
            || memcmp(frame+1,sensorIdentity,6)!=0 || !BleRelay::controlAuthenticated(frame,BleControl::FrameSize))return;
        portENTER_CRITICAL(&controlLock);
        memcpy(receivedControl,frame,BleControl::FrameSize);controlPending=true;
        portEXIT_CRITICAL(&controlLock);
    }
};
static ControlScan controlScan;

static void showSensorSetup(const char* ssid, const char* password) {
    if (oledReady) BleScreen::draw(display, BleScreen::setup(false, sensorIdText, ssid, password));
}

// An address alone does not identify a sensor: each driver validates it.
enum class EnvironmentalSensor { NONE, SHT, AHT, BME280 };
static EnvironmentalSensor environmentalSensor = EnvironmentalSensor::NONE;
static SHTSensor sht4x(SHTSensor::SHT4X);
static SHTSensor sht3x(SHTSensor::SHT3X);
static SHTSensor sht3xAlt(SHTSensor::SHT3X_ALT);
static SHTSensor sht2x(SHTSensor::SHT2X);
static SHTSensor* activeSht = nullptr;
static Adafruit_AHTX0 aht;
static Adafruit_BME280 bme;
static const char* sensorName = "NOT DETECTED";
static uint8_t sensorAddress = 0;

static bool i2cAddressResponds(uint8_t address) {
    Wire.beginTransmission(address);
    return Wire.endTransmission() == 0;
}

static void scanI2CBus() {
    Serial.println(F("[I2C] Scanning SDA=21, SCL=22:"));
    unsigned found = 0;
    for (uint8_t address = 1; address < 127; ++address) {
        if (!i2cAddressResponds(address)) continue;
        ++found;
        Serial.printf("[I2C] Found 0x%02X%s\n", address,
                      address == 0x3C ? " (onboard OLED)" : "");
    }
    if (!found) Serial.println(F("[I2C] No devices found. Check power and wiring."));
}

static bool detectEnvironmentalSensor() {
    environmentalSensor = EnvironmentalSensor::NONE;
    activeSht = nullptr;
    sensorAddress = 0;
    sensorName = "NOT DETECTED";

    // SHT4x and SHT3x share 0x44. Sensirion recommends probing SHT4x first.
    // init() must produce a valid, CRC-checked sample before we select it.
    if (i2cAddressResponds(0x44) && sht4x.init(Wire)) {
        activeSht = &sht4x;
        sensorName = "SHT4x";
        sensorAddress = 0x44;
    } else if (i2cAddressResponds(0x44) && sht3x.init(Wire)) {
        activeSht = &sht3x;
        sensorName = "SHT30/31/35";
        sensorAddress = 0x44;
    } else if (i2cAddressResponds(0x45) && sht3xAlt.init(Wire)) {
        activeSht = &sht3xAlt;
        sensorName = "SHT30/31/35";
        sensorAddress = 0x45;
    } else if (i2cAddressResponds(0x40) && sht2x.init(Wire)) {
        activeSht = &sht2x;
        sensorName = "SHT20/21/25";
        sensorAddress = 0x40;
    }
    if (activeSht) {
        environmentalSensor = EnvironmentalSensor::SHT;
    } else {
        const uint8_t ahtAddresses[] = {0x38, 0x39};
        for (uint8_t address : ahtAddresses) {
            if (i2cAddressResponds(address) && aht.begin(&Wire, 0, address)) {
                environmentalSensor = EnvironmentalSensor::AHT;
                sensorName = "AHT10/20";
                sensorAddress = address;
                break;
            }
        }
        if (environmentalSensor == EnvironmentalSensor::NONE) {
            const uint8_t bmeAddresses[] = {0x76, 0x77};
            for (uint8_t address : bmeAddresses) {
                // begin() checks BME280's chip ID, excluding BMP280.
                if (i2cAddressResponds(address) && bme.begin(address, &Wire)) {
                    environmentalSensor = EnvironmentalSensor::BME280;
                    sensorName = "BME280";
                    sensorAddress = address;
                    break;
                }
            }
        }
    }
    if (environmentalSensor == EnvironmentalSensor::NONE) {
        Serial.println(F("[SENSOR] No supported temperature/humidity sensor detected."));
        Serial.println(F("[SENSOR] Supported: SHT2x/3x/4x, AHT10/20, BME280."));
        return false;
    }
    Serial.printf("[SENSOR] Detected %s at 0x%02X\n", sensorName, sensorAddress);
    return true;
}

static bool readEnvironmentalSensor(float& temperature, float& humidity) {
    temperature = NAN;
    humidity = NAN;
    if (environmentalSensor == EnvironmentalSensor::NONE && !detectEnvironmentalSensor()) {
        return false;
    }
    bool success = i2cAddressResponds(sensorAddress);
    if (success) {
        switch (environmentalSensor) {
            case EnvironmentalSensor::SHT:
                success = activeSht->readSample();
                if (success) {
                    temperature = activeSht->getTemperature();
                    humidity = activeSht->getHumidity();
                }
                break;
            case EnvironmentalSensor::AHT: {
                sensors_event_t humidityEvent = {}, temperatureEvent = {};
                success = aht.getEvent(&humidityEvent, &temperatureEvent);
                if (success) {
                    temperature = temperatureEvent.temperature;
                    humidity = humidityEvent.relative_humidity;
                }
                break;
            }
            case EnvironmentalSensor::BME280:
                temperature = bme.readTemperature();
                humidity = bme.readHumidity();
                break;
            default:
                success = false;
                break;
        }
    }
    success = success && isfinite(temperature) && isfinite(humidity)
              && temperature >= -45.0f && temperature <= 125.0f
              && humidity >= 0.0f && humidity <= 100.0f;
    if (!success) {
        temperature = NAN;
        humidity = NAN;
        // Retry initialization at the next scheduled attempt after a failure.
        environmentalSensor = EnvironmentalSensor::NONE;
    }
    return success;
}


static bool reserveSequence(uint64_t& sequence) {
    if (esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_TIMER || sequenceMagic != 0x424C4531
        || nextSequence >= sequenceLimit || sequenceLimit > BleRelay::MaxSequence
        || sequenceLimit-nextSequence > 256) {
        Preferences prefs;
        if (!prefs.begin("sbms_ble",false)) return false;
        const uint64_t first = prefs.getULong64("seq_next",0);
        if (first > BleRelay::MaxSequence-256) { prefs.end(); return false; }
        const uint64_t limit = first+256;
        const bool saved = prefs.putULong64("seq_next",limit) == sizeof(uint64_t);
        prefs.end();
        if (!saved) return false;
        nextSequence=first; sequenceLimit=limit; sequenceMagic=0x424C4531;
    }
    sequence=nextSequence++;
    return true;
}

static void coldBootConsole() {
    Serial.println(F("[SETUP] Within 3 seconds send: interval <30..86400>"));
    const uint32_t started = millis();
    String line;
    while (millis()-started < 3000) {
        while (Serial.available()) {
            const char c=Serial.read();
            if (c=='\r') continue;
            if (c!='\n') { if (line.length()<40) line+=c; continue; }
            line.trim();
            if (line.startsWith("interval ")) {
                const String value=line.substring(9);
                bool digits=value.length()>0;
                for (size_t i=0;i<value.length();++i) digits &= isdigit(static_cast<unsigned char>(value[i]));
                const uint32_t seconds=value.toInt();
                if (digits && seconds>=30 && seconds<=86400) {
                    Preferences prefs;
                    if (prefs.begin("sbms_ble",false)) {
                        if (prefs.putUInt("interval",seconds)==sizeof(seconds)) {
                            ControlState next=controlState;next.interval=seconds;
                            if (persistControl(next)) {controlState=next;intervalSeconds=seconds;setupPortal.interval=seconds;}
                        }
                        prefs.end();
                    }
                }
            }
            line="";
        }
        delay(5);
    }
}

void setup() {
    Serial.begin(115200);
    pinMode(SBMS_STATUS_LED_PIN,OUTPUT);digitalWrite(SBMS_STATUS_LED_PIN,LOW);
    Wire.begin(21,22); Wire.setTimeOut(50);
    Wire.beginTransmission(0x3C);
    oledReady = Wire.endTransmission() == 0
        && display.begin(SSD1306_SWITCHCAPVCC, 0x3C, true, false);
    if (!oledReady) Serial.println(F("[OLED] Unavailable; continuing with Serial and Wi-Fi setup."));
    uint8_t identity[6];
    if (esp_read_mac(identity,ESP_MAC_WIFI_STA)!=ESP_OK) {
        Serial.println(F("MAC unavailable"));
        if (oledReady) BleScreen::draw(display, BleScreen::sensor("", "Hardware error", false, 0, 0, "MAC unavailable", intervalSeconds));
        while(true) delay(1000);
    }
    for (unsigned i = 0; i < 6; ++i) snprintf(sensorIdText + i * 2, 3, "%02X", identity[i]);
    Serial.print(F("[BLE SENSOR ID] ")); for (auto b:identity) Serial.printf("%02X",b); Serial.println();
    memcpy(sensorIdentity,identity,6);
    setupPortal.identity = sensorIdText;
    setupPortal.load();
    intervalSeconds = setupPortal.interval;
    if(!loadControl()){Serial.println(F("[CONTROL] Invalid persistent state; reset storage only after re-enrolling."));while(true)delay(1000);}
    setupPortal.interval=intervalSeconds;
    if (oledReady) BleScreen::draw(display, BleScreen::sensor(sensorIdText, "Starting...", false, 0, 0, "Double RST for setup", intervalSeconds));
    if (setupPortal.requested(esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER, coldBootConsole)) {
        if (!setupPortal.run(showSensorSetup)) {
            if (oledReady) BleScreen::draw(display, BleScreen::sensor(sensorIdText, "Setup error", false, 0, 0, "Wi-Fi setup failed", intervalSeconds));
            while (true) delay(1000);
        }
        ControlState next=controlState;next.interval=setupPortal.interval;
        if(!persistControl(next)){Serial.println(F("[CONTROL] Settings save failed."));while(true)delay(1000);}
        ESP.restart();
        return;
    }
    WiFi.mode(WIFI_OFF);
    if (esp_sleep_get_wakeup_cause()!=ESP_SLEEP_WAKEUP_TIMER) scanI2CBus();
    float temperature=NAN,humidity=NAN;
    uint64_t counter;
    const bool measured = readEnvironmentalSensor(temperature,humidity);
    bool advertised = false;
    NimBLEDevice::init("");
    advertiser=NimBLEDevice::getAdvertising();
    advertiser->setConnectableMode(BLE_GAP_CONN_MODE_NON);
    advertiser->enableScanResponse(false);
    advertiser->setMinInterval(160);advertiser->setMaxInterval(240);
    auto* scanner=NimBLEDevice::getScan();
    scanner->setScanCallbacks(&controlScan,true);scanner->setActiveScan(false);
    scanner->setInterval(100);scanner->setWindow(90);scanner->setMaxResults(0);
    scanner->start(0);
    const char* phase = measured ? "Counter save failed" : "Check sensor wiring";
    if (measured && reserveSequence(counter)) {
        uint8_t manufacturer[BleRelay::FrameSize+2]={0xFF,0xFF};
        BleRelay::body(manufacturer+2,identity,counter,int16_t(lroundf(temperature*10)),uint8_t(lroundf(humidity*2)));
        phase = "BLE signing failed";
        if (BleRelay::sign(manufacturer+2)) {
            advertiser->setConnectableMode(BLE_GAP_CONN_MODE_NON);
            advertiser->enableScanResponse(false);
            NimBLEAdvertisementData data;
            data.setFlags(0x06);
            data.setManufacturerData(manufacturer,sizeof(manufacturer));
            advertiser->setAdvertisementData(data);
            advertiser->setMinInterval(160); advertiser->setMaxInterval(240);
            if (advertiser->start()) {
                advertised = true;
                if (oledReady) BleScreen::draw(display, BleScreen::sensor(sensorIdText, sensorName, true,
                    temperature, humidity, "BLE: ADVERTISING", intervalSeconds));
                Serial.printf("[BLE] Sample %llu: %.1f C, %.1f %%RH\n",(unsigned long long)counter,temperature,humidity);
            } else {
                phase = "Advertising failed";
                Serial.println(F("[BLE] Advertising failed; no sample broadcast."));
            }
        }
    } else Serial.println(F("[BLE] No valid measurement or counter reservation; no fabricated data sent."));
    const uint32_t listenStarted=millis();
    while(uint32_t(millis()-listenStarted)<8000
        && (uint32_t(millis()-listenStarted)<5000 || (ackStartedAt && uint32_t(millis()-ackStartedAt)<1200))) {
        processSensorControl();delay(5);
    }
    scanner->stop();advertiser->stop();NimBLEDevice::deinit(true);
    if (!advertised && oledReady) {
        BleScreen::draw(display, BleScreen::sensor(sensorIdText, sensorName, measured,
            temperature, humidity, phase, intervalSeconds));
        delay(3000);
    }
    Serial.printf("[SLEEP] %lu seconds until next measurement\n",(unsigned long)intervalSeconds);
    Serial.flush();
    const uint64_t elapsed=uint64_t(millis())*1000ULL;
    const uint64_t period=uint64_t(intervalSeconds)*1000000ULL;
    const uint64_t sleepUs=period>elapsed ? period-elapsed : 1000000ULL;
    if (esp_sleep_enable_timer_wakeup(sleepUs)==ESP_OK) {
        if (oledReady) display.ssd1306_command(SSD1306_DISPLAYOFF);
        Wire.end();
        esp_deep_sleep_start();
    }
    Serial.println(F("Wake timer unavailable; reset to retry."));
    if (oledReady) BleScreen::draw(display, BleScreen::sensor(sensorIdText, sensorName, measured,
        temperature, humidity, "Wake timer failed", intervalSeconds));
}
void loop() { delay(1000); }
