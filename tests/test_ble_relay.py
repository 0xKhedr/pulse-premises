import base64
import hashlib
import hmac
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app import main
from app.config import settings
from app.services.ble_relay import decode_sample
from app.services.device_lifecycle import remove_device
from app.services.device_profiles import assign_device_profile

KEY = bytes.fromhex("23" * 32)


def packet(sensor="AABBCCDDEE01", sequence=1, temperature=23.5, humidity=47.5, age=1, rssi=-65):
    body = (b"\xb1" + bytes.fromhex(sensor) + sequence.to_bytes(6, "big")
            + round(temperature * 10).to_bytes(2, "big", signed=True) + bytes([round(humidity * 2)]))
    raw = body + hmac.new(KEY, body, hashlib.sha256).digest()[:8] + rssi.to_bytes(1, "big", signed=True) + age.to_bytes(2, "big")
    return base64.b64encode(raw).decode()


@pytest.fixture
def network(client, db_conn, monkeypatch):
    monkeypatch.setattr(settings, "BLE_RELAY_KEY", KEY.hex())
    monkeypatch.setattr(settings, "TTN_WEBHOOK_SECRET", "ble-test-webhook")
    monkeypatch.setattr(settings, "THINGSBOARD_ENABLED", False)
    monkeypatch.setattr(settings, "PREVIEW_MODE", False)
    monkeypatch.setattr(main, "LOCAL_TEST_MODE", True)
    suffix = uuid4().hex[:10]
    password = main.create_password_hash("BleTests123!")
    user = db_conn.execute("""INSERT INTO users(email,name,role,enabled,password_hash,password_salt)
        VALUES (?,'BLE admin','admin',1,?,?)""", (suffix + "@ble.test", password["password_hash"], password["password_salt"]))
    user_id = user.lastrowid
    client.cookies.set("sbms_session", main.create_login_session(db_conn, user_id))
    ids = ["bridge-" + suffix + "-1", "bridge-" + suffix + "-2"]
    euis = ["BBBBBB" + suffix.upper(), "CCCCCC" + suffix.upper()]

    def envelope(bridge=0, payload=None, f_port=30):
        return {"end_device_ids": {"device_id": ids[bridge], "dev_eui": euis[bridge],
                "application_ids": {"application_id": settings.TTN_APP_ID}},
                "uplink_message": {"f_port": f_port, "frm_payload": payload,
                                   "decoded_payload": {"temperature_1": 21, "relative_humidity_2": 50}}}

    for i in range(2):
        result = main.process_ttn_webhook_background(envelope(i, f_port=1))
        assert result["telemetry_stored"]
        response = client.put("/ble-bridges/" + ids[i], json={"enabled": True})
        assert response.status_code == 200, response.text
    db_conn.commit()
    yield client, db_conn, ids, envelope
    with db_conn:
        children = [row[0] for row in db_conn.execute("SELECT device_id FROM ble_sensor_links WHERE bridge_device_id IN (?,?)", ids)]
        db_conn.execute("DELETE FROM ble_sensor_links WHERE bridge_device_id IN (?,?)", ids)
        for device_id in ids + children + ["ble-aabbccddee01", "ble-aabbccddee02"]:
            for table in ("device_latest_telemetry", "historical_telemetry", "device_capabilities", "profile_alarm_runtime_state", "alarm_history", "device_configuration_history"):
                db_conn.execute(f"DELETE FROM {table} WHERE device_id=?", (device_id,))
            db_conn.execute("DELETE FROM device_admission_blocks WHERE device_id=?", (device_id,))
            db_conn.execute("DELETE FROM devices WHERE device_id=?", (device_id,))
        db_conn.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
        db_conn.execute("DELETE FROM users WHERE id=?", (user_id,))
    client.cookies.clear()


