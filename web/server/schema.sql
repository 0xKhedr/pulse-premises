-- Pulse tables, in schema "pulse" of The Things Stack's database.
-- They follow the style of TTS's own tables: a uuid "id" primary key,
-- created_at/updated_at (set by the application), string identifiers
-- (application_id, device_id, ...) of at most 36 characters with
-- "<entity>_id_index" unique indexes, internal references by uuid and no
-- foreign key constraints. Entities that TTS already stores (users,
-- applications, end devices, gateways) are referenced by their TTS
-- identifiers, never copied.

CREATE SCHEMA IF NOT EXISTS pulse;

-- Signed-in users: the TTS OAuth tokens behind a Pulse session cookie.
CREATE TABLE IF NOT EXISTS pulse.user_sessions (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  user_id character varying(36) NOT NULL,
  is_admin boolean NOT NULL,
  session_secret character varying NOT NULL,
  access_token character varying NOT NULL,
  refresh_token character varying NOT NULL,
  expires_at timestamp with time zone
);
CREATE INDEX IF NOT EXISTS user_session_user_index ON pulse.user_sessions (user_id);

-- Floor plan images, like TTS's pictures table.
CREATE TABLE IF NOT EXISTS pulse.pictures (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  deleted_at timestamp with time zone,
  data bytea
);
CREATE INDEX IF NOT EXISTS idx_pictures_deleted_at ON pulse.pictures (deleted_at);

