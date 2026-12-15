"""Produce an atomic, verified PostgreSQL import from an offline SBMS SQLite snapshot.

Never changes the SQLite input. Run with the old app stopped, then apply the SQL
using psql -v ON_ERROR_STOP=1 against the existing TTS database. Existing TTS
tables are untouched. Refuses a populated Pulse device/history database. All
source rows are also retained in a private legacy_sbms archive, including fields
that the new model does not expose (old users/sessions, configuration payloads).
"""
from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import uuid

NAMESPACE = uuid.UUID('14773058-65ae-45dd-9c49-f377835e21a9')


def uid(table, key):
    return str(uuid.uuid5(NAMESPACE, f'{table}:{key}')) if key is not None else None


def parsed(value, fallback=None):
    if value is None or value == '':
        return fallback
    return json.loads(value) if isinstance(value, str) else value


def slug(value, key):
    result = re.sub(r'[^a-z0-9-]+', '-', str(value).lower()).strip('-')
    return (result or f'legacy-{key}')[:36]


def polygon(value):
    points = parsed(value, [])
    ring = [[p['x'], p['y']] if isinstance(p, dict) else p for p in points]
    if len(ring) < 3:
        return None
    if ring[0] != ring[-1]:
        ring.append(ring[0])
    return {'type': 'Polygon', 'coordinates': [ring]}


