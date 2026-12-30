#include <Arduino.h>
#include "esp_camera.h"
#include <WiFi.h>

// ===========================
// Select camera model in board_config.h
// ===========================
#include "board_config.h"

// Offline mode uses the camera's own local setup hotspot. It does not need a
// router or internet, and the hotspot lets a nearby phone view/calibrate it.
constexpr bool OFFLINE_AUTOMATIC_MODE = true;
constexpr uint32_t READING_INTERVAL_MS = 20000;
#include "camera_wifi.private.h"

void startCameraServer();
void stopCameraServer();
void setupLedFlash();
bool readAndSendLcdReading();
bool automaticReadingsArmed();
bool startMeterControl();
uint32_t pollMeterControl(uint32_t defaultMs);
void loadSavedCalibration();
bool calibrationReadingRequested();

static uint32_t lastReadingAt = 0;

void setup() {
  Serial.begin(115200);
  Serial.setDebugOutput(false);
  Serial.println();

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
  //config.pixel_format = PIXFORMAT_RGB565; // for face detection/recognition
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.jpeg_quality = 12;
  config.fb_count = 1;

  // if PSRAM IC present, init with UXGA resolution and higher JPEG quality
  //                      for larger pre-allocated frame buffer.
  if (config.pixel_format == PIXFORMAT_JPEG) {
    if (psramFound()) {
      // Slightly smaller QVGA photos transfer faster over the camera hotspot.
      config.jpeg_quality = 12;
      config.fb_count = 2;
      config.grab_mode = CAMERA_GRAB_LATEST;
    } else {
      // Limit the frame size when PSRAM is not available
      config.frame_size = FRAMESIZE_SVGA;
      config.fb_location = CAMERA_FB_IN_DRAM;
    }
  } else {
    // Best option for face detection/recognition
    config.frame_size = FRAMESIZE_240X240;
#if CONFIG_IDF_TARGET_ESP32S3
    config.fb_count = 2;
#endif
  }

#if defined(CAMERA_MODEL_ESP_EYE)
  pinMode(13, INPUT_PULLUP);
  pinMode(14, INPUT_PULLUP);
#endif

  // camera init
  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("Camera init failed with error 0x%x", err);
    return;
  }

  sensor_t *s = esp_camera_sensor_get();
  // initial sensors are flipped vertically and colors are a bit saturated
  if (s->id.PID == OV3660_PID) {
    s->set_vflip(s, 1);        // flip it back
    s->set_brightness(s, 1);   // up the brightness just a bit
    s->set_saturation(s, -2);  // lower the saturation
  }
  // drop down frame size for higher initial frame rate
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

// Setup LED FLash if LED pin is defined in camera_pins.h
#if defined(LED_GPIO_NUM)
  setupLedFlash();
#endif

  if (!startMeterControl()) Serial.println("BLE initialization failed");
  if (OFFLINE_AUTOMATIC_MODE) {
    loadSavedCalibration();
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
  if (!OFFLINE_AUTOMATIC_MODE) {
    // In calibration mode, everything is handled by the web server.
    delay(10);
    return;
  }

  if (calibrationReadingRequested()) lastReadingAt = millis() - period;
  const uint32_t elapsed = millis() - lastReadingAt;
  if (elapsed >= period) {
    if (!automaticReadingsArmed()) {
      delay(10);
      return;
    }
    lastReadingAt += (elapsed / period) * period;
    readAndSendLcdReading();
  }
  delay(10);
}
