import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

function encryptionKey(secret) {
  return hkdfSync('sha256', secret, 'pcgh-voicebridge', 'v3 verification inbox encryption', 32);
}

function associatedData({ id, userId, purpose }) {
  return Buffer.from(JSON.stringify([id, userId, purpose]));
}

export function sealVerificationCode(context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(context.secret), iv);
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(context.code, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function openVerificationCode(context, sealed) {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length !== 34) throw new Error('Invalid sealed verification code');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(context.secret), bytes.subarray(0, 12));
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const code = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  if (!/^\d{6}$/.test(code)) throw new Error('Invalid sealed verification code');
  return code;
}
