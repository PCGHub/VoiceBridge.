import test from 'node:test';
import assert from 'node:assert/strict';
import {createMessagesHandler} from '../identity/http/messages.js';
import directMedia from '../identity/http/direct-media.js';
import {verifiedUser,AuthError} from '../identity/auth.mjs';
function response(){
  return {statusCode:0,headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v;},end(body){this.body=JSON.parse(body);}};
}
test('anonymous message requests never reach private RPC',async()=>{
  const handler=createMessagesHandler({authenticate:async()=>assert.fail('authentication should not run'),rpc:async()=>assert.fail('private RPC should not run')});
  for(const method of ['GET','POST']){
    const res=response();await handler({method,headers:{},url:'/api/messages'},res);assert.equal(res.statusCode,401);
  }
});
test('unsupported messaging method is rejected',async()=>{
  const handler=createMessagesHandler({rpc:async()=>assert.fail('RPC should not run')});
  const res=response();await handler({method:'DELETE',headers:{}},res);assert.equal(res.statusCode,405);
});
test('anonymous direct media cannot obtain room credentials',async()=>{
  const res=response();await directMedia({method:'POST',headers:{}},res);assert.equal(res.statusCode,401);assert.equal(res.body.token,undefined);
});
test('OAuth client claims are rejected before private authentication',async()=>{
  const url='https://example.supabase.co';
  const claims={iss:url+'/auth/v1',aud:'authenticated',role:'authenticated',sub:'00000000-0000-4000-8000-000000000001',session_id:'00000000-0000-4000-8000-000000000002',is_anonymous:false,client_id:'external-client',exp:Math.floor(Date.now()/1000)+600};
  const token='e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.signature';
  await assert.rejects(()=>verifiedUser(token,{url,apiKey:'test',fetcher:async()=>assert.fail('OAuth token must be rejected before upstream access')}),AuthError);
});
