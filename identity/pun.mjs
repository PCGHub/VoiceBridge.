import { randomInt } from 'node:crypto';
import { getCountries, getCountryCallingCode } from 'libphonenumber-js/min';

const punPattern = /^[1-9][0-9]{9}$/;
const callingCodes = new Set(getCountries().map(country => getCountryCallingCode(country)));

// A candidate becomes an assigned identity only when its reservation commits.
export function generatePunCandidate() {
  return String(randomInt(1_000_000_000, 10_000_000_000));
}

// A PUN alias is a valid geographic calling code followed by exactly ten PUN digits.
// This is an in-app identifier rule and does not validate or route a telephone number.
export function normalizePun(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^[+0-9 -]+$/.test(value)) return null;
  const compact = value.replace(/[ -]/g, '');
  if (punPattern.test(compact)) return compact;
  if (!/^\+[1-9][0-9]{10,12}$/.test(compact)) return null;
  const prefix = compact.slice(1, -10);
  const number = compact.slice(-10);
  return callingCodes.has(prefix) && punPattern.test(number) ? number : null;
}
