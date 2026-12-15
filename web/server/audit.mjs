import { insert } from './db.mjs';
import { redact } from './exports.mjs';

/** Records who changed what. actor is a TTS user ID, or 'system'/'ttn_webhook'. */
export function audit(context, action, targetType, targetId, details = {}, applicationId = null) {
  return insert('audit_events', {
    actor: typeof context === 'string' ? context : context?.session?.user_id || 'system',
    action,
    target_type: targetType,
    target_id: targetId == null ? null : String(targetId),
    application_id: applicationId,
    message: action.replaceAll('_', ' '),
    details: JSON.stringify(redact(details)),
  });
}