def generate(source: Path, output: Path, application_id: str, uploads: Path):
    if not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,34}[a-z0-9])?', application_id):
        raise ValueError('Invalid application ID')
    if source.resolve() == output.resolve():
        raise ValueError('Output must not overwrite source')
    os.umask(0o077)
    conn = sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True)
    conn.row_factory = sqlite3.Row
    if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
        raise ValueError('SQLite integrity check failed')
    conn.execute('BEGIN')
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    counts = {t: conn.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in tables}
    if counts.get('sites', 0) > 1:
        raise ValueError('Multiple legacy sites require an explicit site/application mapping; refusing to collapse scopes')
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    source_hash = hashlib.file_digest(source.open('rb'), 'sha256').hexdigest()
    report = {'source_sha256': source_hash, 'application_id': application_id, 'source_counts': counts, 'target_counts': {}, 'history': {}}
    schema = (Path(__file__).resolve().parents[1] / 'web/server/schema.sql').read_text(encoding='utf-8')
    definitions = {}
    for name, body in re.findall(r'CREATE TABLE IF NOT EXISTS pulse\.(\w+)\s*\((.*?)\n\);', schema, re.S):
        definitions[name] = {}
        for line in body.splitlines():
            m = re.match(r'\s*(\w+)\s+(.+?)(?:,)?$', line)
            if m and not line.lstrip().startswith('--'):
                definitions[name][m[1]] = m[2]
    def rows(table):
        if table not in tables:
            return []
        return (dict(r) for r in conn.execute(f'SELECT * FROM "{table}"'))
    def timestamp(r):
        return r.get('created_at') or r.get('requested_at') or r.get('triggered_at') or r.get('first_seen_at') or now
    def common(table, r, key=None):
        return {'id': uid(table, r.get('id') if key is None else key), 'created_at': timestamp(r), 'updated_at': r.get('updated_at') or timestamp(r)}
    def ref(table, r, key):
        return uid(table, r.get(key))
    def encode(value, typ):
        if value is None:
            return r'\N'
        if 'jsonb' in typ:
            return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        if 'bytea' in typ:
            return '\\x' + value.hex()
        if 'boolean' in typ:
            return 'true' if value else 'false'
        if '[]' in typ:
            return '{' + ','.join('"' + str(v).replace('\\', '\\\\').replace('"', '\\"') + '"' for v in value) + '}'
        return str(value)
    with output.open('w', encoding='utf-8', newline='') as sql:
        sql.write("\\set ON_ERROR_STOP on\nBEGIN;\nSET LOCAL TIME ZONE 'UTC';\n")
        sql.write(schema + '\n')
        sql.write("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pulse.end_devices) OR EXISTS (SELECT 1 FROM pulse.uplink_messages) THEN RAISE EXCEPTION 'Pulse already contains device/history data; refusing to merge blindly'; END IF; END $$;\n")
        sql.write('CREATE SCHEMA IF NOT EXISTS legacy_sbms; REVOKE ALL ON SCHEMA legacy_sbms FROM PUBLIC;\n')
        sql.write('CREATE TABLE IF NOT EXISTS legacy_sbms.records (source_table text NOT NULL, source_key text NOT NULL, target_id uuid, data jsonb NOT NULL, PRIMARY KEY(source_table,source_key));\n')
        sql.write("DO $$ BEGIN IF EXISTS (SELECT 1 FROM legacy_sbms.records) THEN RAISE EXCEPTION 'Legacy import already present'; END IF; END $$;\n")
        sql.write("COPY legacy_sbms.records (source_table,source_key,target_id,data) FROM STDIN WITH (FORMAT csv, NULL '\\N');\n")
        writer = csv.writer(sql, lineterminator='\n')
        for table in tables:
            pk = [r['name'] for r in conn.execute(f'PRAGMA table_info("{table}")') if r['pk']]
            for i, r in enumerate(rows(table)):
                for k, v in r.items():
                    if isinstance(v, bytes):
                        r[k] = {'base64': base64.b64encode(v).decode()}
                key = json.dumps([r[k] for k in pk] if pk else [i], separators=(',', ':'))
                writer.writerow([table, key, uid(table,r.get('id',key)), json.dumps(r, ensure_ascii=False, separators=(',', ':'), allow_nan=False)])
        sql.write('\\.\n')

        def copy(table, data):
            fields = definitions[table]
            data = iter(data)
            try:
                first = next(data)
            except StopIteration:
                report['target_counts'][table] = 0
                return
            keys = [k for k in first if k in fields]
            def write(r):
                writer.writerow([encode(r.get(k), fields[k]) for k in keys])
            sql.write(f"COPY pulse.{table} ({','.join(keys)}) FROM STDIN WITH (FORMAT csv, NULL '\\N');\n")
            write(first)
            n = 1
            for r in data:
                write(r)
                n += 1
            sql.write('\\.\n')
            report['target_counts'][table] = n

        copy('sensors', ({**r, **common('sensor_catalog', r), 'sensor_id': slug(r['sensor_code'],r['id'])} for r in rows('sensor_catalog')))
        copy('firmware_modules', ({**r, **common('firmware_modules',r), 'module_id':slug(r['module_key'],r['id'])} for r in rows('firmware_modules')))
        copy('profiles', ({**r, **common('sensor_profiles',r), 'profile_id':slug(r['profile_code'],r['id']), 'capabilities':parsed(r['capabilities_json'],[]), 'configuration_schema':parsed(r['configuration_schema_json'],{}), 'formatter_type':'FORMATTER_JAVASCRIPT' if r['ttn_formatter_type']=='javascript' else 'FORMATTER_CAYENNELPP' if r['payload_encoder_key'].startswith('cayenne_lpp') else 'FORMATTER_NONE', 'formatter_parameter':r['ttn_formatter_code'] or ''} for r in rows('sensor_profiles')))
        copy('profile_fields', ({**r, **common('sensor_profile_fields',r), 'profile_id':ref('sensor_profiles',r,'profile_id'), 'default_value':parsed(r['default_value_json'])} for r in rows('sensor_profile_fields')))
        copy('profile_rules', ({**r, **common('sensor_profile_rules',r), 'profile_id':ref('sensor_profiles',r,'profile_id')} for r in rows('sensor_profile_rules')))
        copy('profile_sensors', ({**r, **common('sensor_profile_sensors',r), 'profile_id':ref('sensor_profiles',r,'profile_id'), 'sensor_id':ref('sensor_catalog',r,'sensor_id'), 'firmware_module_id':ref('firmware_modules',r,'firmware_module_id'), 'configuration':parsed(r['configuration_json'],{})} for r in rows('sensor_profile_sensors')))
        copy('profile_versions', ({**r, **common('sensor_profile_versions',r), 'profile_id':ref('sensor_profiles',r,'profile_id'), 'snapshot':parsed(r['snapshot_json'],{})} for r in rows('sensor_profile_versions')))
        app = {'application_id': application_id}
        copy('buildings', ({**common('buildings',r), **app, 'building_id':f"building-{r['id']}", 'name':r['name'], 'footprint':polygon(r['polygon_points'])} for r in rows('buildings')))
        pictures = []
        floors = []
        for r in rows('floors'):
            picture = None
            if r['image_path']:
                relative = Path(r['image_path'].removeprefix('/uploads/'))
                image = (uploads / relative).resolve()
                if not image.is_relative_to(uploads.resolve()) or not image.is_file():
                    raise ValueError('Missing or unsafe floor image: '+str(relative))
                picture = uid('floor-picture', r['id'])
                pictures.append({'id':picture, 'created_at':timestamp(r), 'updated_at':timestamp(r), 'data':image.read_bytes()})
            floors.append({**common('floors',r), **app, 'floor_id':f"floor-{r['id']}", 'building_id':ref('buildings',r,'building_id'), 'name':r['name'], 'floor_number':r['floor_number'], 'picture_id':picture, 'picture_width':r['image_width'], 'picture_height':r['image_height']})
        copy('pictures',pictures)
        copy('floors',floors)
        copy('zones', ({**common('rooms',r), **app, 'zone_id':f"room-{r['id']}", 'floor_id':ref('floors',r,'floor_id'), 'name':r['room_name'], 'geometry':polygon(r['polygon_points'])} for r in rows('rooms')))
        latest = {r['device_id']:r for r in rows('device_latest_telemetry')}
        links = {r['device_id']:r for r in rows('ble_sensor_links')}
        devices = {r['device_id']:r for r in rows('devices')}
        def mapped_devices():
            for r in devices.values():
                t = latest.get(r['device_id'],{})
                link = links.get(r['device_id'],{})
                yield {**common('devices',r,r['device_id']), **app, 'device_id':r['ttn_device_id'] or r['device_id'], 'dev_eui':r['dev_eui'], 'transport':r['transport'] or 'lorawan', 'role':r['device_role'] or 'sensor', 'name':r['label'], 'map_icon':r['map_icon'], 'placed':bool(r['is_placed']), 'building_id':ref('buildings',r,'building_id'), 'floor_id':ref('floors',r,'floor_id'), 'zone_id':ref('rooms',r,'room_id'), 'asset_id':None, 'x':r['x'], 'y':r['y'], 'profile_id':ref('sensor_profiles',r,'profile_id'), 'profile_version':r['profile_version'], 'capabilities':parsed(next((p['capabilities_json'] for p in rows('sensor_profiles') if p['id']==r['profile_id']),None),[]), 'configuration_status':r['configuration_status'], 'configuration_checksum':r['configuration_checksum'], 'configuration_error':r['configuration_error'], 'configuration_updated_at':r['configuration_updated_at'], 'telemetry':parsed(t.get('telemetry'),{}), 'alarm_active':bool(t.get('alarm_active',False)), 'alarm_message':t.get('alarm_message'), 'last_seen_at':r['last_seen'], 'bridge_device_id':link.get('bridge_device_id'), 'ble_sensor_id':link.get('sensor_id'), 'ble_enabled':bool(link.get('enabled')) if link else None, 'ble_sequence':link.get('last_sequence'), 'ble_rssi':link.get('last_rssi'), 'ble_sample_age':link.get('sample_age_seconds')}
        copy('end_devices',mapped_devices())
        copy('gateways', ({**common('gateways',r), **app, 'gateway_id':r['gateway_id'], 'building_id':ref('buildings',r,'building_id'), 'floor_id':ref('floors',r,'floor_id'), 'x':r['x'], 'y':r['y']} for r in rows('gateways')))
        history_digest = hashlib.sha256()
        def history():
            for r in rows('historical_telemetry'):
                payload = parsed(r['telemetry'])
                history_digest.update(json.dumps([r['device_id'],r['timestamp'],payload],sort_keys=True,separators=(',',':')).encode())
                yield {'id':uid('historical_telemetry',r['id']), 'created_at':r['timestamp'], **app, 'device_id':devices.get(r['device_id'],{}).get('ttn_device_id') or r['device_id'], 'received_at':r['timestamp'], 'decoded_payload':payload}
        copy('uplink_messages',history())
        report['history']['sha256_canonical'] = history_digest.hexdigest()
        report['history']['per_device'] = [dict(r) for r in conn.execute('SELECT device_id,count(*) AS count,min(timestamp) AS first,max(timestamp) AS last FROM historical_telemetry GROUP BY device_id ORDER BY device_id')]
        copy('alarms', ({**r, **common('alarm_history',r), **app, 'profile_id':ref('sensor_profiles',r,'profile_id'), 'actual_value':parsed(r['actual_value_json']), 'telemetry':parsed(r['telemetry']), 'source':r['source'] or 'legacy', 'acknowledged_at':r['acknowledged_at'] if r['acknowledged'] else None, 'resolved_at':(r['resolved_at'] or r['triggered_at']) if r['resolved'] else None} for r in rows('alarm_history')))
        copy('alarm_rule_states', ({**r, **common('profile_alarm_runtime_state',r), **app, 'alarm_id':ref('alarm_history',r,'active_alarm_history_id')} for r in rows('profile_alarm_runtime_state')))
        copy('alarm_rule_overrides', ({**r, **common('device_alarm_overrides',r), **app} for r in rows('device_alarm_overrides')))
        copy('end_device_configurations', ({**r, **common('device_configuration_history',r), **app, 'profile_id':ref('sensor_profiles',r,'profile_id')} for r in rows('device_configuration_history')))
        copy('alarm_recipients', ({**r, **common('alarm_recipients',r)} for r in rows('alarm_recipients')))
        copy('alarm_email_templates', ({**r, **common('alarm_email_template',r)} for r in rows('alarm_email_template')))
        copy('audit_events', ({**r, **common('audit_log',r), **app, 'actor':str(r['actor'] or 'legacy')[:36], 'details':parsed(r['details'])} for r in rows('audit_log')))
        copy('enrollment_candidates', ({**r, **common('device_enrollment_candidates',r), 'ttn_check':parsed(r['ttn_check_json'])} for r in rows('device_enrollment_candidates')))
        copy('gateway_candidates', ({**r, **common('gateway_approval_candidates',r)} for r in rows('gateway_approval_candidates')))
        copy('gateway_journal_cursors', ({**r, **common('gateway_attempt_cursors',r,r['boot_id'])} for r in rows('gateway_attempt_cursors')))
        sql.write('DO $$ BEGIN\n')
        for table,n in report['target_counts'].items():
            sql.write(f"IF (SELECT count(*) FROM pulse.{table}) <> {n} THEN RAISE EXCEPTION 'Migration count mismatch: {table}'; END IF;\n")
        for table,n in counts.items():
            sql.write(f"IF (SELECT count(*) FROM legacy_sbms.records WHERE source_table='{table}') <> {n} THEN RAISE EXCEPTION 'Archive count mismatch: {table}'; END IF;\n")
        # Compare every historical payload/device/timestamp against its untouched archive.
        sql.write("IF EXISTS (SELECT 1 FROM legacy_sbms.records l LEFT JOIN pulse.uplink_messages u ON u.id=l.target_id WHERE l.source_table='historical_telemetry' AND (u.id IS NULL OR u.device_id IS DISTINCT FROM l.data->>'device_id' OR u.received_at IS DISTINCT FROM (l.data->>'timestamp')::timestamptz OR u.decoded_payload IS DISTINCT FROM (l.data->>'telemetry')::jsonb)) THEN RAISE EXCEPTION 'History payload mismatch'; END IF;\n")
        sql.write('END $$;\nCOMMIT;\n')
    conn.close()
    report_path = output.with_suffix('.report.json')
    report_path.write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--application-id',required=True)
    parser.add_argument('--uploads',type=Path,required=True)
    args = parser.parse_args()
    report = generate(args.source,args.output,args.application_id,args.uploads)
    print(json.dumps({'source_counts':report['source_counts'],'target_counts':report['target_counts']},indent=2))
