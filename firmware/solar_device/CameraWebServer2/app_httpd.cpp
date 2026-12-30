// Copyright 2015-2016 Espressif Systems (Shanghai) PTE LTD
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

#include "Arduino.h"
#include "esp_http_server.h"
#include "esp_timer.h"
#include "esp_camera.h"
#include "img_converters.h"
#include "esp_heap_caps.h"
#include "lcd_reader.h"
#include "calibration_page.h"
#include <Preferences.h>
#include "fb_gfx.h"
#include "esp32-hal-ledc.h"
#include "sdkconfig.h"
#include "camera_index.h"
#include "board_config.h"
#include "camera_ble.h"
#include <cstring>

#if defined(ARDUINO_ARCH_ESP32) && defined(CONFIG_ARDUHAL_ESP_LOG)
#include "esp32-hal-log.h"
#endif

// LED FLASH setup
#if defined(LED_GPIO_NUM)
constexpr int LED_PWM_BITS = 10;
constexpr int LED_MAX_DUTY = (1 << LED_PWM_BITS) - 1;
constexpr int LED_MAX_TENTHS = 1000;
constexpr int LED_LEGACY_MAX = 255;

int led_intensity_tenths = 0;

#endif

typedef struct {
  httpd_req_t *req;
  size_t len;
} jpg_chunking_t;

#define PART_BOUNDARY "123456789000000000000987654321"
static const char *_STREAM_CONTENT_TYPE = "multipart/x-mixed-replace;boundary=" PART_BOUNDARY;
static const char *_STREAM_BOUNDARY = "\r\n--" PART_BOUNDARY "\r\n";
static const char *_STREAM_PART = "Content-Type: image/jpeg\r\nContent-Length: %u\r\nX-Timestamp: %d.%06d\r\n\r\n";

httpd_handle_t stream_httpd = NULL;
httpd_handle_t camera_httpd = NULL;
static volatile bool calibrationReadingPending = false;

typedef struct {
  size_t size;   //number of values used for filtering
  size_t index;  //current value index
  size_t count;  //value count
  int sum;
  int *values;  //array to be filled with values
} ra_filter_t;

static ra_filter_t ra_filter;

static ra_filter_t *ra_filter_init(ra_filter_t *filter, size_t sample_size) {
  memset(filter, 0, sizeof(ra_filter_t));

  filter->values = (int *)malloc(sample_size * sizeof(int));
  if (!filter->values) {
    return NULL;
  }
  memset(filter->values, 0, sample_size * sizeof(int));

  filter->size = sample_size;
  return filter;
}

#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
static int ra_filter_run(ra_filter_t *filter, int value) {
  if (!filter->values) {
    return value;
  }
  filter->sum -= filter->values[filter->index];
  filter->values[filter->index] = value;
  filter->sum += filter->values[filter->index];
  filter->index++;
  filter->index = filter->index % filter->size;
  if (filter->count < filter->size) {
    filter->count++;
  }
  return filter->sum / filter->count;
}
#endif


static esp_err_t bmp_handler(httpd_req_t *req) {
  camera_fb_t *fb = NULL;
  esp_err_t res = ESP_OK;
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
  int64_t fr_start = esp_timer_get_time();
#endif
  fb = esp_camera_fb_get();
  if (!fb) {
    log_e("Camera capture failed");
    httpd_resp_send_500(req);
    return ESP_FAIL;
  }

  httpd_resp_set_type(req, "image/x-windows-bmp");
  httpd_resp_set_hdr(req, "Content-Disposition", "inline; filename=capture.bmp");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  char ts[32];
  // Cast to uint32_t is safe until year 2106.
  snprintf(ts, 32, "%" PRIu32 ".%06" PRIu32, (uint32_t)fb->timestamp.tv_sec, (uint32_t)fb->timestamp.tv_usec);
  httpd_resp_set_hdr(req, "X-Timestamp", (const char *)ts);

  uint8_t *buf = NULL;
  size_t buf_len = 0;
  bool converted = frame2bmp(fb, &buf, &buf_len);
  esp_camera_fb_return(fb);
  if (!converted) {
    log_e("BMP Conversion failed");
    httpd_resp_send_500(req);
    return ESP_FAIL;
  }
  res = httpd_resp_send(req, (const char *)buf, buf_len);
  free(buf);
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
  int64_t fr_end = esp_timer_get_time();
#endif
  log_i("BMP: %" PRId32 "ms, %" PRIu32 "B", (int32_t)((fr_end - fr_start) / 1000), (uint32_t)buf_len);
  return res;
}

static size_t jpg_encode_stream(void *arg, size_t index, const void *data, size_t len) {
  jpg_chunking_t *j = (jpg_chunking_t *)arg;
  if (!index) {
    j->len = 0;
  }
  if (httpd_resp_send_chunk(j->req, (const char *)data, len) != ESP_OK) {
    return 0;
  }
  j->len += len;
  return len;
}

