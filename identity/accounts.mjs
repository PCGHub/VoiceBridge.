import { generatePunCandidate } from './pun.mjs';

export function createIdentityService({url, serviceKey, fetcher = fetch}) {
  if (!url || !serviceKey) throw new Error('Identity service not configured');
  const base = new URL(url);
  if (base.protocol !== 'https:') throw new Error('HTTPS required');
  const headers = {apikey: serviceKey, Authorization: 'Bearer '+serviceKey, 'Content-Type':'application/json'};
  async function verifiedUser(token) {
    if (typeof token !== 'string' || !token || token.length > 8192) throw new Error('Unauthorized');
    const res = await fetcher(new URL('/auth/v1/user',base), {headers:{apikey:serviceKey,Authorization:'Bearer '+token}});
    if (!res.ok) throw new Error('Unauthorized');
    const user = await res.json();
    if (!user.id || user.is_anonymous || !(user.email_confirmed_at || user.phone_confirmed_at)) throw new Error('Verified account required');
    return user.id;
  }
  async function read(id) {
    const endpoint = new URL('/rest/v1/v3_identities',base);
    endpoint.searchParams.set('user_id','eq.'+id);
    endpoint.searchParams.set('select','pun');
    const res = await fetcher(endpoint,{headers});
    if (!res.ok) throw new Error('Identity storage unavailable');
    return (await res.json())[0]?.pun;
  }
  return {async assign(token) {
    const id = await verifiedUser(token);
    for (let i=0;i<12;i++) {
      const existing = await read(id);
      if (existing) return {pun:existing};
      const pun = generatePunCandidate();
      const res = await fetcher(new URL('/rest/v1/v3_identities',base),{method:'POST',headers:{...headers,Prefer:'return=minimal'},body:JSON.stringify({user_id:id,pun})});
      if (res.ok) return {pun};
      if (res.status !== 409) throw new Error('Identity storage unavailable');
    }
    const existing = await read(id);
    if (existing) return {pun:existing};
    throw new Error('Identity allocation temporarily unavailable');
  }};
}