-- Premises. A site is a TTS application. Geometry and positions use the frame of
-- the map an item sits on: lon/lat on the site map, image pixels (y down) on a floor plan.
CREATE TABLE IF NOT EXISTS pulse.buildings (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  building_id character varying(36) NOT NULL,
  name character varying,
  footprint jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS building_id_index ON pulse.buildings (application_id, building_id);

CREATE TABLE IF NOT EXISTS pulse.floors (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  floor_id character varying(36) NOT NULL,
  building_id uuid NOT NULL,
  name character varying,
  floor_number character varying,
  picture_id uuid,
  picture_width integer,
  picture_height integer
);
CREATE UNIQUE INDEX IF NOT EXISTS floor_id_index ON pulse.floors (application_id, floor_id);
CREATE INDEX IF NOT EXISTS idx_floors_building_id ON pulse.floors (building_id);

-- A zone is on the site map (floor_id NULL) or on a floor.
CREATE TABLE IF NOT EXISTS pulse.zones (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  zone_id character varying(36) NOT NULL,
  floor_id uuid,
  name character varying,
  geometry jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS zone_id_index ON pulse.zones (application_id, zone_id);
CREATE INDEX IF NOT EXISTS idx_zones_floor_id ON pulse.zones (floor_id);

-- An asset is on the site (both NULL), on a floor or in a zone.
CREATE TABLE IF NOT EXISTS pulse.assets (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  asset_id character varying(36) NOT NULL,
  floor_id uuid,
  zone_id uuid,
  name character varying
);
CREATE UNIQUE INDEX IF NOT EXISTS asset_id_index ON pulse.assets (application_id, asset_id);
CREATE INDEX IF NOT EXISTS idx_assets_floor_id ON pulse.assets (floor_id);
CREATE INDEX IF NOT EXISTS idx_assets_zone_id ON pulse.assets (zone_id);

-- Pulse's part of an end device, next to the IS/NS/AS/JS parts that TTS keeps.
-- BLE sensors relayed by a bridge exist only here (transport 'ble').
CREATE TABLE IF NOT EXISTS pulse.end_devices (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  dev_eui character varying(16),
  transport character varying NOT NULL,
  role character varying NOT NULL,
  name character varying,
  map_icon character varying,
  -- Placement: placed is true once the device is assigned to the site; the deepest
  -- of asset/zone/floor is what the user chose, its ancestors are derived.
  placed boolean NOT NULL,
  building_id uuid,
  floor_id uuid,
  zone_id uuid,
  asset_id uuid,
  x numeric,
  y numeric,
  profile_id uuid,
  profile_version integer,
  capabilities character varying[],
  configuration_status character varying,
  configuration_checksum character varying,
  configuration_error character varying,
  configuration_updated_at timestamp with time zone,
  telemetry jsonb,
  alarm_active boolean NOT NULL,
  alarm_message character varying,
  last_seen_at timestamp with time zone,
  -- BLE sensors: the bridge that relays them and the replay guard.
  bridge_device_id character varying(36),
  ble_sensor_id character varying(12),
  ble_enabled boolean,
  ble_sequence bigint,
  ble_rssi integer,
  ble_sample_age integer
);
CREATE UNIQUE INDEX IF NOT EXISTS end_device_id_index ON pulse.end_devices (application_id, device_id);
CREATE INDEX IF NOT EXISTS end_device_dev_eui_index ON pulse.end_devices (dev_eui);
CREATE UNIQUE INDEX IF NOT EXISTS end_device_ble_sensor_index ON pulse.end_devices (ble_sensor_id);
CREATE INDEX IF NOT EXISTS idx_end_devices_profile_id ON pulse.end_devices (profile_id);
CREATE INDEX IF NOT EXISTS idx_end_devices_floor_id ON pulse.end_devices (floor_id);

-- Per-bridge RSSI sightings for BLE indoor trackers (latest sighting per tracker+bridge).
CREATE TABLE IF NOT EXISTS pulse.ble_sightings (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  bridge_device_id character varying(36) NOT NULL,
  ble_sequence bigint NOT NULL,
  rssi integer NOT NULL,
  sample_age integer NOT NULL,
  observed_at timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ble_sighting_index ON pulse.ble_sightings (application_id, device_id, bridge_device_id);
CREATE INDEX IF NOT EXISTS idx_ble_sightings_device ON pulse.ble_sightings (application_id, device_id);

-- Pulse's part of a gateway: the site (application) and floor it is placed on.
CREATE TABLE IF NOT EXISTS pulse.gateways (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  gateway_id character varying(36) NOT NULL,
  application_id character varying(36) NOT NULL,
  building_id uuid,
  floor_id uuid,
  x numeric,
  y numeric
);
CREATE UNIQUE INDEX IF NOT EXISTS gateway_id_index ON pulse.gateways (gateway_id);
CREATE INDEX IF NOT EXISTS idx_gateways_application_id ON pulse.gateways (application_id);

-- Uplinks received through the TTS webhook (open-source TTS keeps no history).
CREATE TABLE IF NOT EXISTS pulse.uplink_messages (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  received_at timestamp with time zone NOT NULL,
  decoded_payload jsonb
);
CREATE INDEX IF NOT EXISTS uplink_message_device_index ON pulse.uplink_messages (application_id, device_id, received_at);

-- Device library: hardware sensors, firmware drivers and sensor profiles.
CREATE TABLE IF NOT EXISTS pulse.sensors (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  sensor_id character varying(36) NOT NULL,
  sensor_code character varying NOT NULL,
  manufacturer character varying,
  model character varying NOT NULL,
  use_case character varying,
  protocol character varying NOT NULL,
  default_bus character varying,
  default_address character varying,
  datasheet_url character varying,
  description text,
  enabled boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sensor_id_index ON pulse.sensors (sensor_id);

CREATE TABLE IF NOT EXISTS pulse.firmware_modules (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  module_id character varying(36) NOT NULL,
  module_key character varying NOT NULL,
  display_name character varying NOT NULL,
  driver_class character varying NOT NULL,
  protocol character varying NOT NULL,
  library_name character varying,
  library_version character varying,
  supported_board character varying NOT NULL,
  min_firmware_version character varying,
  source_file character varying,
  notes text,
  enabled boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS firmware_module_id_index ON pulse.firmware_modules (module_id);

CREATE TABLE IF NOT EXISTS pulse.profiles (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  profile_id character varying(36) NOT NULL,
  profile_code character varying NOT NULL,
  profile_name character varying NOT NULL,
  profile_version integer NOT NULL,
  node_type character varying NOT NULL,
  description text,
  capabilities character varying[] NOT NULL,
  configuration_schema jsonb NOT NULL,
  payload_encoder_key character varying NOT NULL,
  payload_version integer NOT NULL,
  f_port integer NOT NULL,
  uplink_interval_seconds integer NOT NULL,
  formatter_type character varying NOT NULL,
  formatter_parameter text NOT NULL,
  tb_device_profile_name character varying,
  icon_type character varying NOT NULL,
  icon_color character varying,
  status character varying NOT NULL,
  enabled boolean NOT NULL,
  is_system boolean NOT NULL,
  schema_checksum character varying,
  created_by character varying(36),
  updated_by character varying(36)
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_id_index ON pulse.profiles (profile_id);
CREATE UNIQUE INDEX IF NOT EXISTS profile_code_index ON pulse.profiles (profile_code);

CREATE TABLE IF NOT EXISTS pulse.profile_fields (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  profile_id uuid NOT NULL,
  field_key character varying NOT NULL,
  label character varying NOT NULL,
  unit character varying,
  data_type character varying NOT NULL,
  payload_order integer,
  byte_offset integer,
  byte_length integer,
  scale numeric NOT NULL,
  signed boolean NOT NULL,
  endianness character varying NOT NULL,
  required boolean NOT NULL,
  nullable boolean NOT NULL,
  display_order integer NOT NULL,
  precision_digits integer,
  visible_floor boolean NOT NULL,
  visible_dashboard boolean NOT NULL,
  min_value numeric,
  max_value numeric,
  default_value jsonb,
  auto_learned boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_field_index ON pulse.profile_fields (profile_id, field_key);

CREATE TABLE IF NOT EXISTS pulse.profile_rules (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  profile_id uuid NOT NULL,
  rule_code character varying NOT NULL,
  field_key character varying NOT NULL,
  operator character varying NOT NULL,
  threshold_value numeric,
  threshold_value_2 numeric,
  expected_boolean boolean,
  expected_text character varying,
  severity character varying NOT NULL,
  alarm_type character varying NOT NULL,
  message_template character varying NOT NULL,
  debounce_seconds integer NOT NULL,
  cooldown_seconds integer NOT NULL,
  auto_resolve boolean NOT NULL,
  enabled boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_rule_index ON pulse.profile_rules (profile_id, rule_code);

CREATE TABLE IF NOT EXISTS pulse.profile_sensors (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  profile_id uuid NOT NULL,
  sensor_id uuid NOT NULL,
  firmware_module_id uuid,
  role character varying NOT NULL,
  required boolean NOT NULL,
  configuration jsonb NOT NULL,
  display_order integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_sensor_index ON pulse.profile_sensors (profile_id, sensor_id, role);

CREATE TABLE IF NOT EXISTS pulse.profile_versions (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  profile_id uuid NOT NULL,
  version integer NOT NULL,
  snapshot jsonb NOT NULL,
  change_note character varying,
  created_by character varying(36)
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_version_index ON pulse.profile_versions (profile_id, version);

-- Profile assignments over time.
CREATE TABLE IF NOT EXISTS pulse.end_device_configurations (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  profile_id uuid,
  profile_version integer,
  configuration_status character varying NOT NULL,
  configuration_checksum character varying,
  source character varying NOT NULL,
  requested_by character varying(36)
);
CREATE INDEX IF NOT EXISTS idx_end_device_configurations_device ON pulse.end_device_configurations (application_id, device_id);

-- Alarms raised by profile rules, battery/signal checks and the offline watchdog.
CREATE TABLE IF NOT EXISTS pulse.alarms (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  node_type character varying,
  alarm_type character varying,
  alarm_message character varying,
  source character varying NOT NULL,
  severity character varying,
  profile_id uuid,
  profile_version integer,
  rule_code character varying,
  field_key character varying,
  operator character varying,
  threshold_value numeric,
  threshold_value_2 numeric,
  actual_value jsonb,
  telemetry jsonb,
  acknowledged_at timestamp with time zone,
  acknowledged_by character varying(36),
  resolved_at timestamp with time zone,
  resolved_by character varying(36),
  resolved_reason character varying
);
CREATE INDEX IF NOT EXISTS alarm_device_index ON pulse.alarms (application_id, device_id);
CREATE INDEX IF NOT EXISTS idx_alarms_created_at ON pulse.alarms (created_at);

-- Debounce/cooldown state of each profile rule on each device.
CREATE TABLE IF NOT EXISTS pulse.alarm_rule_states (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  rule_code character varying NOT NULL,
  is_condition_active boolean NOT NULL,
  first_matched_at timestamp with time zone,
  last_triggered_at timestamp with time zone,
  last_cleared_at timestamp with time zone,
  alarm_id uuid,
  occurrence_count integer NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS alarm_rule_state_index ON pulse.alarm_rule_states (application_id, device_id, rule_code);

-- Per-device changes to a profile rule; NULL inherits the profile value.
CREATE TABLE IF NOT EXISTS pulse.alarm_rule_overrides (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  rule_code character varying NOT NULL,
  threshold_value numeric,
  threshold_value_2 numeric,
  enabled boolean,
  note character varying,
  updated_by character varying(36)
);
CREATE UNIQUE INDEX IF NOT EXISTS alarm_rule_override_index ON pulse.alarm_rule_overrides (application_id, device_id, rule_code);

CREATE TABLE IF NOT EXISTS pulse.alarm_recipients (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  email character varying NOT NULL,
  enabled boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS alarm_recipient_email_index ON pulse.alarm_recipients (email);

-- A single row: the alarm e-mail template.
CREATE TABLE IF NOT EXISTS pulse.alarm_email_templates (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  subject_template character varying NOT NULL,
  body_template text NOT NULL
);

CREATE TABLE IF NOT EXISTS pulse.audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  actor character varying(36) NOT NULL,
  action character varying NOT NULL,
  target_type character varying,
  target_id character varying,
  application_id character varying(36),
  message character varying,
  details jsonb
);
CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON pulse.audit_events (created_at);

-- Over-the-air enrollment: join requests verified against the shared AppKey.
CREATE TABLE IF NOT EXISTS pulse.enrollment_candidates (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  dev_eui character varying(16) NOT NULL,
  join_eui character varying(16) NOT NULL,
  device_id character varying(36) NOT NULL,
  status character varying NOT NULL,
  verified_key_hash character varying NOT NULL,
  last_seen_at timestamp with time zone NOT NULL,
  seen_count integer NOT NULL,
  gateway_id character varying(36),
  rssi numeric,
  snr numeric,
  decided_by character varying(36),
  decided_at timestamp with time zone,
  registration_error character varying,
  online_at timestamp with time zone,
  ttn_check jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS enrollment_candidate_index ON pulse.enrollment_candidates (application_id, dev_eui);

-- Unregistered gateways seen in the stack's connection log.
CREATE TABLE IF NOT EXISTS pulse.gateway_candidates (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  identity character varying NOT NULL,
  eui character varying(16),
  observed_gateway_id character varying(36),
  protocol character varying NOT NULL,
  source_ip character varying,
  reason character varying NOT NULL,
  first_seen_at timestamp with time zone NOT NULL,
  last_seen_at timestamp with time zone NOT NULL,
  seen_count integer NOT NULL,
  status character varying NOT NULL,
  gateway_id character varying(36),
  decided_by character varying(36),
  decided_at timestamp with time zone,
  registration_error character varying
);
CREATE UNIQUE INDEX IF NOT EXISTS gateway_candidate_identity_index ON pulse.gateway_candidates (identity);

CREATE TABLE IF NOT EXISTS pulse.gateway_journal_cursors (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  boot_id character varying NOT NULL,
  sequence bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS gateway_journal_cursor_index ON pulse.gateway_journal_cursors (boot_id);

-- Analytics dashboard settings (thresholds, electricity tariff, freshness, timezone).
CREATE TABLE IF NOT EXISTS pulse.dashboard_settings (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  setting_key character varying(64) NOT NULL,
  setting_value jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS dashboard_setting_key_index ON pulse.dashboard_settings (setting_key);

-- Latest command per BLE child. Signed sensor acknowledgements confirm application;
-- a confirmed LoRaWAN downlink only confirms reception by its intermediate bridge.
CREATE TABLE IF NOT EXISTS pulse.ble_downlinks (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  application_id character varying(36) NOT NULL,
  device_id character varying(36) NOT NULL,
  bridge_device_id character varying(36) NOT NULL,
  sequence bigint NOT NULL,
  kind character varying NOT NULL,
  interval_seconds integer,
  message character varying,
  status character varying NOT NULL,
  applied_at timestamp with time zone,
  error character varying
);
CREATE UNIQUE INDEX IF NOT EXISTS ble_downlink_device_index ON pulse.ble_downlinks (application_id,device_id);
