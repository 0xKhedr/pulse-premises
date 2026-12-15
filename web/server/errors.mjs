// Errors in the shape The Things Stack's API returns them (gRPC status code,
// "error:<namespace>:<name> (<message>)" and an ErrorDetails entry), so the
// frontend handles Pulse and TTS errors the same way.

const HTTP_STATUS = { 3: 400, 5: 404, 6: 409, 7: 403, 8: 429, 9: 400, 10: 409, 12: 501, 13: 500, 14: 503, 16: 401 };
export const CODES = { invalid_argument: 3, not_found: 5, already_exists: 6, permission_denied: 7, resource_exhausted: 8, failed_precondition: 9, aborted: 10, unimplemented: 12, internal: 13, unavailable: 14, unauthenticated: 16 };

export class ApiError extends Error {
  /** @param {keyof CODES} kind @param {string} name short snake_case error name @param {string} message */
  constructor(kind, name, message, attributes = {}) {
    super(message);
    this.code = CODES[kind];
    this.errorName = name;
    this.attributes = attributes;
  }
  get status() { return HTTP_STATUS[this.code] ?? 500; }
  toJSON() {
    return {
      code: this.code,
      message: `error:pulse:${this.errorName} (${this.message})`,
      details: [{ '@type': 'type.googleapis.com/ttn.lorawan.v3.ErrorDetails', namespace: 'pulse', name: this.errorName, message_format: this.message, attributes: this.attributes }],
    };
  }
}

/** Throws an invalid_argument (or other) error unless the condition holds. */
export function check(condition, message, kind = 'invalid_argument', name = 'validation') {
  if (!condition) throw new ApiError(kind, name, message);
}
export const notFound = (entity) => new ApiError('not_found', `${entity.replaceAll(' ', '_')}_not_found`, `${entity[0].toUpperCase()}${entity.slice(1)} not found`);

export function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });
}
export function errorResponse(error) {
  return json(error.toJSON(), error.status);
}

/** A finite number, or null when optional and empty. */
export function number(value, field, { min = -Number.MAX_VALUE, max = Number.MAX_VALUE, optional = false } = {}) {
  if (optional && (value == null || value === '')) return null;
  const parsed = Number(value);
  check(value !== null && value !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max, `${field} must be a number between ${min} and ${max}`);
  return parsed;
}
