#include <Arduino.h>
#include "esp_camera.h"
#include <esp_sleep.h>
#include <WiFi.h>

// ===========================
// Select camera model in board_config.h
// ===========================
#include "board_config.h"

// Offline mode uses the camera's own local setup hotspot on cold boot/Reset
// for calibration, then deep sleeps between readings (with Wi-Fi off) to save
// battery. Press Reset anytime to reopen the calibration hotspot.
constexpr bool OFFLINE_AUTOMATIC_MODE = true;
constexpr uint32_t READING_INTERVAL_MS = 60000;
constexpr uint32_t DEEP_SLEEP_MIN_SECONDS = 15;
constexpr uint32_t COLD_BOOT_HOTSPOT_MS = 180000;
#include "camera_wifi.private.h"

void startCameraServer();
void stopCameraServer();
void setupLedFlash();
bool readAndSendLcdReading();
bool automaticReadingsArmed();
bool startMeterControl();
uint32_t pollMeterControl(uint32_t defaultMs);
void runMeterWakeWindow(uint32_t defaultMs, uint32_t minWindowMs, uint32_t maxWindowMs);
uint32_t takeMeterSleepSeconds();
bool meterControlAcknowledging();
void stopMeterControl();
void loadSavedCalibration();
bool calibrationReadingRequested();

static uint32_t lastReadingAt = 0;
static uint32_t lastHotspotActivityAt = 0;

static void enterCameraDeepSleep(uint64_t sleepUs) {
  if (sleepUs < 1000000ULL) sleepUs = 1000000ULL;
  Serial.printf("[SLEEP] Entering deep sleep for %llu s\n", (unsigned long long)(sleepUs / 1000000ULL));
  stopCameraServer();
  WiFi.softAPdisconnect(true);
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  stopMeterControl();
  esp_camera_deinit();
#if defined(PWDN_GPIO_NUM)
  if (PWDN_GPIO_NUM != -1) {
    pinMode(PWDN_GPIO_NUM, OUTPUT);
    digitalWrite(PWDN_GPIO_NUM, HIGH);
  }
#endif
  Serial.flush();
  if (esp_sleep_enable_timer_wakeup(sleepUs) == ESP_OK) {
    esp_deep_sleep_start();
  }
  Serial.println("[SLEEP] Wake timer unavailable; restarting.");
  ESP.restart();
}

void setup() {
  Serial.begin(115200);
  Serial.setDebugOutput(false);
  Serial.println();

  const bool timerWake = esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER;

  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.frame_size = FRAMESIZE_UXGA;
  config.pixel_format = PIXFORMAT_JPEG;  // for streaming
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.jpeg_quality = 12;
  config.fb_count = 1;

  if (config.pixel_format == PIXFORMAT_JPEG) {
    if (psramFound()) {
      config.jpeg_quality = 12;
      config.fb_count = 2;
      config.grab_mode = CAMERA_GRAB_LATEST;
    } else {
      config.frame_size = FRAMESIZE_SVGA;
      config.fb_location = CAMERA_FB_IN_DRAM;
    }
  } else {
    config.frame_size = FRAMESIZE_240X240;
#if CONFIG_IDF_TARGET_ESP32S3
    config.fb_count = 2;
#endif
  }

#if defined(CAMERA_MODEL_ESP_EYE)
  pinMode(13, INPUT_PULLUP);
  pinMode(14, INPUT_PULLUP);
#endif

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("Camera init failed with error 0x%x", err);
    return;
  }

  sensor_t *s = esp_camera_sensor_get();
  if (s->id.PID == OV3660_PID) {
    s->set_vflip(s, 1);
    s->set_brightness(s, 1);
    s->set_saturation(s, -2);
  }
  if (config.pixel_format == PIXFORMAT_JPEG) {
    s->set_framesize(s, FRAMESIZE_QVGA);
  }

#if defined(CAMERA_MODEL_M5STACK_WIDE) || defined(CAMERA_MODEL_M5STACK_ESP32CAM)
  s->set_vflip(s, 1);
  s->set_hmirror(s, 1);
#endif

#if defined(CAMERA_MODEL_ESP32S3_EYE)
  s->set_vflip(s, 1);
#endif

#if defined(LED_GPIO_NUM)
  setupLedFlash();
