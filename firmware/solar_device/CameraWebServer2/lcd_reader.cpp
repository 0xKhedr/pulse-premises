#include "lcd_reader.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>


namespace lcd {
namespace {
constexpr int step = 2;
constexpr int maxSlots = (frameWidth + step - 1) / step;
constexpr uint8_t masks[] = {0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f};

struct Digit {
  char value;
  int score;
};

int luma(const uint8_t *rgb, int x, int y) {
  x = std::clamp(x, 0, frameWidth - 1);
  y = std::clamp(y, 0, frameHeight - 1);
  const uint8_t *p = rgb + 3 * (y * frameWidth + x);
  return (77 * p[0] + 150 * p[1] + 29 * p[2]) >> 8;
}

int sample(const uint8_t *image, const Crop &crop, int x, int y) {
  if (x <= 0 || x >= crop.width - 1 || y <= 0 || y >= crop.height - 1) {
    return 0;
  }
  int a = y * crop.width + x;
  return std::max({image[a], image[a - 1], image[a + 1], image[a - crop.width], image[a + crop.width]});
}

int middle(int a, int b, int c) {
  return a + b + c - std::min({a, b, c}) - std::max({a, b, c});
}

Digit decode(const uint8_t *image, const Crop &crop, int x, int y, int h, int w, int lean, const int (&row)[7]) {
  const int positions[] = {0, w, w, 0, -w, -w, 0};
  int levels[7];
  for (int s = 0; s < 7; s++) {
    int cx = x + positions[s] + lean * row[s] / h;
    int cy = y - row[s];
    const bool horizontal = positions[s] == 0;
    int dx = horizontal ? w / 2 : lean / 9;
    int dy = horizontal ? 0 : -h / 9;
    levels[s] = middle(sample(image, crop, cx - dx, cy - dy), sample(image, crop, cx, cy),
                       sample(image, crop, cx + dx, cy + dy));
  }

  Digit best = {'?', 0};
  int second = 0;
  for (int digit = 0; digit < 10; digit++) {
    int score = 0;
    bool fits = true;
    for (int s = 0; s < 7; s++) {
      if (masks[digit] & (1 << s)) {
        if (levels[s] < 5) {
          fits = false;
          break;
        }
        score += std::min(levels[s], 21) - 3;
      } else {
        score -= std::max(levels[s] - 4, 0) * 2;
      }
    }
    if (!fits) {
      continue;
    }
    if (score > best.score) {
      second = best.score;
      best = {static_cast<char>('0' + digit), score};
    } else {
      second = std::max(second, score);
    }
  }
  return best.score >= 12 && best.score - second >= 4 ? best : Digit{'?', 0};
}

int dotScore(const uint8_t *image, const Crop &crop, int x, int y, int width, int height) {
  int best = 0;
  for (int dy = -height / 10; dy <= height / 12; dy += 2) {
    for (int dx = -width / 6; dx <= width / 6; dx += 2) {
      int cx = x + dx;
      int cy = y + dy;
      int center = sample(image, crop, cx, cy);
      int above = sample(image, crop, cx, cy - std::max(5, height / 8));
      int below = sample(image, crop, cx, cy + std::max(5, height / 8));
      best = std::max(best, center - std::max(above, below));
    }
  }
  return best;
}
}

void prepare(const uint8_t *rgb, const Crop &crop, uint8_t *contrast) {
  // Compare each pixel with its surroundings to reduce lighting gradients.
  for (int row = 0; row < crop.height; row++) {
    int y = crop.y + row;
    for (int column = 0; column < crop.width; column++) {
      int x = crop.x + column;
      int center = (4 * luma(rgb, x, y) + luma(rgb, x - 1, y) + luma(rgb, x + 1, y) +
                    luma(rgb, x, y - 1) + luma(rgb, x, y + 1)) / 8;
      int surround = (luma(rgb, x - 6, y) + luma(rgb, x + 6, y) +
                      luma(rgb, x, y - 6) + luma(rgb, x, y + 6) +
                      luma(rgb, x - 5, y - 5) + luma(rgb, x + 5, y - 5) +
                      luma(rgb, x - 5, y + 5) + luma(rgb, x + 5, y + 5)) / 8;
      contrast[row * crop.width + column] = std::max(0, surround - center);
    }
  }
}

bool read(const uint8_t *contrast, const Crop &crop, char (&text)[textCapacity], DigitBoxes *boxes) {
  text[0] = '\0';
  int bestScore = 0;
  int runnerUp = 0;
  int bestStart = 0, bestGap = 0, bestBottom = 0;
  int bestHeight = 0, bestWidth = 0, bestLean = 0;
  if (boxes) {
    boxes->count = 0;
  }
  const int slots = (crop.width + step - 1) / step;
  Digit rowDigits[maxSlots];

  for (int h = 22; h <= 100; h += 4) {
    const int row[] = {h, 3 * h / 4, h / 4, 0, h / 4, 3 * h / 4, h / 2};
    for (int lean : {0, h / 7, h / 4}) {
      for (int pitch : {h * 7 / 10, h * 8 / 10, h * 9 / 10}) {
        int gap = (pitch + step / 2) / step;
        int halfWidth = pitch / 3;
        for (int y = h + 1; y < crop.height - 1; y += 4) {
          for (int i = 0; i < slots; i++) {
            int x = i * step;
            rowDigits[i] = decode(contrast, crop, x, y, h, halfWidth, lean, row);
          }
          for (int i = 0; i < slots; i++) {
            if (!rowDigits[i].score || (i >= gap && rowDigits[i - gap].score)) {
              continue;
            }

            char candidate[textCapacity];
            int length = 0;
            int count = 0;
            int score = 0;
            int decimal = -1;
            int strongestDot = 12;
            for (int j = i; j < slots && rowDigits[j].score; j += gap) {
              candidate[length++] = rowDigits[j].value;
              count++;
              score += rowDigits[j].score;
              if (j + gap < slots && rowDigits[j + gap].score) {
                int dot = dotScore(contrast, crop, j * step + pitch / 2, y, pitch, h);
                if (dot > strongestDot) {
                  strongestDot = dot;
                  decimal = length;
                }
              }
            }

            // Favor fits supported by a row of distinct digits.
            score += count * 10;
            if (decimal > 0) {
              score += strongestDot;
              std::memmove(candidate + decimal + 1, candidate + decimal, length - decimal);
              candidate[decimal] = '.';
              length++;
            }
            candidate[length] = '\0';
            if (score > bestScore) {
              if (std::strcmp(text, candidate) != 0) {
                runnerUp = bestScore;
              }
              bestScore = score;
              std::strcpy(text, candidate);
              bestStart = i * step;
              bestGap = gap * step;
              bestBottom = y;
              bestHeight = h;
              bestWidth = halfWidth;
              bestLean = lean;
            } else if (score > runnerUp && std::strcmp(text, candidate) != 0) {
              runnerUp = score;
            }
          }
        }
      }
    }
  }

  bool recognized = bestScore >= 42 && bestScore - runnerUp >= 8;
  if (recognized && boxes) {
    const int rows[] = {bestHeight, 3 * bestHeight / 4, bestHeight / 4, 0,
                        bestHeight / 4, 3 * bestHeight / 4, bestHeight / 2};
    const int offsets[] = {0, bestWidth, bestWidth, 0, -bestWidth, -bestWidth, 0};
    int center = bestStart;
    for (const char *digit = text; *digit; ++digit) {
      if (*digit == '.') {
        continue;
      }
      int left = crop.width, right = 0, top = crop.height, bottom = 0;
      const int padding = std::max(2, bestHeight / 14);
      for (int s = 0; s < 7; ++s) {
        if (!(masks[*digit - '0'] & (1 << s))) {
          continue;
        }
        const bool horizontal = offsets[s] == 0;
        int x = center + offsets[s] + bestLean * rows[s] / bestHeight;
        int y = bestBottom - rows[s];
        int dx = horizontal ? bestWidth : bestLean / 9;
        int dy = horizontal ? 0 : bestHeight / 4;
        left = std::min(left, x - dx - padding);
        right = std::max(right, x + dx + padding + 1);
        top = std::min(top, y - dy - padding);
        bottom = std::max(bottom, y + dy + padding + 1);
      }
      left = std::clamp(left, 0, crop.width - 1);
      top = std::clamp(top, 0, crop.height - 1);
      right = std::clamp(right, left + 1, crop.width);
      bottom = std::clamp(bottom, top + 1, crop.height);
      boxes->boxes[boxes->count++] = {crop.x + left, crop.y + top, right - left, bottom - top};
      center += bestGap;
    }
  }
  return recognized;
}
}
