import { one } from './db.mjs';
import { check } from './errors.mjs';

// Identifiers follow TTS: 3-36 lowercase letters and digits, single hyphens inside.
export const ID_PATTERN = /^[a-z0-9](?:-?[a-z0-9]){2,35}$/;

export function validId(value, field) {
  check(typeof value === 'string' && ID_PATTERN.test(value), `${field} must be 3-36 lowercase letters, digits and single hyphens`);
  return value;
}

/** A TTS-style identifier made from free text ("Main Hall" -> "main-hall"). */
export function slug(text) {
  const base = String(text ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
  return base.length >= 3 ? base : `${base || 'item'}-${Math.random().toString(36).slice(2, 6)}`;
}

/** The given identifier, or an unused one derived from the name, within an application. */
export async function newId(table, column, applicationId, given, name) {
  if (given) return validId(given, column);
  const base = slug(name);
  for (let index = 1; ; index++) {
    const candidate = index === 1 ? base : `${base}-${index}`;
    if (!(await one(`SELECT 1 FROM pulse.${table} WHERE application_id=$1 AND ${column}=$2`, [applicationId, candidate]))) return candidate;
  }
}