#endif

  if (!startMeterControl()) Serial.println("BLE initialization failed");

  if (OFFLINE_AUTOMATIC_MODE) {
    loadSavedCalibration();
    if (timerWake && automaticReadingsArmed()) {
      // Fast low-power timer cycle: skip Wi-Fi completely, read LCD, broadcast
      // BLE + listen for Pulse control commands, then deep sleep again.
      WiFi.mode(WIFI_OFF);
      readAndSendLcdReading();
      lastReadingAt = millis();
      runMeterWakeWindow(READING_INTERVAL_MS, 6000, 10000);

      const uint32_t oneShotSleep = takeMeterSleepSeconds();
      if (oneShotSleep > 0) {
        enterCameraDeepSleep(uint64_t(oneShotSleep) * 1000000ULL);
      }

      const uint32_t periodMs = pollMeterControl(READING_INTERVAL_MS);
      if (periodMs >= DEEP_SLEEP_MIN_SECONDS * 1000UL) {
        const uint64_t elapsedUs = uint64_t(millis()) * 1000ULL;
        const uint64_t periodUs = uint64_t(periodMs) * 1000ULL;
        enterCameraDeepSleep(periodUs > elapsedUs ? periodUs - elapsedUs : 1000000ULL);
      }
      return;
    }

    // Cold boot / Reset button press, or uncalibrated: start calibration hotspot.
    WiFi.mode(WIFI_AP);
    WiFi.setSleep(false);
    if (!WiFi.softAP(CAMERA_AP_SSID, CAMERA_AP_PASSWORD)) {
      Serial.println("ERROR: Could not start the camera setup hotspot.");
    } else {
      Serial.print("Camera local hotspot: ");
      Serial.println(CAMERA_AP_SSID);
      Serial.print("Calibration page: http://");
      Serial.print(WiFi.softAPIP());
      Serial.println("/calibration");
    }
    startCameraServer();
    Serial.println("Save the crop to enable automatic readings. Configure timing in Pulse.");
    lastReadingAt = millis();
    lastHotspotActivityAt = millis();
    if (automaticReadingsArmed()) readAndSendLcdReading();
  } else {
    WiFi.begin(ssid, password);
    WiFi.setSleep(false);

    Serial.print("WiFi connecting");
    while (WiFi.status() != WL_CONNECTED) {
      delay(500);
      Serial.print(".");
    }
    Serial.println("");
    Serial.println("WiFi connected");

    startCameraServer();

    Serial.print("Camera Ready! Use 'http://");
    Serial.print(WiFi.localIP());
    Serial.println("' to connect");
    Serial.print("LCD calibration: http://");
    Serial.print(WiFi.localIP());
    Serial.println("/calibration");
  }
}

void loop() {
  const uint32_t period = pollMeterControl(READING_INTERVAL_MS);
  const uint32_t oneShotSleep = takeMeterSleepSeconds();
  if (oneShotSleep > 0) {
    enterCameraDeepSleep(uint64_t(oneShotSleep) * 1000000ULL);
  }

  if (!OFFLINE_AUTOMATIC_MODE) {
    delay(10);
    return;
  }

  if (WiFi.softAPgetStationNum() > 0) {
    lastHotspotActivityAt = millis();
  }

  if (calibrationReadingRequested()) {
    lastHotspotActivityAt = millis();
    lastReadingAt = millis() - period;
  }
  const uint32_t elapsed = millis() - lastReadingAt;
  if (elapsed >= period) {
    if (!automaticReadingsArmed()) {
      delay(10);
      return;
    }
    lastReadingAt += (elapsed / period) * period;
    readAndSendLcdReading();
    if (period >= DEEP_SLEEP_MIN_SECONDS * 1000UL && WiFi.softAPgetStationNum() == 0
        && uint32_t(millis() - lastHotspotActivityAt) >= COLD_BOOT_HOTSPOT_MS) {
      runMeterWakeWindow(READING_INTERVAL_MS, 6000, 10000);
      const uint32_t nightSleep = takeMeterSleepSeconds();
      if (nightSleep > 0) enterCameraDeepSleep(uint64_t(nightSleep) * 1000000ULL);
      const uint32_t latestPeriod = pollMeterControl(READING_INTERVAL_MS);
      if (latestPeriod >= DEEP_SLEEP_MIN_SECONDS * 1000UL && !meterControlAcknowledging()) {
        const uint64_t sleepUs = latestPeriod > 6000 ? uint64_t(latestPeriod - 6000) * 1000ULL : 1000000ULL;
        enterCameraDeepSleep(sleepUs);
      }
    }
  }
  delay(10);
}
