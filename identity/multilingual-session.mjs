import { callIdPattern, directRoomName } from './direct-call-service.mjs';

export class MultilingualAccessError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Call records come from trusted storage. Only the active pair can process speech.
export function authorizeMultilingualSession(call, user, now = Date.now()) {
  if (!user?.id || user.is_anonymous || !(user.email_confirmed_at || user.phone_confirmed_at)) {
    throw new MultilingualAccessError(403, 'Verified account required.');
  }
  if (call?.state !== 'accepted' || call.mode !== 'multilingual'
    || ![call.caller_id, call.recipient_id].includes(user.id)
    || typeof call.id !== 'string' || !callIdPattern.test(call.id)) {
    throw new MultilingualAccessError(403, 'Direct multilingual call authorization required.');
  }
  return { room: directRoomName(call.id), member: user.id, expiresAt: now + 60_000 };
}

export function createMultilingualCallCheck({ callId, user, loadCall }) {
  if (typeof callId !== 'string' || !callIdPattern.test(callId)) {
    throw new MultilingualAccessError(400, 'Invalid direct call.');
  }
  return async (signal) => {
    let result;
    try {
      result = await loadCall(user.id, callId, signal);
    } catch {
      throw new MultilingualAccessError(503, 'Direct call authorization unavailable.');
    }
    if (result?.code !== 'ok' || result.call?.id !== callId.toLowerCase()) {
      throw new MultilingualAccessError(403, 'Direct multilingual call authorization required.');
    }
    return authorizeMultilingualSession(result.call, user);
  };
}
