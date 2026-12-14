// Emit bounded operational events. Never serialize requests, account IDs,
// session tokens, phone numbers, room names or provider error objects.
const severity = new Map([
  ['call.ended', 'info'],
  ['call.rate_limited', 'info'],
  ['call.storage_unavailable', 'error'],
  ['media.access_denied', 'info'],
  ['media.unavailable', 'error'],
  ['media.cleanup_pending', 'error'],
  ['maintenance.completed', 'info'],
  ['maintenance.failed', 'error'],
])

export function recordSecurityEvent(event) {
  const level = severity.get(event)
  if (!level) return
  const line = JSON.stringify({ component: 'voicebridge', event, severity: level })
  if (level === 'error') console.error(line)
  else console.info(line)
}
