"""Generate matching private BLE key headers without printing the key."""
from __future__ import annotations

import argparse
import re
import secrets
from pathlib import Path

from dotenv import dotenv_values, set_key

ROOT = Path(__file__).resolve().parents[1]
SKETCHES = (
    "ble_gateway", "temp_humid_ble_device", "xiao_nrf52840_tracker",
    "solar_device/main_node_ble", "solar_device/tilt_angle_ble",
    "solar_device/CameraWebServer2",
)


def generate(env_file: Path, firmware_root: Path) -> list[Path]:
    value = str(dotenv_values(env_file).get("BLE_RELAY_KEY") or "").strip()
    if not value:
        value = secrets.token_hex(32).upper()
        set_key(str(env_file), "BLE_RELAY_KEY", value, quote_mode="never")
    if not re.fullmatch(r"[0-9A-Fa-f]{64}", value):
        raise ValueError("BLE_RELAY_KEY must contain exactly 64 hexadecimal characters")
    values = ", ".join("0x" + value[i:i+2] for i in range(0,64,2))
    content = "#pragma once\n#include <stdint.h>\n// Generated private building BLE key; do not commit or share.\n"
    content += f"static const uint8_t SBMS_BLE_KEY[32] = {{{values}}};\n"
    targets = []
    for sketch in SKETCHES:
        target = firmware_root / sketch / "ble_network_key.h"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        targets.append(target)
    return targets


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=ROOT / "web" / ".env.local")
    args = parser.parse_args()
    try:
        targets = generate(args.env_file, ROOT / "firmware")
    except ValueError as exc:
        parser.exit(1, str(exc) + "\n")
    print("BLE key stored in environment file; existing keys are preserved (value hidden).")
    for target in targets:
        print(f"Generated {target}")
    print("Use the same BLE_RELAY_KEY in the platform server's web/.env.local, then restart SBMS.")


if __name__ == "__main__":
    main()