def test_webhook_keeps_sensor_identity_and_real_environment_readings(network):
    client, conn, ids, envelope = network
    for sensor, temperature in (("AABBCCDDEE01", 23.5), ("AABBCCDDEE02", -4.5)):
        response = client.post("/ttn-webhook", headers={"X-Webhook-Secret": "ble-test-webhook"},
                               json=envelope(payload=packet(sensor, temperature=temperature)))
        assert response.status_code == 200
        telemetry = main.get_local_latest_telemetry(conn, "ble-" + sensor.lower())
        assert telemetry["temperature_1"] == temperature
        assert telemetry["relative_humidity_2"] == 47.5
        assert telemetry["ble_rssi"] == -65
        assert telemetry["transport"] == "ble"
        assert telemetry["alarms_suppressed"] if "alarms_suppressed" in telemetry else not telemetry["alarm_active"]
        device = conn.execute("SELECT * FROM devices WHERE device_id=?", ("ble-" + sensor.lower(),)).fetchone()
        assert device["dev_eui"] is None and device["app_key"] is None and not device["is_placed"]
    assert main.get_local_latest_telemetry(conn, ids[0])["temperature_1"] == 21
    listing = client.get("/ble-bridges").json()
    assert len([s for s in listing["sensors"] if s["bridge_device_id"] == ids[0]]) == 2
    assert KEY.hex() not in str(listing)


def test_replay_bad_signature_and_wrong_bridge_do_not_replace_readings(network):
    _, conn, _, envelope = network
    first = main.process_ttn_webhook_background(envelope(payload=packet(sequence=42)))
    assert first["telemetry_stored"], first
    for payload, bridge in ((packet(sequence=42), 0), (packet(sequence=41), 0), (packet(sequence=43), 1)):
        result = main.process_ttn_webhook_background(envelope(bridge, payload=payload))
        assert not result["telemetry_stored"]
    raw = bytearray(base64.b64decode(packet(sequence=44)))
    raw[14] ^= 1
    result = main.process_ttn_webhook_background(envelope(payload=base64.b64encode(raw).decode()))
    assert not result["telemetry_stored"]
    assert conn.execute("SELECT last_sequence FROM ble_sensor_links WHERE sensor_id='AABBCCDDEE01'").fetchone()[0] == 42
    assert main.get_local_latest_telemetry(conn, "ble-aabbccddee01")["temperature_1"] == 23.5


def test_route_disable_reassign_and_tenant_boundary(network):
    client, conn, ids, envelope = network
    main.process_ttn_webhook_background(envelope(payload=packet()))
    path = "/ble-sensors/ble-aabbccddee01"
    assert client.patch(path, json={"bridge_device_id": ids[1], "enabled": False}).status_code == 200
    assert not main.process_ttn_webhook_background(envelope(1, payload=packet(sequence=2)))["telemetry_stored"]
    assert client.patch(path, json={"bridge_device_id": ids[1], "enabled": True}).status_code == 200
    assert main.process_ttn_webhook_background(envelope(1, payload=packet(sequence=2)))["telemetry_stored"]
    owner = conn.execute("INSERT INTO clients(name) VALUES (?)", (uuid4().hex,)).lastrowid
    conn.execute("UPDATE devices SET client_id=? WHERE device_id='ble-aabbccddee01'", (owner,))
    conn.commit()
    assert client.patch(path, json={"bridge_device_id": ids[0]}).status_code == 409
    assert not main.process_ttn_webhook_background(envelope(1, payload=packet(sequence=3)))["telemetry_stored"]
    with conn:
        conn.execute("UPDATE devices SET client_id=NULL WHERE device_id='ble-aabbccddee01'")
        conn.execute("DELETE FROM clients WHERE id=?", (owner,))