static esp_err_t capture_handler(httpd_req_t *req) {
  camera_fb_t *fb = NULL;
  esp_err_t res = ESP_OK;
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
  int64_t fr_start = esp_timer_get_time();
#endif

  fb = esp_camera_fb_get();

  if (!fb) {
    log_e("Camera capture failed");
    httpd_resp_send_500(req);
    return ESP_FAIL;
  }

  httpd_resp_set_type(req, "image/jpeg");
  httpd_resp_set_hdr(req, "Content-Disposition", "inline; filename=capture.jpg");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  char ts[32];
  // Cast to uint32_t is safe until year 2106.
  snprintf(ts, 32, "%" PRIu32 ".%06" PRIu32, (uint32_t)fb->timestamp.tv_sec, (uint32_t)fb->timestamp.tv_usec);
  httpd_resp_set_hdr(req, "X-Timestamp", (const char *)ts);

#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
  size_t fb_len = 0;
#endif
  if (fb->format == PIXFORMAT_JPEG) {
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
    fb_len = fb->len;
#endif
    res = httpd_resp_send(req, (const char *)fb->buf, fb->len);
  } else {
    jpg_chunking_t jchunk = {req, 0};
    res = frame2jpg_cb(fb, 80, jpg_encode_stream, &jchunk) ? ESP_OK : ESP_FAIL;
    httpd_resp_send_chunk(req, NULL, 0);
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
    fb_len = jchunk.len;
#endif
  }
  esp_camera_fb_return(fb);
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
  int64_t fr_end = esp_timer_get_time();
#endif
  log_i("JPG: %" PRIu32 "B %" PRId32 " ms", (uint32_t)fb_len, (int32_t)((fr_end - fr_start) / 1000));
  return res;
}

static lcd::Crop activeCrop = lcd::defaultCrop;
static bool cropSaved = false;
static bool autoReadingArmed = false;

static void loadCalibration() {
  Preferences settings;
  lcd::Crop stored;
  if (settings.begin("lcd-calibration", true)) {
    autoReadingArmed = false;
    if (settings.getBytesLength("crop") == sizeof(stored) &&
        settings.getBytes("crop", &stored, sizeof(stored)) == sizeof(stored) &&
        lcd::validCrop(stored)) {
      activeCrop = stored;
      cropSaved = true;
      autoReadingArmed = settings.getBool("auto-reading", false);
    }
    settings.end();
  }
  if (!cropSaved) autoReadingArmed = false;
}

bool automaticReadingsArmed() {
  return cropSaved && autoReadingArmed;
}

bool startMeterControl() {
  return CameraMeterBle::begin();
}

uint32_t pollMeterControl(uint32_t defaultMs) {
  return CameraMeterBle::control.poll(defaultMs);
}

void runMeterWakeWindow(uint32_t defaultMs, uint32_t minWindowMs, uint32_t maxWindowMs) {
  CameraMeterBle::control.runWakeWindow(defaultMs, minWindowMs, maxWindowMs);
}

uint32_t takeMeterSleepSeconds() {
  return CameraMeterBle::control.takeSleepSeconds();
}

bool meterControlAcknowledging() {
  return CameraMeterBle::control.isAcknowledging();
}

void stopMeterControl() {
  CameraMeterBle::stop();
}

void loadSavedCalibration() {
  loadCalibration();
}

bool calibrationReadingRequested() {
  if (!calibrationReadingPending) return false;
  calibrationReadingPending = false;
  return true;
}

void stopCameraServer() {
  if (camera_httpd) {
    httpd_stop(camera_httpd);
    camera_httpd = NULL;
  }
  if (stream_httpd) {
    httpd_stop(stream_httpd);
    stream_httpd = NULL;
  }
}

