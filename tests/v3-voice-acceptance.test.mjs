import test from 'node:test'
import assert from 'node:assert/strict'
import { isVoiceAcceptance,voiceAcceptanceWindow,voiceAcceptanceActor,voiceAcceptanceCall } from '../identity/voice-acceptance.mjs'
const a='b5640110-075c-48f4-a0e4-ec2943fd9fe6',b='5b9a5be2-8090-42c6-bf13-11ff60cf5c37'
const now=Date.parse('2026-12-28T18:00:00Z')
const env={LIVEKIT_URL:'wss://voicebridge-isolated-voice-acce-ylbna5hv.livekit.cloud',SUPABASE_URL:'https://mlzptpxjgulsewqnozkv.supabase.co',VERCEL_ENV:'preview',VOICE_ACCEPTANCE_ONLY:'1',VOICE_ACCEPTANCE_USERS:a+','+b,VOICE_ACCEPTANCE_START:new Date(now-1000).toISOString(),VOICE_ACCEPTANCE_END:new Date(now+599000).toISOString()}
const call={caller_id:a,recipient_id:b,mode:'normal'}
test('only the isolated preview, two approved accounts, ordinary voice and a short active window are allowed',()=>{
  assert.equal(voiceAcceptanceWindow(env,now).active,true)
  assert.equal(voiceAcceptanceActor(a,env,now),true)
  assert.equal(voiceAcceptanceActor('other',env,now),false)
  assert.equal(voiceAcceptanceCall(call,env,now),true)
  assert.equal(voiceAcceptanceCall({...call,mode:'multilingual'},env,now),false)
  assert.equal(voiceAcceptanceCall({...call,recipient_id:'other'},env,now),false)
  for(const changes of [{VERCEL_ENV:'production'},{SUPABASE_URL:'https://customer.supabase.co'},{VOICE_ACCEPTANCE_ONLY:'0'},{VOICE_ACCEPTANCE_USERS:a+','+a},{VOICE_ACCEPTANCE_END:new Date(now+2_000_000).toISOString()},{ENABLE_V3_MULTILINGUAL:'1'},{ENABLE_NETBRIDGE_CALL_SIMULATION:'1'}]){
    assert.equal(voiceAcceptanceWindow({...env,...changes},now).active,false)
  }
  assert.equal(voiceAcceptanceWindow(env,now+600000).active,false)
  assert.equal(voiceAcceptanceWindow(env,now-600000).active,false)
  assert.equal(isVoiceAcceptance({LIVEKIT_URL:env.LIVEKIT_URL}),true)
  assert.equal(voiceAcceptanceWindow({LIVEKIT_URL:env.LIVEKIT_URL},now).active,false)
  assert.equal(voiceAcceptanceWindow({LIVEKIT_URL:'wss://customer.livekit.cloud'},now),null)
})