def test_child_delete_blocks_rediscovery_and_never_deletes_ttn_parent(network, monkeypatch):
    client, conn, ids, envelope = network
    main.process_ttn_webhook_background(envelope(payload=packet()))
    delete = Mock()
    monkeypatch.setattr("app.services.device_lifecycle.ttn_client.delete_device", delete)
    with pytest.raises(HTTPException) as error:
        remove_device(conn, ids[0], "", "test")
    assert error.value.status_code == 409
    response = client.delete("/devices/ble-aabbccddee01")
    assert response.status_code == 200
    result = response.json()
    assert result["transport"] == "ble" and not result["ttn_deleted"]
    delete.assert_not_called()
    audit = conn.execute("SELECT details FROM audit_log WHERE action='delete_device' AND target_id='ble-aabbccddee01' ORDER BY id DESC LIMIT 1").fetchone()[0]
    assert '"ttn_deleted": false' in audit
    assert not main.process_ttn_webhook_background(envelope(payload=packet(sequence=2)))["telemetry_stored"]
    assert client.post(f"/ble-bridges/{ids[0]}/sensors", json={"sensor_id": "AABBCCDDEE01", "label": "Office 308"}).status_code == 201
    assert main.process_ttn_webhook_background(envelope(payload=packet(sequence=3)))["telemetry_stored"]


def test_child_profile_is_local_and_parent_heartbeat_does_not_touch_child(network, monkeypatch):
    _, conn, _, envelope = network
    main.process_ttn_webhook_background(envelope(payload=packet()))
    formatter = Mock()
    monkeypatch.setattr(main, "set_device_formatter_from_profile", formatter)
    profile = main.get_sensor_profile_detail(conn, "CAYENNE_LPP_V1")
    result = assign_device_profile("ble-aabbccddee01", profile["id"], "test")
    assert result["configuration_status"] == "applied"
    formatter.assert_not_called()
    conn.execute("UPDATE devices SET last_seen='2020-01-01 00:00:00' WHERE device_id='ble-aabbccddee01'")
    conn.commit()
    result = main.process_ttn_webhook_background(envelope(payload="sQ==", f_port=32))
    assert result["status"] == "ble_bridge_online"
    assert conn.execute("SELECT last_seen FROM devices WHERE device_id='ble-aabbccddee01'").fetchone()[0].startswith("2020")
    spoof = envelope(payload=None, f_port=1)
    spoof["end_device_ids"]["device_id"] = "ble-aabbccddee01"
    assert not main.process_ttn_webhook_background(spoof)["telemetry_stored"]


def test_non_bridge_and_discovery_limit_reject_without_creating_child(network, monkeypatch):
    client, conn, ids, envelope = network
    assert client.put("/ble-bridges/" + ids[0], json={"enabled": False}).status_code == 200
    assert not main.process_ttn_webhook_background(envelope(payload=packet()))["telemetry_stored"]
    monkeypatch.setattr(settings, "MAX_UNPLACED_DISCOVERED_DEVICES", 0)
    assert not main.process_ttn_webhook_background(envelope(1, payload=packet()))["telemetry_stored"]
    assert conn.execute("SELECT 1 FROM devices WHERE device_id='ble-aabbccddee01'").fetchone() is None


def test_bridge_capacity_is_enforced_for_registration_and_reassignment(network, monkeypatch):
    client, _, ids, envelope = network
    monkeypatch.setattr("app.services.ble_relay.MAX_SENSORS_PER_BRIDGE", 1)
    assert main.process_ttn_webhook_background(envelope(payload=packet()))["telemetry_stored"]
    assert client.post(f"/ble-bridges/{ids[0]}/sensors", json={"sensor_id": "AABBCCDDEE02"}).status_code == 409
    assert client.post(f"/ble-bridges/{ids[1]}/sensors", json={"sensor_id": "AABBCCDDEE02"}).status_code == 201
    assert client.patch("/ble-sensors/ble-aabbccddee02", json={"bridge_device_id": ids[0]}).status_code == 409


@pytest.mark.parametrize("payload", [packet(age=301), packet(humidity=100.5), packet(temperature=125.1), packet(sensor="000000000000"), "!base64", "", None])
def test_invalid_frames_rejected(payload, monkeypatch):
    monkeypatch.setattr(settings, "BLE_RELAY_KEY", KEY.hex())
    with pytest.raises(HTTPException):
        decode_sample(payload)


def test_key_missing_fails_closed(monkeypatch):
    monkeypatch.setattr(settings, "BLE_RELAY_KEY", "")
    with pytest.raises(HTTPException) as error:
        decode_sample(packet())
    assert error.value.status_code == 503
