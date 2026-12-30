#include <Wire.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <esp_mac.h>
#include <math.h>
#include "BleAuth.h"
#include "PulseControl.h"
static PulseControl control;

#define I2C_SDA  21
#define I2C_SCL  22
#define MPU_ADDR 0x68

#define DEVICE_NAME "Tilt_Angle_Node"

const unsigned long SEND_INTERVAL = 1000;
unsigned long lastSendTime = 0;
NimBLEAdvertising* pAdvertising = nullptr;
static uint8_t sensorIdentity[6];
static uint64_t nextSequence = 0, sequenceLimit = 0;

// Reserve before use so a reset/power loss cannot repeat a transmitted counter.
static bool reserveSequence(uint64_t& sequence) {
  if (nextSequence >= sequenceLimit) {
    Preferences prefs;
    if (!prefs.begin("sbms_tilt", false)) return false;
    const uint64_t first = prefs.getULong64("seq_next", 0);
    if (first > BleRelay::MaxSequence - 256) { prefs.end(); return false; }
    const uint64_t limit = first + 256;
    const bool saved = prefs.putULong64("seq_next", limit) == sizeof(uint64_t);
    prefs.end();
    if (!saved) return false;
    nextSequence = first;
    sequenceLimit = limit;
  }
  sequence = nextSequence++;
  return true;
}

bool readMPU6050Raw(int16_t &ax, int16_t &ay, int16_t &az) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);

  if (Wire.endTransmission(false) != 0) return false;

  uint8_t bytesReceived = Wire.requestFrom(
    (uint8_t)MPU_ADDR,
    (uint8_t)6,
    (uint8_t)true
  );

  if (bytesReceived < 6) return false;

  ax = (int16_t)((Wire.read() << 8) | Wire.read());
  ay = (int16_t)((Wire.read() << 8) | Wire.read());
  az = (int16_t)((Wire.read() << 8) | Wire.read());

  return ax != 0 || ay != 0 || az != 0;
}

// B3 tilt sample: stable identity, monotonic counter, two signed 12-bit angles,
// and the same HMAC used by the existing Pulse BLE relay protocol.
bool updateTiltAdvertising(float pitch, float roll) {
  if (!isfinite(pitch) || !isfinite(roll) || fabsf(pitch) > 180 || fabsf(roll) > 180) return false;
  uint64_t counter;
  if (!reserveSequence(counter)) return false;
  const int16_t pitch10 = (int16_t)lroundf(pitch * 10.0f);
  const int16_t roll10  = (int16_t)lroundf(roll * 10.0f);

  uint8_t manufacturer[BleRelay::FrameSize + 2] = {0xFF, 0xFF};
  BleRelay::tiltBody(manufacturer + 2, sensorIdentity, counter, pitch10, roll10);
  if (!BleRelay::sign(manufacturer + 2)) return false;
  return control.publish(manufacturer + 2);
}

void setup() {
  Serial.begin(115200);
  delay(1500);

  Serial.println("\n--- TILT ANGLE NODE STARTING ---");

  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setTimeOut(50);

  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x6B);
  Wire.write(0x00);
  uint8_t err = Wire.endTransmission();

  Serial.print("MPU6050 status: ");
  Serial.println(err == 0 ? "OK" : "ERROR");

  if (esp_read_mac(sensorIdentity, ESP_MAC_WIFI_STA) != ESP_OK) {
    Serial.println("BLE identity unavailable; reset to retry.");
    while (true) delay(1000);
  }
  Serial.print("[BLE SENSOR ID] ");
  for (uint8_t b : sensorIdentity) Serial.printf("%02X", b);
  Serial.println();
  NimBLEDevice::init(DEVICE_NAME);
  pAdvertising = NimBLEDevice::getAdvertising();
  pAdvertising->setConnectableMode(BLE_GAP_CONN_MODE_NON);
  pAdvertising->enableScanResponse(false);
  pAdvertising->setMinInterval(160);
  pAdvertising->setMaxInterval(240);
  if (!control.begin(pAdvertising, sensorIdentity)) Serial.println("[Pulse] Control unavailable");

  Serial.println("BLE advertising initialized.");
  Serial.print("Device name: ");
  Serial.println(DEVICE_NAME);
  Serial.println("Waiting for a valid tilt reading; main node relays signed BLE samples to Pulse.");
}

void loop() {
  const uint32_t period = control.poll(SEND_INTERVAL);
  const uint32_t elapsed = millis() - lastSendTime;
  if (lastSendTime && elapsed < period) { delay(5); return; }
  lastSendTime = lastSendTime ? lastSendTime + (elapsed / period) * period : millis();

  int16_t ax = 0;
  int16_t ay = 0;
  int16_t az = 0;

  if (!readMPU6050Raw(ax, ay, az)) {
    control.clearSample();
    Serial.println("MPU6050 reading ERROR!");
    return;
  }

  float pitch = atan2(
    (float)ax,
    sqrt((float)ay * ay + (float)az * az)
  ) * 180.0 / PI;

  float roll = atan2(
    (float)ay,
    sqrt((float)ax * ax + (float)az * az)
  ) * 180.0 / PI;

  if (!updateTiltAdvertising(pitch, roll)) {
    Serial.println("BLE sample not sent: check counter storage and BLE initialization.");
    return;
  }

  Serial.print("MPU_OK=YES | Advertising: TILT:");
  Serial.print(pitch, 1);
  Serial.print(",");
  Serial.println(roll, 1);
}
