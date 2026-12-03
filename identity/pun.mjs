import { randomInt } from 'node:crypto';

// Candidates must be reserved using a database UNIQUE constraint.
// Never expose a candidate as an assigned identity before reservation commits.
export function generatePunCandidate() {
  return String(randomInt(100000, 1000000)) + String(randomInt(0, 10000)).padStart(4, '0');
}

export function normalizePun(value, allowedCountryCodes = []) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const compact = value.trim().replace(/[ -]/g, '');
  if (/^[1-9][0-9]{9}$/.test(compact)) return compact;
  // Only interpret aliases in the dedicated PUN dialer, never in PSTN routing.
  if (!/^\+[0-9]+$/.test(compact)) return null;
  const prefix = compact.slice(1, -10);
  const number = compact.slice(-10);
  if (!/^[1-9][0-9]{0,2}$/.test(prefix) || !allowedCountryCodes.includes(prefix)) return null;
  return /^[1-9][0-9]{9}$/.test(number) ? number : null;
}
