import re

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from app.config import settings
from app.db.connection import get_db_connection as db
from app.main import get_current_user_from_request
from app.services.ble_relay import _same_client, audit, ensure_sensor, relay_key, require_bridge, require_capacity
from app.services.device_label import sanitize_label
from app.services.device_state import build_device_state
from app.services.join_enrollment import uplink_is_blocked

router = APIRouter()


def require_admin(request: Request) -> str:
    user = get_current_user_from_request(request)
    if not user or str(user.get("role") or "").lower() != "admin":
        raise HTTPException(403, "Administrator access required")
    return str(user.get("email") or user.get("id") or "admin")


class BridgeUpdate(BaseModel):
    enabled: bool = True


class SensorRegistration(BaseModel):
    sensor_id: str = Field(pattern=r"^[0-9A-Fa-f]{12}$")
    label: str | None = Field(default=None, max_length=48)


class SensorRoute(BaseModel):
    bridge_device_id: str = Field(min_length=1, max_length=100)
    enabled: bool = True


@router.get("/ble-bridges")
def list_bridges(request: Request):
    require_admin(request)
    conn = db()
    try:
        bridges = []
        candidates = []
        for row in conn.execute("""SELECT device_id,label,dev_eui,transport,device_role,client_id,
            site_id,building_id,floor_id,is_placed,last_seen,status FROM devices
            WHERE transport='lorawan' AND dev_eui IS NOT NULL ORDER BY COALESCE(label,device_id)"""):
            device = dict(row)
            if uplink_is_blocked(conn, device["device_id"], device["dev_eui"]):
                continue
            device.update(build_device_state(device))
            candidates.append(device)
            if device["device_role"] == "ble_bridge":
                bridges.append(device)
        sensors = []
        for row in conn.execute("""SELECT d.device_id,d.label,d.client_id,d.floor_id,d.is_placed,
            d.last_seen,d.status,l.* FROM ble_sensor_links l JOIN devices d ON d.device_id=l.device_id
            ORDER BY COALESCE(d.label,d.device_id)"""):
            sensor = dict(row)
            sensor["enabled"] = bool(sensor["enabled"])
            sensor.update(build_device_state(sensor))
            sensors.append(sensor)
        return {"bridges": bridges, "sensors": sensors, "candidates": candidates,
                "key_configured": bool(re.fullmatch(r"[0-9A-Fa-f]{64}", settings.BLE_RELAY_KEY.strip()))}
    finally:
        conn.close()


@router.put("/ble-bridges/{device_id}")
def configure_bridge(device_id: str, data: BridgeUpdate, request: Request):
    actor = require_admin(request)
    if data.enabled:
        relay_key()
    conn = db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        device = conn.execute("SELECT * FROM devices WHERE device_id=?", (device_id,)).fetchone()
        if device is None:
            raise HTTPException(404, "Device not found")
        if (device["transport"] != "lorawan" or not device["dev_eui"]
                or uplink_is_blocked(conn, device_id, device["dev_eui"])):
            raise HTTPException(409, "Select an approved LoRaWAN node")
        if not data.enabled and conn.execute("SELECT 1 FROM ble_sensor_links WHERE bridge_device_id=?", (device_id,)).fetchone():
            raise HTTPException(409, "Reassign or remove the bridge's BLE sensors first")
        conn.execute("UPDATE devices SET device_role=?,updated_at=CURRENT_TIMESTAMP WHERE device_id=?",
                     ("ble_bridge" if data.enabled else "sensor", device_id))
        audit(conn, "ble_bridge_enabled" if data.enabled else "ble_bridge_disabled", device_id, actor=actor)
        conn.commit()
        return {"device_id": device_id, "enabled": data.enabled}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/ble-bridges/{device_id}/sensors", status_code=201)
def register_sensor(device_id: str, data: SensorRegistration, request: Request):
    actor = require_admin(request)
    conn = db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        bridge = require_bridge(conn, device_id)
        sensor_id = data.sensor_id.upper()
        if sensor_id in {"000000000000", "FFFFFFFFFFFF"}:
            raise HTTPException(422, "Invalid BLE sensor identity")
        label = sanitize_label(data.label) if data.label is not None else None
        if data.label is not None and not label:
            raise HTTPException(422, "Use a valid device name")
        conn.execute("DELETE FROM device_admission_blocks WHERE application_id=? AND device_id=?",
                     (settings.TTN_APP_ID, "ble-" + sensor_id.lower()))
        sensor = ensure_sensor(conn, bridge, sensor_id)
        if label:
            conn.execute("UPDATE devices SET label=?,label_locked=1 WHERE device_id=?", (label, sensor["device_id"]))
        audit(conn, "ble_sensor_registered", sensor["device_id"], {"bridge_device_id": device_id}, actor)
        conn.commit()
        return {"device_id": sensor["device_id"], "sensor_id": sensor_id, "bridge_device_id": device_id}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.patch("/ble-sensors/{device_id}")
def configure_sensor_route(device_id: str, data: SensorRoute, request: Request):
    actor = require_admin(request)
    conn = db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        bridge = require_bridge(conn, data.bridge_device_id)
        sensor = conn.execute("SELECT * FROM devices WHERE device_id=? AND transport='ble'", (device_id,)).fetchone()
        if sensor is None:
            raise HTTPException(404, "BLE sensor not found")
        _same_client(conn, dict(sensor), bridge)
        current = conn.execute("SELECT bridge_device_id FROM ble_sensor_links WHERE device_id=?", (device_id,)).fetchone()
        if current is None:
            raise HTTPException(409, "BLE sensor has no registered route")
        if current["bridge_device_id"] != data.bridge_device_id:
            require_capacity(conn, data.bridge_device_id)
        conn.execute("UPDATE ble_sensor_links SET bridge_device_id=?,enabled=? WHERE device_id=?",
                     (data.bridge_device_id, int(data.enabled), device_id))
        audit(conn, "ble_sensor_route_updated", device_id, data.model_dump(), actor)
        conn.commit()
        return {"device_id": device_id, **data.model_dump()}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
