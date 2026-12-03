import { createHmac } from 'node:crypto';

export function localToken(claims, secret = process.env.V3_TEST_JWT_SECRET) {
  if (!secret) throw new Error('The disposable V3 test JWT secret is required.');
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iat: now, exp: now + 3600, ...claims })}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

if (['anon', 'service_role'].includes(process.argv[2])) {
  console.log(localToken({ role: process.argv[2], iss: 'supabase' }));
}
