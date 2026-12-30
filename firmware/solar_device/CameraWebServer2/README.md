# Solar ESP-CAM

Build CameraWebServer2.ino with the ESP32-CAM board (esp32:esp32:esp32cam)
and NimBLE-Arduino. Keep the supplied partitions.csv and both private headers
ble_network_key.h and camera_wifi.private.h with this sketch.

On the camera hotspot, open /calibration and save a valid crop. The camera
resumes automatic readings with that crop on reboot. It samples every 20
seconds until configured. In Pulse select the camera, open Configuration
and queue a sampling interval of 30–86,400 seconds. The camera saves it
in NVS and sends a signed acknowledgment through the bridge. Keep NVS
intact when flashing to preserve calibration and counters. Messages print
on Serial at 115200 baud. An unreadable image generates a status report.
The bridge transmits only the newest buffered sample per camera per cycle.
