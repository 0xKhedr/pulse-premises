"""Authenticated BLE environment frames transported by an approved LoRaWAN node."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
from dataclasses import dataclass

from fastapi import HTTPException

from app.config import settings
from app.services.join_enrollment import uplink_is_blocked

DATA_PORT = 30
HEARTBEAT_PORT = 32
VERSION = 0xB1
MAX_AGE_SECONDS = 300
MAX_SENSORS_PER_BRIDGE = 32


def audit(conn, action: str, device_id: str, details: dict | None = None, actor: str = "ble_relay") -> None:
    conn.execute("""INSERT INTO audit_log(actor,action,target_type,target_id,message,details)
        VALUES (?,?,'device',?,?,?)""", (actor, action, device_id, action.replace("_", " "), json.dumps(details or {})))


@dataclass(frozen=True)
class Sample:
    sensor_id: str
    sequence: int
    temperature: float
    humidity: float
    rssi: int
    age_seconds: int


def relay_key() -> bytes:
    value = settings.BLE_RELAY_KEY.strip()
    if not re.fullmatch(r"[0-9A-Fa-f]{64}", value):
        raise HTTPException(503, "BLE relay key is not configured; run tools/generate_ble_credentials.py")
    return bytes.fromhex(value)


def decode_sample(encoded: str) -> Sample:
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, "Invalid BLE relay Base64") from exc
    if len(raw) != 27 or raw[0] != VERSION:
        raise HTTPException(422, "Expected a version-1, 27-byte BLE relay frame")
    expected = hmac.new(relay_key(), raw[:16], hashlib.sha256).digest()[:8]
    if not hmac.compare_digest(expected, raw[16:24]):
        raise HTTPException(422, "BLE sample authentication failed")
    sensor_id = raw[1:7].hex().upper()
    temperature = int.from_bytes(raw[13:15], "big", signed=True) / 10
    humidity = raw[15] / 2
    rssi = int.from_bytes(raw[24:25], "big", signed=True)
    age = int.from_bytes(raw[25:27], "big")
    if sensor_id in {"000000000000", "FFFFFFFFFFFF"} or not -80 <= temperature <= 125 or humidity > 100:
        raise HTTPException(422, "BLE identity or environmental reading is invalid")
    if not -127 <= rssi <= 0 or age > MAX_AGE_SECONDS:
        raise HTTPException(422, "BLE sample is too old or has invalid signal strength")
    return Sample(sensor_id, int.from_bytes(raw[7:13], "big"), temperature, humidity, rssi, age)


def require_bridge(conn, device_id: str) -> dict:
    row = conn.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Bridge device not found")
    device = dict(row)
    if (device["transport"] != "lorawan" or device["device_role"] != "ble_bridge"
            or not device["dev_eui"] or uplink_is_blocked(conn, device_id, device["dev_eui"])):
        raise HTTPException(409, "Choose an approved LoRaWAN device enabled as a BLE bridge")
    return device


def _client_id(conn, device: dict):
    if device.get("client_id") is not None:
        return device["client_id"]
    row = conn.execute("""SELECT s.client_id FROM devices d
        LEFT JOIN rooms r ON r.id=d.room_id
        LEFT JOIN floors f ON f.id=COALESCE(d.floor_id,r.floor_id)
        LEFT JOIN buildings b ON b.id=COALESCE(d.building_id,f.building_id)
        LEFT JOIN sites s ON s.id=COALESCE(d.site_id,b.site_id) WHERE d.device_id=?""", (device["device_id"],)).fetchone()
    return row["client_id"] if row else None


def _same_client(conn, sensor: dict, bridge: dict) -> None:
    owner = _client_id(conn, sensor)
    if owner is not None and owner != _client_id(conn, bridge):
        raise HTTPException(409, "BLE sensor and bridge must belong to the same client")


def require_capacity(conn, bridge_id: str) -> None:
    count = conn.execute("SELECT COUNT(*) FROM ble_sensor_links WHERE bridge_device_id=?", (bridge_id,)).fetchone()[0]
    if count >= MAX_SENSORS_PER_BRIDGE:
        raise HTTPException(409, "This bridge already has 32 sensors; choose another bridge")


def ensure_sensor(conn, bridge: dict, sensor_id: str) -> dict:
    device_id = "ble-" + sensor_id.lower()
    if uplink_is_blocked(conn, device_id, ""):
        raise HTTPException(409, "BLE sensor is blocked; explicitly register it again to allow reception")
    row = conn.execute("SELECT * FROM ble_sensor_links WHERE sensor_id=?", (sensor_id,)).fetchone()
    if row:
        if not row["enabled"] or row["bridge_device_id"] != bridge["device_id"]:
            raise HTTPException(409, "BLE sensor is disabled or assigned to another bridge")
        sensor = dict(conn.execute("SELECT * FROM devices WHERE device_id=?", (row["device_id"],)).fetchone())
        _same_client(conn, sensor, bridge)
        return sensor
    if conn.execute("SELECT 1 FROM devices WHERE device_id=?", (device_id,)).fetchone():
        raise HTTPException(409, "BLE sensor identity conflicts with an existing device")
    require_capacity(conn, bridge["device_id"])
    count = conn.execute("SELECT COUNT(*) FROM devices WHERE is_placed=0").fetchone()[0]
    if count >= settings.MAX_UNPLACED_DISCOVERED_DEVICES:
        raise HTTPException(429, "Discovery inbox is full; commission or remove unplaced devices")
    profile = conn.execute("""SELECT * FROM sensor_profiles WHERE profile_code='CAYENNE_LPP_V1'
        AND enabled=1 AND LOWER(status)='active'""").fetchone()
    if profile is None:
        raise HTTPException(409, "Activate the Cayenne LPP profile before adding BLE sensors")
    conn.execute("""INSERT INTO devices(chip_mac,device_id,label,node_type,transport,device_role,
        profile_id,profile_code,profile_version,payload_version,configuration_checksum,
        configuration_status,is_placed,status)
        VALUES (?,?,?,'environment','ble','sensor',?,?,?,?,?,'valid',0,'unknown')""",
        ("ble:" + sensor_id, device_id, "BLE " + sensor_id, profile["id"], profile["profile_code"],
         profile["profile_version"], profile["payload_version"], profile["schema_checksum"] or ""))
    conn.execute("INSERT INTO ble_sensor_links(sensor_id,device_id,bridge_device_id) VALUES (?,?,?)",
                 (sensor_id, device_id, bridge["device_id"]))
    audit(conn, "ble_sensor_discovered", device_id, {"bridge_device_id": bridge["device_id"], "sensor_id": sensor_id})
    return dict(conn.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone())


def route_sample(conn, bridge_id: str, encoded: str) -> tuple[dict, dict, Sample]:
    sample = decode_sample(encoded)
    # Serialize discovery and compare-and-update across concurrent webhook workers.
    conn.execute("BEGIN IMMEDIATE")
    try:
        bridge = require_bridge(conn, bridge_id)
        sensor = ensure_sensor(conn, bridge, sample.sensor_id)
        updated = conn.execute("""UPDATE ble_sensor_links SET last_sequence=?,last_rssi=?,
            sample_age_seconds=?,last_received_at=CURRENT_TIMESTAMP
            WHERE sensor_id=? AND last_sequence<?""",
            (sample.sequence, sample.rssi, sample.age_seconds, sample.sensor_id, sample.sequence))
        if not updated.rowcount:
            raise HTTPException(409, "Duplicate or replayed BLE sample")
        conn.execute("UPDATE devices SET status='online',last_seen=CURRENT_TIMESTAMP WHERE device_id=?",
                     (sensor["device_id"],))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return sensor, {"temperature_1": sample.temperature, "relative_humidity_2": sample.humidity}, sample


def remove_sensor(conn, device: dict, actor: str) -> dict:
    device_id = device["device_id"]
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("""INSERT INTO device_admission_blocks(application_id,device_id,state,actor)
            VALUES (?,?,'deleted',?) ON CONFLICT(application_id,device_id) DO UPDATE SET
            state='deleted',actor=excluded.actor,updated_at=CURRENT_TIMESTAMP""",
            (settings.TTN_APP_ID, device_id, actor))
        for table in ("device_latest_telemetry", "device_capabilities", "profile_alarm_runtime_state"):
            conn.execute(f"DELETE FROM {table} WHERE device_id=?", (device_id,))
        conn.execute("""UPDATE alarm_history SET resolved=1,resolved_by=?,resolved_at=CURRENT_TIMESTAMP,
            resolved_reason='BLE sensor deleted' WHERE device_id=? AND resolved=0""", (actor, device_id))
        conn.execute("DELETE FROM devices WHERE device_id=?", (device_id,))
        audit(conn, "ble_sensor_deleted", device_id, actor=actor)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"status": "deleted", "device_id": device_id, "ttn_deleted": False, "transport": "ble"}