// Capture and recognize one reading without requiring an HTTP request or Wi-Fi.
bool readAndSendLcdReading() {
  if (!automaticReadingsArmed()) {
    Serial.println("AUTO_WAITING_FOR_CROP_SAVE");
    return false;
  }
  const lcd::Crop crop = activeCrop;

  camera_fb_t *frame = esp_camera_fb_get();
  if (!frame) {
    Serial.println("OCR_ERROR: camera capture failed.");
    return false;
  }
  if (frame->width != lcd::frameWidth || frame->height != lcd::frameHeight) {
    esp_camera_fb_return(frame);
    Serial.println("OCR_ERROR: camera frame is not 320x240.");
    return false;
  }

  // Copy the JPEG and release the scarce camera frame buffer before OCR.
  // lcd::read() is intentionally thorough and can take several seconds.
  const size_t jpegLength = frame->len;
  const pixformat_t frameFormat = frame->format;
  uint8_t *jpeg = static_cast<uint8_t *>(heap_caps_malloc(
      jpegLength, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!jpeg) {
    esp_camera_fb_return(frame);
    Serial.println("OCR_ERROR: could not copy camera frame.");
    return false;
  }
  memcpy(jpeg, frame->buf, jpegLength);
  esp_camera_fb_return(frame);

  uint8_t *rgb = static_cast<uint8_t *>(heap_caps_malloc(
      3 * lcd::frameWidth * lcd::frameHeight, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  uint8_t *contrast = static_cast<uint8_t *>(heap_caps_malloc(
      crop.width * crop.height, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  const bool decoded = rgb && contrast &&
      fmt2rgb888(jpeg, jpegLength, frameFormat, rgb);
  free(jpeg);
  if (decoded) lcd::prepare(rgb, crop, contrast);
  free(rgb);

  char reading[lcd::textCapacity];
  const bool recognized = decoded && lcd::read(contrast, crop, reading);
  free(contrast);

  if (!decoded) {
    Serial.println("OCR_ERROR: image decode or PSRAM allocation failed.");
    if (!CameraMeterBle::publishUnreadable()) Serial.println("BLE_METER_STATUS_SEND_FAILED");
    return false;
  }
  if (!recognized) {
    Serial.println("OCR_UNREADABLE");
    if (!CameraMeterBle::publishUnreadable()) {
      Serial.println("BLE_METER_STATUS_SEND_FAILED");
    }
    return false;
  }

  Serial.printf("LCD_READING:%s\n", reading);
  Serial.flush();
  if (!CameraMeterBle::publish(reading)) {
    Serial.println("BLE_METER_SEND_FAILED");
    return false;
  }
  return true;
}

static esp_err_t calibration_handler(httpd_req_t *req) {
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  return httpd_resp_send(req, calibrationPage, sizeof(calibrationPage) - 1);
}

static esp_err_t crop_get_handler(httpd_req_t *req) {
  const lcd::Crop &defaults = lcd::defaultCrop;
  char json[192];
  snprintf(json, sizeof(json),
           "{\"crop\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d},"
           "\"defaults\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d},\"saved\":%s}",
           activeCrop.x, activeCrop.y, activeCrop.width, activeCrop.height,
           defaults.x, defaults.y, defaults.width, defaults.height,
           automaticReadingsArmed() ? "true" : "false");
  httpd_resp_set_type(req, "application/json");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  return httpd_resp_sendstr(req, json);
}

static esp_err_t crop_post_handler(httpd_req_t *req) {
  char body[24];
  if (req->content_len == 0 || req->content_len >= sizeof(body)) {
    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid crop body");
  }
  size_t offset = 0;
  while (offset < req->content_len) {
    int received = httpd_req_recv(req, body + offset, req->content_len - offset);
    if (received <= 0) {
      return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Incomplete crop body");
    }
    offset += received;
  }
  body[offset] = '\0';

  lcd::Crop crop;
  int consumed = 0;
  if (sscanf(body, "%3d,%3d,%3d,%3d%n", &crop.x, &crop.y, &crop.width, &crop.height, &consumed) != 4 ||
      static_cast<size_t>(consumed) != offset || !lcd::validCrop(crop)) {
    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Crop must fit inside the 320 x 240 image");
  }

  Preferences settings;
  if (!settings.begin("lcd-calibration", false)) {
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Could not save crop to flash");
  }
  const bool cropWritten = settings.putBytes("crop", &crop, sizeof(crop)) == sizeof(crop);
  const bool armedWritten = cropWritten && settings.putBool("auto-reading", true) == 1;
  settings.end();
  if (!armedWritten) {
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                              "Could not save calibration and enable automatic readings");
  }

  activeCrop = crop;
  cropSaved = true;
  autoReadingArmed = true;
  esp_err_t response = httpd_resp_sendstr(
      req, "Crop saved. The hotspot stays on and automatic BLE readings are starting.");
  if (response == ESP_OK) calibrationReadingPending = true;
  return response;
}

static esp_err_t send_reading(httpd_req_t *req, bool withBoxes) {
  if (!cropSaved) {
    httpd_resp_set_status(req, "409 Conflict");
    return httpd_resp_sendstr(req, "Save a crop at /calibration before reading the display");
  }
  const lcd::Crop crop = activeCrop;
  camera_fb_t *frame = esp_camera_fb_get();
  if (!frame) {
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Camera capture failed");
  }

  if (frame->width != lcd::frameWidth || frame->height != lcd::frameHeight) {
    esp_camera_fb_return(frame);
    httpd_resp_set_status(req, "409 Conflict");
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_sendstr(req, "Set the camera frame size to QVGA (320 x 240)");
  }

  if (withBoxes && frame->format != PIXFORMAT_JPEG) {
    esp_camera_fb_return(frame);
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Digit preview requires JPEG capture");
  }

  // Keep a private JPEG copy and release the camera frame buffer before
  // decode and CPU-heavy recognition, so the preview can keep capturing.
  const size_t jpegLength = frame->len;
  const pixformat_t frameFormat = frame->format;
  uint8_t *jpeg = static_cast<uint8_t *>(heap_caps_malloc(
      jpegLength, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!jpeg) {
    esp_camera_fb_return(frame);
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                              "Could not copy the camera image");
  }
  memcpy(jpeg, frame->buf, jpegLength);
  esp_camera_fb_return(frame);

  auto *rgb = static_cast<uint8_t *>(heap_caps_malloc(3 * lcd::frameWidth * lcd::frameHeight,
                                                      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  auto *contrast = static_cast<uint8_t *>(heap_caps_malloc(crop.width * crop.height,
                                                           MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  const bool decoded = rgb && contrast && fmt2rgb888(jpeg, jpegLength, frameFormat, rgb);
  if (decoded) {
    lcd::prepare(rgb, crop, contrast);
  }
  free(rgb);
  char reading[lcd::textCapacity];
  lcd::DigitBoxes boxes;
  bool recognized = decoded && lcd::read(contrast, crop, reading, withBoxes ? &boxes : nullptr);
  free(contrast);

  if (!decoded) {
    free(jpeg);
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                              "Could not decode the image or allocate PSRAM");
  }
  if (!withBoxes) free(jpeg);
  const char *value = recognized ? reading : "UNREADABLE";
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  if (!withBoxes) {
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    return httpd_resp_sendstr(req, value);
  }

  // Keep the JPEG and its recognition metadata together in one response.
  char encoded[2 + lcd::textCapacity * 18];
  size_t used = 0;
  encoded[used++] = '[';
  if (recognized) {
    for (int i = 0; i < boxes.count; ++i) {
      const lcd::Crop &box = boxes.boxes[i];
      used += snprintf(encoded + used, sizeof(encoded) - used, "%s[%d,%d,%d,%d]",
                       i ? "," : "", box.x, box.y, box.width, box.height);
    }
  }
  encoded[used++] = ']';
  encoded[used] = '\0';
  httpd_resp_set_hdr(req, "X-LCD-Reading", value);
  httpd_resp_set_hdr(req, "X-LCD-Boxes", encoded);
  httpd_resp_set_type(req, "image/jpeg");
  esp_err_t result = httpd_resp_send(req, reinterpret_cast<const char *>(jpeg), jpegLength);
  free(jpeg);
  return result;
}

static esp_err_t send_reading_to_lilygo_handler(httpd_req_t *req) {
  if (!automaticReadingsArmed()) {
    httpd_resp_set_status(req, "409 Conflict");
    return httpd_resp_sendstr(req, "Save the crop before sending readings to the main node");
  }
  if (req->content_len == 0 || req->content_len >= lcd::textCapacity) {
    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid reading body");
  }

  char value[lcd::textCapacity];
  size_t offset = 0;
  while (offset < req->content_len) {
    int received = httpd_req_recv(req, value + offset, req->content_len - offset);
    if (received <= 0) {
      return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Incomplete reading body");
    }
    offset += received;
  }
  value[offset] = '\0';

  bool hasDigit = false;
  bool hasDecimalPoint = false;
  for (size_t i = 0; i < offset; ++i) {
    const char ch = value[i];
    if (ch >= '0' && ch <= '9') {
      hasDigit = true;
    } else if (ch == '.' && !hasDecimalPoint) {
      hasDecimalPoint = true;
    } else if (ch != '-' || i != 0) {
      return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Reading must contain only a number");
    }
  }
  if (!hasDigit) {
    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Reading must contain at least one digit");
  }

  Serial.printf("LCD_READING:%s\n", value);
  Serial.flush();
  if (!CameraMeterBle::publish(value)) {
    return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR,
                              "Could not advertise the meter reading over BLE");
  }
  httpd_resp_set_type(req, "text/plain; charset=utf-8");
  return httpd_resp_sendstr(req, "Meter reading advertised to the main node over BLE");
}

static esp_err_t reading_handler(httpd_req_t *req) {
  return send_reading(req, false);
}

static esp_err_t digit_boxes_handler(httpd_req_t *req) {
  return send_reading(req, true);
}
 
static esp_err_t stream_handler(httpd_req_t *req) {
  camera_fb_t *fb = NULL;
  struct timeval _timestamp;
  esp_err_t res = ESP_OK;
  size_t _jpg_buf_len = 0;
  uint8_t *_jpg_buf = NULL;
  char *part_buf[128];

  static int64_t last_frame = 0;
  if (!last_frame) {
    last_frame = esp_timer_get_time();
  }

  res = httpd_resp_set_type(req, _STREAM_CONTENT_TYPE);
  if (res != ESP_OK) {
    return res;
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  httpd_resp_set_hdr(req, "X-Framerate", "60");

  while (true) {
    fb = esp_camera_fb_get();
    if (!fb) {
      log_e("Camera capture failed");
      res = ESP_FAIL;
    } else {
      _timestamp.tv_sec = fb->timestamp.tv_sec;
      _timestamp.tv_usec = fb->timestamp.tv_usec;
      if (fb->format != PIXFORMAT_JPEG) {
        bool jpeg_converted = frame2jpg(fb, 80, &_jpg_buf, &_jpg_buf_len);
        esp_camera_fb_return(fb);
        fb = NULL;
        if (!jpeg_converted) {
          log_e("JPEG compression failed");
          res = ESP_FAIL;
        }
      } else {
        _jpg_buf_len = fb->len;
        _jpg_buf = fb->buf;
      }
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, _STREAM_BOUNDARY, strlen(_STREAM_BOUNDARY));
    }
    if (res == ESP_OK) {
      size_t hlen = snprintf((char *)part_buf, 128, _STREAM_PART, _jpg_buf_len, _timestamp.tv_sec, _timestamp.tv_usec);
      res = httpd_resp_send_chunk(req, (const char *)part_buf, hlen);
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, (const char *)_jpg_buf, _jpg_buf_len);
    }
    if (fb) {
      esp_camera_fb_return(fb);
      fb = NULL;
      _jpg_buf = NULL;
    } else if (_jpg_buf) {
      free(_jpg_buf);
      _jpg_buf = NULL;
    }
    if (res != ESP_OK) {
      log_e("Send frame failed");
      break;
    }
    int64_t fr_end = esp_timer_get_time();

    int64_t frame_time = fr_end - last_frame;
    last_frame = fr_end;

    frame_time /= 1000;
#if ARDUHAL_LOG_LEVEL >= ARDUHAL_LOG_LEVEL_INFO
    uint32_t avg_frame_time = ra_filter_run(&ra_filter, frame_time);
#endif
    log_i(
      "MJPG: %" PRIu32 "B %" PRId32 "ms (%.1ffps), AVG: %" PRIu32 "ms (%.1ffps)", (uint32_t)_jpg_buf_len, (int32_t)frame_time, 1000.0 / frame_time,
      avg_frame_time, 1000.0 / avg_frame_time
    );
  }

  return res;
}

static esp_err_t parse_get(httpd_req_t *req, char **obuf) {
  char *buf = NULL;
  size_t buf_len = 0;

  buf_len = httpd_req_get_url_query_len(req) + 1;
  if (buf_len > 1) {
    buf = (char *)malloc(buf_len);
    if (!buf) {
      httpd_resp_send_500(req);
      return ESP_FAIL;
    }
    if (httpd_req_get_url_query_str(req, buf, buf_len) == ESP_OK) {
      *obuf = buf;
      return ESP_OK;
    }
    free(buf);
  }
  httpd_resp_send_404(req);
  return ESP_FAIL;
}

static esp_err_t cmd_handler(httpd_req_t *req) {
  char *buf = NULL;
  char variable[32];
  char value[32];

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }
  if (httpd_query_key_value(buf, "var", variable, sizeof(variable)) != ESP_OK || httpd_query_key_value(buf, "val", value, sizeof(value)) != ESP_OK) {
    free(buf);
    httpd_resp_send_404(req);
    return ESP_FAIL;
  }
  free(buf);

  int val = atoi(value);
  log_i("%s = %d", variable, val);
  sensor_t *s = esp_camera_sensor_get();
  int res = 0;

  if (!strcmp(variable, "framesize")) {
    if (s->pixformat == PIXFORMAT_JPEG) {
      res = s->set_framesize(s, (framesize_t)val);
    }
  } else if (!strcmp(variable, "quality")) {
    res = s->set_quality(s, val);
  } else if (!strcmp(variable, "contrast")) {
    res = s->set_contrast(s, val);
  } else if (!strcmp(variable, "brightness")) {
    res = s->set_brightness(s, val);
  } else if (!strcmp(variable, "saturation")) {
    res = s->set_saturation(s, val);
  } else if (!strcmp(variable, "gainceiling")) {
    res = s->set_gainceiling(s, (gainceiling_t)val);
  } else if (!strcmp(variable, "colorbar")) {
    res = s->set_colorbar(s, val);
  } else if (!strcmp(variable, "awb")) {
    res = s->set_whitebal(s, val);
  } else if (!strcmp(variable, "agc")) {
    res = s->set_gain_ctrl(s, val);
  } else if (!strcmp(variable, "aec")) {
    res = s->set_exposure_ctrl(s, val);
  } else if (!strcmp(variable, "hmirror")) {
    res = s->set_hmirror(s, val);
  } else if (!strcmp(variable, "vflip")) {
    res = s->set_vflip(s, val);
  } else if (!strcmp(variable, "awb_gain")) {
    res = s->set_awb_gain(s, val);
  } else if (!strcmp(variable, "agc_gain")) {
    res = s->set_agc_gain(s, val);
  } else if (!strcmp(variable, "aec_value")) {
    res = s->set_aec_value(s, val);
  } else if (!strcmp(variable, "aec2")) {
    res = s->set_aec2(s, val);
  } else if (!strcmp(variable, "dcw")) {
    res = s->set_dcw(s, val);
  } else if (!strcmp(variable, "bpc")) {
    res = s->set_bpc(s, val);
  } else if (!strcmp(variable, "wpc")) {
    res = s->set_wpc(s, val);
  } else if (!strcmp(variable, "raw_gma")) {
    res = s->set_raw_gma(s, val);
  } else if (!strcmp(variable, "lenc")) {
    res = s->set_lenc(s, val);
  } else if (!strcmp(variable, "special_effect")) {
    res = s->set_special_effect(s, val);
  } else if (!strcmp(variable, "wb_mode")) {
    res = s->set_wb_mode(s, val);
  } else if (!strcmp(variable, "ae_level")) {
    res = s->set_ae_level(s, val);
  }
#if defined(LED_GPIO_NUM)
  else if (!strcmp(variable, "led_intensity_tenths") || !strcmp(variable, "led_intensity")) {
    const bool legacy = !strcmp(variable, "led_intensity");
    const int intensity = legacy
                            ? (constrain(val, 0, LED_LEGACY_MAX) * LED_MAX_TENTHS + LED_LEGACY_MAX / 2) / LED_LEGACY_MAX
                            : constrain(val, 0, LED_MAX_TENTHS);
    const int duty = (intensity * LED_MAX_DUTY + LED_MAX_TENTHS / 2) / LED_MAX_TENTHS;
    if (ledcWrite(LED_GPIO_NUM, duty)) {
      led_intensity_tenths = intensity;
    } else {
      res = -1;
    }
  }
#endif
  else {
    log_i("Unknown command: %s", variable);
    res = -1;
  }

  if (res < 0) {
    return httpd_resp_send_500(req);
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, NULL, 0);
}

static int print_reg(char *p, char *end, sensor_t *s, uint16_t reg, uint32_t mask) {
  return snprintf(p, end - p, "\"0x%04x\":%d,", reg, s->get_reg(s, reg, mask));
}

static esp_err_t status_handler(httpd_req_t *req) {
  static char json_response[1024];

  sensor_t *s = esp_camera_sensor_get();
  char *p = json_response;
  char *end = json_response + sizeof(json_response);
  *p++ = '{';

  if (s->id.PID == OV5640_PID || s->id.PID == OV3660_PID) {
    for (int reg = 0x3400; reg < 0x3406; reg += 2) {
      p += print_reg(p, end, s, reg, 0xFFF);  //12 bit
    }
    p += print_reg(p, end, s, 0x3406, 0xFF);

    p += print_reg(p, end, s, 0x3500, 0xFFFF0);  //16 bit
    p += print_reg(p, end, s, 0x3503, 0xFF);
    p += print_reg(p, end, s, 0x350a, 0x3FF);   //10 bit
    p += print_reg(p, end, s, 0x350c, 0xFFFF);  //16 bit

    for (int reg = 0x5480; reg <= 0x5490; reg++) {
      p += print_reg(p, end, s, reg, 0xFF);
    }

    for (int reg = 0x5380; reg <= 0x538b; reg++) {
      p += print_reg(p, end, s, reg, 0xFF);
    }

    for (int reg = 0x5580; reg < 0x558a; reg++) {
      p += print_reg(p, end, s, reg, 0xFF);
    }
    p += print_reg(p, end, s, 0x558a, 0x1FF);  //9 bit
  } else if (s->id.PID == OV2640_PID) {
    p += print_reg(p, end, s, 0xd3, 0xFF);
    p += print_reg(p, end, s, 0x111, 0xFF);
    p += print_reg(p, end, s, 0x132, 0xFF);
  }

  p += snprintf(p, end - p, "\"xclk\":%u,", s->xclk_freq_hz / 1000000);
  p += snprintf(p, end - p, "\"pixformat\":%u,", s->pixformat);
  p += snprintf(p, end - p, "\"framesize\":%u,", s->status.framesize);
  p += snprintf(p, end - p, "\"quality\":%u,", s->status.quality);
  p += snprintf(p, end - p, "\"brightness\":%d,", s->status.brightness);
  p += snprintf(p, end - p, "\"contrast\":%d,", s->status.contrast);
  p += snprintf(p, end - p, "\"saturation\":%d,", s->status.saturation);
  p += snprintf(p, end - p, "\"sharpness\":%d,", s->status.sharpness);
  p += snprintf(p, end - p, "\"special_effect\":%u,", s->status.special_effect);
  p += snprintf(p, end - p, "\"wb_mode\":%u,", s->status.wb_mode);
  p += snprintf(p, end - p, "\"awb\":%u,", s->status.awb);
  p += snprintf(p, end - p, "\"awb_gain\":%u,", s->status.awb_gain);
  p += snprintf(p, end - p, "\"aec\":%u,", s->status.aec);
  p += snprintf(p, end - p, "\"aec2\":%u,", s->status.aec2);
  p += snprintf(p, end - p, "\"ae_level\":%d,", s->status.ae_level);
  p += snprintf(p, end - p, "\"aec_value\":%u,", s->status.aec_value);
  p += snprintf(p, end - p, "\"agc\":%u,", s->status.agc);
  p += snprintf(p, end - p, "\"agc_gain\":%u,", s->status.agc_gain);
  p += snprintf(p, end - p, "\"gainceiling\":%u,", s->status.gainceiling);
  p += snprintf(p, end - p, "\"bpc\":%u,", s->status.bpc);
  p += snprintf(p, end - p, "\"wpc\":%u,", s->status.wpc);
  p += snprintf(p, end - p, "\"raw_gma\":%u,", s->status.raw_gma);
  p += snprintf(p, end - p, "\"lenc\":%u,", s->status.lenc);
  p += snprintf(p, end - p, "\"hmirror\":%u,", s->status.hmirror);
  p += snprintf(p, end - p, "\"vflip\":%u,", s->status.vflip);
  p += snprintf(p, end - p, "\"dcw\":%u,", s->status.dcw);
  p += snprintf(p, end - p, "\"colorbar\":%u", s->status.colorbar);
#if defined(LED_GPIO_NUM)
  const int legacy_intensity = (led_intensity_tenths * LED_LEGACY_MAX + LED_MAX_TENTHS / 2) / LED_MAX_TENTHS;
  p += snprintf(p, end - p, ",\"led_intensity\":%d,\"led_intensity_tenths\":%d", legacy_intensity, led_intensity_tenths);
#else
  p += snprintf(p, end - p, ",\"led_intensity\":-1,\"led_intensity_tenths\":-1");
#endif
  *p++ = '}';
  *p++ = 0;
  httpd_resp_set_type(req, "application/json");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, json_response, strlen(json_response));
}

static esp_err_t xclk_handler(httpd_req_t *req) {
  char *buf = NULL;
  char _xclk[32];

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }
  if (httpd_query_key_value(buf, "xclk", _xclk, sizeof(_xclk)) != ESP_OK) {
    free(buf);
    httpd_resp_send_404(req);
    return ESP_FAIL;
  }
  free(buf);

  int xclk = atoi(_xclk);
  log_i("Set XCLK: %d MHz", xclk);

  sensor_t *s = esp_camera_sensor_get();
  int res = s->set_xclk(s, LEDC_TIMER_0, xclk);
  if (res) {
    return httpd_resp_send_500(req);
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, NULL, 0);
}

static esp_err_t reg_handler(httpd_req_t *req) {
  char *buf = NULL;
  char _reg[32];
  char _mask[32];
  char _val[32];

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }
  if (httpd_query_key_value(buf, "reg", _reg, sizeof(_reg)) != ESP_OK || httpd_query_key_value(buf, "mask", _mask, sizeof(_mask)) != ESP_OK
      || httpd_query_key_value(buf, "val", _val, sizeof(_val)) != ESP_OK) {
    free(buf);
    httpd_resp_send_404(req);
    return ESP_FAIL;
  }
  free(buf);

  int reg = atoi(_reg);
  int mask = atoi(_mask);
  int val = atoi(_val);
  log_i("Set Register: reg: 0x%02x, mask: 0x%02x, value: 0x%02x", reg, mask, val);

  sensor_t *s = esp_camera_sensor_get();
  int res = s->set_reg(s, reg, mask, val);
  if (res) {
    return httpd_resp_send_500(req);
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, NULL, 0);
}

static esp_err_t greg_handler(httpd_req_t *req) {
  char *buf = NULL;
  char _reg[32];
  char _mask[32];

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }
  if (httpd_query_key_value(buf, "reg", _reg, sizeof(_reg)) != ESP_OK || httpd_query_key_value(buf, "mask", _mask, sizeof(_mask)) != ESP_OK) {
    free(buf);
    httpd_resp_send_404(req);
    return ESP_FAIL;
  }
  free(buf);

  int reg = atoi(_reg);
  int mask = atoi(_mask);
  sensor_t *s = esp_camera_sensor_get();
  int res = s->get_reg(s, reg, mask);
  if (res < 0) {
    return httpd_resp_send_500(req);
  }
  log_i("Get Register: reg: 0x%02x, mask: 0x%02x, value: 0x%02x", reg, mask, res);

  char buffer[20];
  const char *val = itoa(res, buffer, 10);
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, val, strlen(val));
}

