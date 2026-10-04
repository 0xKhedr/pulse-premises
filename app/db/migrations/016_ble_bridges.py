import sqlite3


def up(conn: sqlite3.Connection) -> None:
    conn.execute("ALTER TABLE devices ADD COLUMN transport TEXT NOT NULL DEFAULT 'lorawan'")
    conn.execute("ALTER TABLE devices ADD COLUMN device_role TEXT NOT NULL DEFAULT 'sensor'")
    conn.execute("""CREATE TABLE ble_sensor_links (
        sensor_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL UNIQUE REFERENCES devices(device_id) ON DELETE CASCADE,
        bridge_device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
        last_sequence INTEGER NOT NULL DEFAULT -1,
        last_rssi INTEGER,
        sample_age_seconds INTEGER,
        last_received_at TEXT,
        enabled INTEGER NOT NULL DEFAULT 1
    )""")
    conn.execute("CREATE INDEX idx_ble_links_bridge ON ble_sensor_links(bridge_device_id)")
