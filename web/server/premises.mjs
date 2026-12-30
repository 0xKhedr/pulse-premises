import sharp from 'sharp';
import { RIGHTS, requireRights } from './auth.mjs';
import { audit } from './audit.mjs';
import { insert, one, query, transaction, update } from './db.mjs';
import { ApiError, check, notFound, number } from './errors.mjs';
import { csv } from './exports.mjs';
import { newId } from './ids.mjs';
import { tts } from './tts.mjs';

// Premises of a site (a TTS application): buildings, floors, zones and assets,
// with TTS-style messages: { ids: { application_ids, <kind>_id }, ... }.

const applicationIds = applicationId => ({ application_id: applicationId });
const ref = (kind, id) => (id ? { [`${kind}_id`]: id } : null);
const times = row => ({ created_at: row.created_at, updated_at: row.updated_at });

/** Keeps only the requested top-level fields (plus ids), like TTS field masks. */
export function masked(message, query) {
  const paths = (query.get('field_mask') || '').split(',').map(path => path.trim().split('.')[0]).filter(Boolean);
  return paths.length ? Object.fromEntries(Object.entries(message).filter(([key]) => key === 'ids' || paths.includes(key))) : message;
}
/** The field mask paths of an update request; each must be one of the allowed ones. */
export function maskPaths(body, allowed) {
  const paths = body.field_mask?.paths;
  check(Array.isArray(paths) && paths.length, 'field_mask.paths is required');
  for (const path of paths) check(allowed.includes(path), `Field ${path} cannot be updated`);
  return paths;
}

function polygon(value) {
  if (value == null) return null;
  const ring = value?.type === 'Polygon' && Array.isArray(value.coordinates) ? value.coordinates[0] : null;
  check(Array.isArray(ring) && ring.length >= 4 && ring.every(point => Array.isArray(point) && point.length >= 2 && point.every(Number.isFinite)), 'Geometry must be a GeoJSON polygon with at least three points');
  return JSON.stringify({ type: 'Polygon', coordinates: [ring.map(([x, y]) => [x, y])] });
}
function name(value) {
  const text = String(value ?? '').trim();
  check(text.length > 0 && text.length <= 100, 'name is required (at most 100 characters)');
  return text;
}

// Rows with the string identifiers of what they reference, for messages.
const SELECT = {
  buildings: 'SELECT b.* FROM pulse.buildings b',
  floors: 'SELECT f.*, b.building_id AS building_ref FROM pulse.floors f JOIN pulse.buildings b ON b.id=f.building_id',
  zones: 'SELECT z.*, f.floor_id AS floor_ref FROM pulse.zones z LEFT JOIN pulse.floors f ON f.id=z.floor_id',
  assets: 'SELECT a.*, f.floor_id AS floor_ref, z.zone_id AS zone_ref FROM pulse.assets a LEFT JOIN pulse.floors f ON f.id=a.floor_id LEFT JOIN pulse.zones z ON z.id=a.zone_id',
};
const ALIAS = { buildings: 'b', floors: 'f', zones: 'z', assets: 'a' };
const ORDER = { buildings: 'b.name', floors: "NULLIF(regexp_replace(f.floor_number, '[^0-9.-]', '', 'g'), '')::numeric NULLS LAST, f.name", zones: 'z.name', assets: 'a.name' };

export const MESSAGES = {
  buildings: row => ({ ids: { application_ids: applicationIds(row.application_id), building_id: row.building_id }, ...times(row), name: row.name, footprint: row.footprint }),
  floors: row => ({
    ids: { application_ids: applicationIds(row.application_id), floor_id: row.floor_id },
    ...times(row),
    building_ids: ref('building', row.building_ref),
    name: row.name,
    floor_number: row.floor_number,
    picture: row.picture_id ? { sizes: { 0: `/api/v3/pulse/applications/${row.application_id}/floors/${row.floor_id}/picture?v=${row.picture_id}` } } : null,
    picture_width: row.picture_width,
    picture_height: row.picture_height,
  }),
  zones: row => ({ ids: { application_ids: applicationIds(row.application_id), zone_id: row.zone_id }, ...times(row), floor_ids: ref('floor', row.floor_ref), name: row.name, geometry: row.geometry }),
  assets: row => ({ ids: { application_ids: applicationIds(row.application_id), asset_id: row.asset_id }, ...times(row), floor_ids: ref('floor', row.floor_ref), zone_ids: ref('zone', row.zone_ref), name: row.name }),
};
const SINGULAR = { buildings: 'building', floors: 'floor', zones: 'zone', assets: 'asset' };

