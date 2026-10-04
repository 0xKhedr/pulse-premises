#pragma once

#include "DisplayMessage.h"

namespace EpaperLayout {
// FreeMonoBold12pt has a 14-pixel advance. At most 28 columns and five
// baselines (160..256) fit between the office heading and the footer.
constexpr size_t LargeColumns = 28;
constexpr size_t LargeRows = 5;

inline bool useLargeBody(const char* text) {
    size_t row = 0, column = 0;
    for (; *text; ++text) {
        if (*text == '\n') {
            ++row;
            column = 0;
        } else {
            if (column == LargeColumns) { ++row; column = 0; }
            ++column;
        }
        if (row >= LargeRows) return false;
    }
    return true;
}
}
