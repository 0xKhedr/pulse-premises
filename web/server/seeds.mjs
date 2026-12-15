import { readFileSync } from 'node:fs';
import path from 'node:path';
import { insert, one, transaction } from './db.mjs';
import { slug } from './ids.mjs';

/** Seeds the built-in sensor profiles into an empty device library. */
export async function seed() {
  if (await one('SELECT 1 FROM pulse.profiles LIMIT 1')) return;
  const seeds = JSON.parse(readFileSync(path.join(process.cwd(), 'server/seeds.json'), 'utf8'));
  await transaction(async () => {
    if (await one('SELECT 1 FROM pulse.profiles LIMIT 1 FOR UPDATE')) return;
    for (const profile of seeds.sensor_profiles) {
      const row = await insert('profiles', {
        profile_id: slug(profile.profile_code),
        profile_code: profile.profile_code,
        profile_name: profile.profile_name,
        profile_version: profile.profile_version,
        node_type: profile.node_type,
        description: profile.description,
        capabilities: JSON.parse(profile.capabilities_json),
        configuration_schema: profile.configuration_schema_json,
        payload_encoder_key: profile.payload_encoder_key,
        payload_version: profile.payload_version,
        f_port: profile.f_port,
        uplink_interval_seconds: profile.uplink_interval_seconds,
        formatter_type: profile.ttn_formatter_type === 'javascript' ? 'FORMATTER_JAVASCRIPT' : /^cayenne_lpp/.test(profile.payload_encoder_key) ? 'FORMATTER_CAYENNELPP' : 'FORMATTER_NONE',
        formatter_parameter: profile.ttn_formatter_code,
        tb_device_profile_name: profile.tb_device_profile_name,
        icon_type: profile.icon_type,
        icon_color: profile.icon_color,
        status: profile.status,
        enabled: !!profile.enabled,
        is_system: !!profile.is_system,
        schema_checksum: profile.schema_checksum,
      });
      for (const field of seeds.sensor_profile_fields.filter(item => item.profile_id === profile.id)) {
        const { id, profile_id, created_at, updated_at, default_value_json, ...rest } = field;
        await insert('profile_fields', {
          ...rest,
          profile_id: row.id,
          signed: !!rest.signed,
          required: !!rest.required,
          nullable: !!rest.nullable,
          visible_floor: !!rest.visible_floor,
          visible_dashboard: !!rest.visible_dashboard,
          auto_learned: !!rest.auto_learned,
          default_value: default_value_json,
        });
      }
      for (const rule of seeds.sensor_profile_rules.filter(item => item.profile_id === profile.id)) {
        const { id, profile_id, created_at, updated_at, ...rest } = rule;
        await insert('profile_rules', {
          ...rest,
          profile_id: row.id,
          expected_boolean: rest.expected_boolean == null ? null : !!rest.expected_boolean,
          auto_resolve: !!rest.auto_resolve,
          enabled: !!rest.enabled,
        });
      }
    }
  });
}