export async function listRows(table, applicationId) {
  return query(`${SELECT[table]} WHERE ${ALIAS[table]}.application_id=$1 ORDER BY ${ORDER[table]}`, [applicationId]);
}
export async function getRow(table, applicationId, id) {
  const row = await one(`${SELECT[table]} WHERE ${ALIAS[table]}.application_id=$1 AND ${ALIAS[table]}.${SINGULAR[table]}_id=$2`, [applicationId, id]);
  if (!row) throw notFound(SINGULAR[table]);
  return row;
}
/** The internal uuid of a referenced entity ({ floor_id: 'x' } -> uuid), or null. */
async function resolve(table, applicationId, ids) {
  const id = ids?.[`${SINGULAR[table]}_id`];
  return id ? (await getRow(table, applicationId, id)).id : null;
}

/**
 * Resolves a placement given as { floor_ids?, zone_ids?, asset_ids? } to internal
 * ids with derived ancestors. The deepest given level wins; given ancestors must agree.
 */
export async function resolvePlacement(applicationId, placement = {}) {
  let asset = null, zone = null, floor = null;
  if (placement.asset_ids) asset = await getRow('assets', applicationId, placement.asset_ids.asset_id);
  const zoneId = placement.zone_ids?.zone_id;
  if (asset?.zone_id || zoneId) {
    zone = asset?.zone_id ? await one('SELECT * FROM pulse.zones WHERE id=$1', [asset.zone_id]) : await getRow('zones', applicationId, zoneId);
    check(!zoneId || zone.zone_id === zoneId, 'The asset is not in this zone');
  }
  const floorId = placement.floor_ids?.floor_id;
  const floorUuid = asset?.floor_id ?? zone?.floor_id;
  if (floorUuid || floorId) {
    floor = floorUuid ? await one('SELECT * FROM pulse.floors WHERE id=$1', [floorUuid]) : await getRow('floors', applicationId, floorId);
    check(!floorId || floor.floor_id === floorId, 'The zone or asset is not on this floor');
  }
  return { building_id: floor?.building_id ?? null, floor_id: floor?.id ?? null, zone_id: zone?.id ?? null, asset_id: asset?.id ?? null };
}

/** Lookup from internal ids to string ids, for placement messages. */
export async function premisesIndex(applicationId) {
  const index = new Map();
  for (const table of Object.keys(SELECT)) {
    for (const row of await query(`SELECT id, ${SINGULAR[table]}_id AS ref FROM pulse.${table} WHERE application_id=$1`, [applicationId])) index.set(row.id, row.ref);
  }
  return index;
}
export function placementMessage(row, index) {
  const at = (kind, id) => (id && index.get(id) ? { [`${kind}_id`]: index.get(id) } : null);
  return {
    building_ids: at('building', row.building_id),
    floor_ids: at('floor', row.floor_id),
    zone_ids: at('zone', row.zone_id),
    asset_ids: at('asset', row.asset_id),
    x: row.x == null ? null : Number(row.x),
    y: row.y == null ? null : Number(row.y),
  };
}

async function savePicture(embedded) {
  check(embedded && typeof embedded.data === 'string', 'picture.embedded.data is required');
  const bytes = Buffer.from(embedded.data, 'base64');
  check(bytes.length > 0 && bytes.length <= 20 * 1024 * 1024, 'The image must be at most 20 MB');
  let result;
  try {
    const image = sharp(bytes, { limitInputPixels: 40000000, failOn: 'error' }).rotate();
    const { format } = await image.metadata();
    check(['jpeg', 'png', 'webp'].includes(format), 'Use a JPEG, PNG or WebP image');
    result = await image.png().toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('invalid_argument', 'invalid_picture', 'Invalid or unsupported image');
  }
  const picture = await insert('pictures', { data: result.data });
  return { picture_id: picture.id, picture_width: result.info.width, picture_height: result.info.height };
}