static int parse_get_var(char *buf, const char *key, int def) {
  char _int[16];
  if (httpd_query_key_value(buf, key, _int, sizeof(_int)) != ESP_OK) {
    return def;
  }
  return atoi(_int);
}

static esp_err_t pll_handler(httpd_req_t *req) {
  char *buf = NULL;

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }

  int bypass = parse_get_var(buf, "bypass", 0);
  int mul = parse_get_var(buf, "mul", 0);
  int sys = parse_get_var(buf, "sys", 0);
  int root = parse_get_var(buf, "root", 0);
  int pre = parse_get_var(buf, "pre", 0);
  int seld5 = parse_get_var(buf, "seld5", 0);
  int pclken = parse_get_var(buf, "pclken", 0);
  int pclk = parse_get_var(buf, "pclk", 0);
  free(buf);

  log_i("Set Pll: bypass: %d, mul: %d, sys: %d, root: %d, pre: %d, seld5: %d, pclken: %d, pclk: %d", bypass, mul, sys, root, pre, seld5, pclken, pclk);
  sensor_t *s = esp_camera_sensor_get();
  int res = s->set_pll(s, bypass, mul, sys, root, pre, seld5, pclken, pclk);
  if (res) {
    return httpd_resp_send_500(req);
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, NULL, 0);
}

