import {readRequest} from '../identity/read-request.mjs';
import {normalizePun} from '../identity/pun.mjs';
import {transitionCall} from '../identity/direct-call-state.mjs';
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
 const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
 try{
 const base=process.env.SUPABASE_URL,key=process.env.SUPABASE_SERVICE_ROLE_KEY;
 const token=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
 if(!token)return send(401,{error:'Sign in required'});
 if(!base||!key)return send(503,{error:'Unavailable'});
 const userRes=await fetch(new URL('/auth/v1/user',base),{headers:{apikey:key,Authorization:'Bearer '+token}});
 if(!userRes.ok)return send(401,{error:'Unauthorized'});
 const user=await userRes.json();
 if(!user.id||user.is_anonymous||!(user.email_confirmed_at||user.phone_confirmed_at))return send(401,{error:'Verified account required'});
 const headers={apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'return=representation'};
 async function db(table,params={},method='GET',body){
 const url=new URL('/rest/v1/'+table,base);for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
 const r=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('Storage unavailable');return r.json();
 }
 const participant='(caller_id.eq.'+user.id+',recipient_id.eq.'+user.id+')';
 if(req.method==='GET'){
 await db('v3_calls',{or:participant,state:'eq.ringing',expires_at:'lte.'+new Date().toISOString()},'PATCH',{state:'missed',updated_at:new Date().toISOString()});
 return send(200,{calls:await db('v3_calls',{or:participant,order:'created_at.desc',limit:'50'})});
 }
 if(req.method!=='POST')return send(405,{error:'Use GET or POST'});
 let input;try{input=await readRequest(req);}catch{return send(400,{error:'Invalid request'});}
 if(!input||typeof input!=='object')return send(400,{error:'Invalid request'});
 if(input.action==='dial'){
 const mode=input.mode??'normal';
 if(!['normal','multilingual'].includes(mode))return send(400,{error:'Invalid call mode'});
 if(mode==='multilingual')return send(503,{error:'Direct translation is not enabled yet. Use the existing multilingual workspace.'});
 const pun=normalizePun(input.pun,['1','234','44','91','27','33','49','61','971','974']);
 if(!pun)return send(400,{error:'Invalid PUN'});
 const [own]=await db('v3_identities',{user_id:'eq.'+user.id,select:'user_id'});
 if(!own)return send(403,{error:'PUN required'});
 const [peer]=await db('v3_identities',{pun:'eq.'+pun,select:'user_id'});
 if(!peer||peer.user_id===user.id)return send(404,{error:'Recipient unavailable'});
 const [call]=await db('v3_calls',{},'POST',{caller_id:user.id,recipient_id:peer.user_id,mode});
 return send(201,{call});
 }
 if(!/^[0-9a-f-]{36}$/i.test(input.id||''))return send(400,{error:'Invalid call'});
 const [call]=await db('v3_calls',{id:'eq.'+input.id,or:participant});
 if(!call)return send(404,{error:'Call unavailable'});
 let next;try{next=transitionCall({callerId:call.caller_id,recipientId:call.recipient_id,state:call.state,expiresAt:Date.parse(call.expires_at)},user.id,input.action)}catch{return send(409,{error:'Invalid transition'})}
 const [updated]=await db('v3_calls',{id:'eq.'+call.id,state:'eq.'+call.state,or:participant},'PATCH',{state:next.state,updated_at:new Date(next.updatedAt).toISOString()});
 return updated?send(200,{call:updated}):send(409,{error:'Call changed'});
 }catch{return send(503,{error:'Call service unavailable'})}
}