/** Column values from a create/update message, for the given field mask paths. */
async function columns(table, applicationId, message, paths) {
  const row = {};
  for (const path of paths) {
    if (path === 'name') row.name = name(message.name);
    else if (path === 'footprint') row.footprint = polygon(message.footprint);
    else if (path === 'geometry') row.geometry = polygon(message.geometry);
    else if (path === 'floor_number') row.floor_number = message.floor_number == null ? null : String(message.floor_number).slice(0, 20);
    else if (path === 'building_ids') row.building_id = await resolve('buildings', applicationId, message.building_ids);
    else if (path === 'floor_ids') row.floor_id = await resolve('floors', applicationId, message.floor_ids);
    else if (path === 'zone_ids') row.zone_id = await resolve('zones', applicationId, message.zone_ids);
    else if (path === 'picture') Object.assign(row, message.picture ? await savePicture(message.picture.embedded) : { picture_id: null, picture_width: null, picture_height: null });
  }
  if (table === 'floors' && 'building_id' in row) check(row.building_id, 'A floor needs building_ids');
  if (table === 'assets' && row.zone_id) row.floor_id = (await one('SELECT floor_id FROM pulse.zones WHERE id=$1', [row.zone_id])).floor_id;
  return row;
}
const FIELDS = {
  buildings: ['name', 'footprint'],
  floors: ['name', 'floor_number', 'building_ids', 'picture'],
  zones: ['name', 'geometry', 'floor_ids'],
  assets: ['name', 'floor_ids', 'zone_ids'],
};

/** Deletes an entity and what it contains; devices and gateways on it stay, without that place. */
async function removeEntity(table, row) {
  const ids = { buildings: [], floors: [], zones: [], assets: [] };
  ids[table].push(row.id);
  if (table === 'buildings') ids.floors.push(...(await query('SELECT id FROM pulse.floors WHERE building_id=$1', [row.id])).map(r => r.id));
  if (ids.floors.length) ids.zones.push(...(await query('SELECT id FROM pulse.zones WHERE floor_id = ANY($1)', [ids.floors])).map(r => r.id));
  if (table !== 'assets') ids.assets.push(...(await query('SELECT id FROM pulse.assets WHERE floor_id = ANY($1) OR zone_id = ANY($2)', [ids.floors, ids.zones])).map(r => r.id));
  // A device keeps the levels above the removed one.
  const clear = { buildings: ['building_id', 'floor_id', 'zone_id', 'asset_id', 'x', 'y'], floors: ['building_id', 'floor_id', 'zone_id', 'asset_id', 'x', 'y'], zones: ['zone_id', 'asset_id'], assets: ['asset_id'] }[table];
  const column = `${SINGULAR[table]}_id`;
  const devices = await query(`UPDATE pulse.end_devices SET ${clear.map(c => `${c}=NULL`).join(',')}, updated_at=now() WHERE ${column}=$1 OR asset_id = ANY($2) RETURNING device_id`, [row.id, ids.assets]);
  if (['buildings', 'floors'].includes(table)) await query(`UPDATE pulse.gateways SET building_id=NULL, floor_id=NULL, x=NULL, y=NULL, updated_at=now() WHERE ${column}=$1`, [row.id]);
  await query('DELETE FROM pulse.asset_schedules WHERE asset_id = ANY($1)', [ids.assets]);
  await query('DELETE FROM pulse.assets WHERE id = ANY($1)', [ids.assets]);
  await query('DELETE FROM pulse.zones WHERE id = ANY($1)', [ids.zones]);
  const pictures = (await query('DELETE FROM pulse.floors WHERE id = ANY($1) RETURNING picture_id', [ids.floors])).map(r => r.picture_id).filter(Boolean);
  await query('DELETE FROM pulse.pictures WHERE id = ANY($1)', [pictures]);
  if (table === 'buildings') await query('DELETE FROM pulse.buildings WHERE id=$1', [row.id]);
  return devices.length;
}

