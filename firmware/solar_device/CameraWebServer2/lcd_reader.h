#pragma once

#include <stdint.h>

namespace lcd {
constexpr int frameWidth = 320;
constexpr int frameHeight = 240;
constexpr int textCapacity = frameWidth / 8 + 2;

struct Crop {
  int x;
  int y;
  int width;
  int height;
};

constexpr Crop defaultCrop = {16, 70, 270, 150};

inline bool validCrop(const Crop &crop) {
  return crop.x >= 0 && crop.y >= 0 &&
         crop.width >= 16 && crop.width <= frameWidth &&
         crop.height >= 24 && crop.height <= frameHeight &&
         crop.x <= frameWidth - crop.width && crop.y <= frameHeight - crop.height;
}

// Input is a packed RGB888 frame. Output has crop.width * crop.height bytes.
void prepare(const uint8_t *rgb, const Crop &crop, uint8_t *contrast);
struct DigitBoxes {
  Crop boxes[textCapacity - 1];
  int count;
};

bool read(const uint8_t *contrast, const Crop &crop, char (&text)[textCapacity],
          DigitBoxes *boxes = nullptr);
}
