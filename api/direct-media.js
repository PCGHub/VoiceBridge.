import {readRequest} from '../identity/read-request.mjs';
import {AccessToken,TrackSource} from 'livekit-server-sdk';
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
 const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
 if(req.method!=='POST')return send(405,{error:'Use POST'});
 try{
 const {SUPABASE_URL:base,SUPABASE_SERVICE_ROLE_KEY:key,LIVEKIT_URL:url,LIVEKIT_API_KEY:apiKey,LIVEKIT_API_SECRET:secret}=process.env;
 if(!base||!key||!url||!apiKey||!secret)return send(503,{error:'Media unavailable'});
 const token=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
 if(!token)return send(401,{error:'Sign in required'});
 const u=await fetch(new URL('/auth/v1/user',base),{headers:{apikey:key,Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)});
 if(!u.ok)return send(401,{error:'Unauthorized'});
 const user=await u.json();
 if(!user.id||user.is_anonymous||!(user.email_confirmed_at||user.phone_confirmed_at))return send(401,{error:'Verified account required'});
 let input;try{input=await readRequest(req);}catch{return send(400,{error:'Invalid request'});}
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input?.id||''))return send(400,{error:'Invalid call'});
 const endpoint=new URL('/rest/v1/v3_calls',base);
 endpoint.searchParams.set('id','eq.'+input.id);endpoint.searchParams.set('state','eq.accepted');
 endpoint.searchParams.set('or','(caller_id.eq.'+user.id+',recipient_id.eq.'+user.id+')');
 const r=await fetch(endpoint,{headers:{apikey:key,Authorization:'Bearer '+key},signal:AbortSignal.timeout(5000)});
 if(!r.ok)return send(503,{error:'Media unavailable'});
 const [call]=await r.json();if(!call)return send(403,{error:'Call not accepted'});
 const access=new AccessToken(apiKey,secret,{identity:user.id,ttl:'60s'});
 access.addGrant({roomJoin:true,room:'v3-'+call.id,canPublish:true,canSubscribe:true,canPublishData:false,canPublishSources:[TrackSource.MICROPHONE]});
 return send(200,{url,token:await access.toJwt()});
 }catch{return send(503,{error:'Media unavailable'})}
}
