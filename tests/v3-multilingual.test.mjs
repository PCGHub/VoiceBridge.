import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeMultilingualSession} from '../identity/multilingual-session.mjs';
import {issueMultilingualCredentials} from '../identity/multilingual-credentials.mjs';
const user={id:'a',email_confirmed_at:'2026-12-03'};
const call={id:'12345678-1234-1234-1234-123456789abc',caller_id:'a',recipient_id:'b',mode:'multilingual',state:'accepted'};
test('accepted multilingual participant receives scoped authorization',()=>assert.equal(authorizeMultilingualSession(call,user,0).expiresAt,60000));
test('rejects outsiders, anonymous accounts, normal and closed calls',()=>{
 for(const [c,u] of [[call,{...user,id:'c'}],[call,{...user,is_anonymous:true}],[{...call,mode:'normal'},user],[{...call,state:'ended'},user]])assert.throws(()=>authorizeMultilingualSession(c,u));
});
test('rejects excessive credential lifetime',async()=>assert.rejects(issueMultilingualCredentials({call,user,now:0,provider:{issue:async()=>({token:'test',expiresAt:60001})}})));
test('accepts bounded credential lifetime',async()=>assert.equal((await issueMultilingualCredentials({call,user,now:0,provider:{issue:async()=>({token:'test',expiresAt:30000})}})).token,'test'));
