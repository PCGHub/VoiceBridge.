import test from 'node:test';
import assert from 'node:assert/strict';
import {createIdentityService} from '../identity/accounts.mjs';
import {normalizePun} from '../identity/pun.mjs';
test('country aliases normalize to same internal identity',()=>{
 for(const n of ['8161622648','+2348161622648','+18161622648'])assert.equal(normalizePun(n,['234','1']),'8161622648');
 assert.equal(normalizePun('+9998161622648',['234','1']),null);
});
test('assignment survives repeated requests and collisions',async()=>{
 let stored,attempts=0;
 const svc=createIdentityService({url:'https://example.invalid',serviceKey:'test',fetcher:async(url,opts)=>{
 if(url.pathname==='/auth/v1/user')return Response.json({id:'test-user',email_confirmed_at:'confirmed'});
 if(opts.method==='POST'){if(++attempts===1)return new Response(null,{status:409});stored=JSON.parse(opts.body).pun;return new Response(null,{status:201});}
 return Response.json(stored?[{pun:stored}]:[]);
 }});
 const first=await svc.assign('token');
 assert.match(first.pun,/^[1-9][0-9]{9}$/);
 assert.deepEqual(await svc.assign('token'),first);
 assert.equal(attempts,2);
});
test('unverified account rejected',async()=>{
 const svc=createIdentityService({url:'https://example.invalid',serviceKey:'test',fetcher:async()=>Response.json({id:'test-user'})});
 await assert.rejects(svc.assign('token'),/Verified account required/);
});