static esp_err_t win_handler(httpd_req_t *req) {
  char *buf = NULL;

  if (parse_get(req, &buf) != ESP_OK) {
    return ESP_FAIL;
  }

  int startX = parse_get_var(buf, "sx", 0);
  int startY = parse_get_var(buf, "sy", 0);
  int endX = parse_get_var(buf, "ex", 0);
  int endY = parse_get_var(buf, "ey", 0);
  int offsetX = parse_get_var(buf, "offx", 0);
  int offsetY = parse_get_var(buf, "offy", 0);
  int totalX = parse_get_var(buf, "tx", 0);
  int totalY = parse_get_var(buf, "ty", 0);  // codespell:ignore totaly
  int outputX = parse_get_var(buf, "ox", 0);
  int outputY = parse_get_var(buf, "oy", 0);
  bool scale = parse_get_var(buf, "scale", 0) == 1;
  bool binning = parse_get_var(buf, "binning", 0) == 1;
  free(buf);

  log_i(
    "Set Window: Start: %d %d, End: %d %d, Offset: %d %d, Total: %d %d, Output: %d %d, Scale: %u, Binning: %u", startX, startY, endX, endY, offsetX, offsetY,
    totalX, totalY, outputX, outputY, scale, binning  // codespell:ignore totaly
  );
  sensor_t *s = esp_camera_sensor_get();
  int res = s->set_res_raw(s, startX, startY, endX, endY, offsetX, offsetY, totalX, totalY, outputX, outputY, scale, binning);  // codespell:ignore totaly
  if (res) {
    return httpd_resp_send_500(req);
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  return httpd_resp_send(req, NULL, 0);
}

static esp_err_t index_handler(httpd_req_t *req) {
  httpd_resp_set_type(req, "text/html");
  httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
  sensor_t *s = esp_camera_sensor_get();
  if (s != NULL) {
    if (s->id.PID == OV3660_PID) {
      return httpd_resp_send(req, (const char *)index_ov3660_html_gz, index_ov3660_html_gz_len);
    } else if (s->id.PID == OV5640_PID) {
      return httpd_resp_send(req, (const char *)index_ov5640_html_gz, index_ov5640_html_gz_len);
    } else {
      return httpd_resp_send(req, (const char *)index_ov2640_html_gz, index_ov2640_html_gz_len);
    }
  } else {
    log_e("Camera sensor not found");
    return httpd_resp_send_500(req);
  }
}

void startCameraServer() {
  loadCalibration();
  httpd_config_t config = HTTPD_DEFAULT_CONFIG();
  config.max_uri_handlers = 16;
  config.stack_size = 8192;
  // Keep browser requests off the Arduino loop core used for scheduled OCR.
  config.core_id = 0;

  httpd_uri_t index_uri = {
    .uri = "/",
    .method = HTTP_GET,
    .handler = index_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t status_uri = {
    .uri = "/status",
    .method = HTTP_GET,
    .handler = status_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t cmd_uri = {
    .uri = "/control",
    .method = HTTP_GET,
    .handler = cmd_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t calibration_uri = {};
  calibration_uri.uri = "/calibration";
  calibration_uri.method = HTTP_GET;
  calibration_uri.handler = calibration_handler;

  httpd_uri_t crop_get_uri = {};
  crop_get_uri.uri = "/calibration/crop";
  crop_get_uri.method = HTTP_GET;
  crop_get_uri.handler = crop_get_handler;

  httpd_uri_t crop_post_uri = {};
  crop_post_uri.uri = "/calibration/crop";
  crop_post_uri.method = HTTP_POST;
  crop_post_uri.handler = crop_post_handler;

  httpd_uri_t digit_boxes_uri = {};
  digit_boxes_uri.uri = "/calibration/boxes";
  digit_boxes_uri.method = HTTP_GET;
  digit_boxes_uri.handler = digit_boxes_handler;

  httpd_uri_t reading_uri = {};
  reading_uri.uri = "/reading";
  reading_uri.method = HTTP_GET;
  reading_uri.handler = reading_handler;

  httpd_uri_t send_reading_uri = {};
  send_reading_uri.uri = "/send-reading";
  send_reading_uri.method = HTTP_POST;
  send_reading_uri.handler = send_reading_to_lilygo_handler;

  httpd_uri_t capture_uri = {
    .uri = "/capture",
    .method = HTTP_GET,
    .handler = capture_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t stream_uri = {
    .uri = "/stream",
    .method = HTTP_GET,
    .handler = stream_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t bmp_uri = {
    .uri = "/bmp",
    .method = HTTP_GET,
    .handler = bmp_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t xclk_uri = {
    .uri = "/xclk",
    .method = HTTP_GET,
    .handler = xclk_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t reg_uri = {
    .uri = "/reg",
    .method = HTTP_GET,
    .handler = reg_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t greg_uri = {
    .uri = "/greg",
    .method = HTTP_GET,
    .handler = greg_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t pll_uri = {
    .uri = "/pll",
    .method = HTTP_GET,
    .handler = pll_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  httpd_uri_t win_uri = {
    .uri = "/resolution",
    .method = HTTP_GET,
    .handler = win_handler,
    .user_ctx = NULL
#ifdef CONFIG_HTTPD_WS_SUPPORT
    ,
    .is_websocket = true,
    .handle_ws_control_frames = false,
    .supported_subprotocol = NULL
#endif
  };

  ra_filter_init(&ra_filter, 20);

  log_i("Starting web server on port: '%u'", config.server_port);
  if (httpd_start(&camera_httpd, &config) == ESP_OK) {
    httpd_register_uri_handler(camera_httpd, &index_uri);
    httpd_register_uri_handler(camera_httpd, &cmd_uri);
    httpd_register_uri_handler(camera_httpd, &status_uri);
    httpd_register_uri_handler(camera_httpd, &capture_uri);
    httpd_register_uri_handler(camera_httpd, &reading_uri);
    httpd_register_uri_handler(camera_httpd, &send_reading_uri);
    httpd_register_uri_handler(camera_httpd, &calibration_uri);
    httpd_register_uri_handler(camera_httpd, &digit_boxes_uri);
    httpd_register_uri_handler(camera_httpd, &crop_get_uri);
    httpd_register_uri_handler(camera_httpd, &crop_post_uri);
    httpd_register_uri_handler(camera_httpd, &bmp_uri);

    httpd_register_uri_handler(camera_httpd, &xclk_uri);
    httpd_register_uri_handler(camera_httpd, &reg_uri);
    httpd_register_uri_handler(camera_httpd, &greg_uri);
    httpd_register_uri_handler(camera_httpd, &pll_uri);
    httpd_register_uri_handler(camera_httpd, &win_uri);
  }

  config.server_port += 1;
  config.ctrl_port += 1;
  log_i("Starting stream server on port: '%u'", config.server_port);
  if (httpd_start(&stream_httpd, &config) == ESP_OK) {
    httpd_register_uri_handler(stream_httpd, &stream_uri);
  }
}

void setupLedFlash() {
#if defined(LED_GPIO_NUM)
  if (!ledcAttach(LED_GPIO_NUM, 5000, LED_PWM_BITS)) {
    log_e("Could not configure LED PWM");
  }
#else
  log_i("LED flash is disabled -> LED_GPIO_NUM undefined");
#endif
}