export function premisesRoutes(add) {
  for (const table of Object.keys(SELECT)) {
    const singular = SINGULAR[table];
    const base = `/applications/{application_id}/${table}`;
    add('GET', base, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.read);
      return { [table]: (await listRows(table, applicationId)).map(row => masked(MESSAGES[table](row), context.query)) };
    });
    add('GET', `${base}/{${singular}_id}`, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.read);
      return masked(MESSAGES[table](await getRow(table, applicationId, context.params[`${singular}_id`])), context.query);
    });
    add('POST', base, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.write);
      const message = context.body[singular] || {};
      const paths = FIELDS[table].filter(path => message[path] != null);
      check(paths.includes('name'), 'name is required');
      const values = await columns(table, applicationId, message, paths);
      const id = await newId(table, `${singular}_id`, applicationId, message.ids?.[`${singular}_id`], values.name);
      const row = await insert(table, { application_id: applicationId, [`${singular}_id`]: id, ...values });
      await audit(context, `create_${singular}`, singular, id, { name: row.name }, applicationId);
      return MESSAGES[table](await getRow(table, applicationId, id));
    });
    add('PUT', `${base}/{${singular}_id}`, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.write);
      const old = await getRow(table, applicationId, context.params[`${singular}_id`]);
      const paths = maskPaths(context.body, FIELDS[table]);
      const values = await columns(table, applicationId, context.body[singular] || {}, paths);
      await transaction(async () => {
        await update(table, old.id, values);
        // Devices follow an asset that moves.
        if (table === 'assets' && ('floor_id' in values || 'zone_id' in values)) {
          const zone = values.zone_id ? await one('SELECT * FROM pulse.zones WHERE id=$1', [values.zone_id]) : null;
          const floorId = zone?.floor_id ?? values.floor_id ?? null;
          const floor = floorId ? await one('SELECT building_id FROM pulse.floors WHERE id=$1', [floorId]) : null;
          await query('UPDATE pulse.end_devices SET zone_id=$2, floor_id=$3, building_id=$4, updated_at=now() WHERE asset_id=$1', [old.id, values.zone_id ?? null, floorId, floor?.building_id ?? null]);
        }
        if ('picture_id' in values && old.picture_id) await query('DELETE FROM pulse.pictures WHERE id=$1', [old.picture_id]);
      });
      await audit(context, `update_${singular}`, singular, old[`${singular}_id`], { paths }, applicationId);
      return MESSAGES[table](await getRow(table, applicationId, old[`${singular}_id`]));
    });
    add('DELETE', `${base}/{${singular}_id}`, async context => {
      const applicationId = context.params.application_id;
      await requireRights(context, applicationId, RIGHTS.write);
      const row = await getRow(table, applicationId, context.params[`${singular}_id`]);
      await transaction(async () => {
        await removeEntity(table, row);
        if (table !== 'buildings') await query(`DELETE FROM pulse.${table} WHERE id=$1`, [row.id]);
      });
      await audit(context, `delete_${singular}`, singular, row[`${singular}_id`], { name: row.name }, applicationId);
      return {};
    });
  }

  add('GET', '/applications/{application_id}/floors/{floor_id}/picture', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.read);
    const floor = await getRow('floors', applicationId, context.params.floor_id);
    const picture = floor.picture_id && (await one('SELECT data FROM pulse.pictures WHERE id=$1 AND deleted_at IS NULL', [floor.picture_id]));
    if (!picture) throw notFound('picture');
    return new Response(picture.data, { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'; sandbox" } });
  });

  // One row per premises entity, for spreadsheets.
  add('GET', '/applications/{application_id}/premises.csv', async context => {
    const applicationId = context.params.application_id;
    await requireRights(context, applicationId, RIGHTS.read);
    const application = await tts(context.session, 'GET', `/api/v3/applications/${encodeURIComponent(applicationId)}?field_mask=name`);
    const rows = [{ record_type: 'site', id: applicationId, name: application.name || applicationId }];
    const names = new Map();
    for (const table of Object.keys(SELECT)) {
      for (const row of await listRows(table, applicationId)) {
        names.set(row.id, row.name);
        rows.push({ record_type: SINGULAR[table], id: row[`${SINGULAR[table]}_id`], name: row.name, building: names.get(row.building_id) ?? '', floor: names.get(row.floor_id) ?? '', zone: names.get(row.zone_id) ?? '', floor_number: row.floor_number ?? '' });
      }
    }
    return csv(rows, `${applicationId}-premises.csv`, ['record_type', 'id', 'name', 'building', 'floor', 'zone', 'floor_number']);
  });
}

/** A number in a placement, or null. */
export const coordinate = (value, field) => number(value, field, { optional: true });
