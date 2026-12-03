import {normalizePun} from '../identity/pun.mjs';
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
 const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))};
 try{
 if(!['GET','POST'].includes(req.method))return send(405,{error:'Use GET or POST'});
 const base=process.env.SUPABASE_URL,key=process.env.SUPABASE_SERVICE_ROLE_KEY;
 const token=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
 if(!token)return send(401,{error:'Sign in required'});
 if(!base||!key)return send(503,{error:'Unavailable'});
 const auth=await fetch(new URL('/auth/v1/user',base),{headers:{apikey:key,Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)});
 if(!auth.ok)return send(401,{error:'Unauthorized'});
 const user=await auth.json();
 if(!user.id||user.is_anonymous||!(user.email_confirmed_at||user.phone_confirmed_at))return send(401,{error:'Verified account required'});
 async function db(table,params={},method='GET',body){
 const url=new URL('/rest/v1/'+table,base);
 for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
 const r=await fetch(url,{method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'return=representation'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('Storage unavailable');return r.json();
 }
 const [own]=await db('v3_identities',{user_id:'eq.'+user.id,select:'user_id,pun'});
 if(!own)return send(403,{error:'PUN required'});
 if(req.method==='GET'){
 const messages=await db('v3_messages',{or:'(sender_id.eq.'+user.id+',recipient_id.eq.'+user.id+')',order:'created_at.desc,id.desc',limit:'100'});
 const ids=[...new Set(messages.map(m=>m.sender_id===user.id?m.recipient_id:m.sender_id))];
 const peers=ids.length?await db('v3_identities',{user_id:'in.('+ids.join(',')+')',select:'user_id,pun'}):[];
 const map=new Map(peers.map(p=>[p.user_id,p.pun]));
 return send(200,{messages:messages.map(m=>({id:m.id,body:m.body,created_at:m.created_at,direction:m.sender_id===user.id?'outgoing':'incoming',peerPun:map.get(m.sender_id===user.id?m.recipient_id:m.sender_id)||null}))});
 }
 let input;
 try{
 if(req.body!==undefined)input=typeof req.body==='string'?JSON.parse(req.body):req.body;
 else {let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>16000)return send(413,{error:'Request too large'});}input=JSON.parse(raw);}
 }catch{return send(400,{error:'Invalid request'});}
 const pun=normalizePun(input?.pun,['1','234','44','91','27','33','49','61','971','974']);
 const body=typeof input?.body==='string'?input.body.trim():'';
 if(!pun||!body||[...body].length>2000)return send(400,{error:'Invalid recipient or message'});
 const recent=await db('v3_messages',{sender_id:'eq.'+user.id,created_at:'gte.'+new Date(Date.now()-60000).toISOString(),select:'id',limit:'20'});
 if(recent.length>=20)return send(429,{error:'Please wait before sending more messages'});
 const [peer]=await db('v3_identities',{pun:'eq.'+pun,select:'user_id'});
 if(!peer||peer.user_id===user.id)return send(404,{error:'Recipient unavailable'});
 const [message]=await db('v3_messages',{},'POST',{sender_id:user.id,recipient_id:peer.user_id,body});
 return send(201,{message:{id:message.id,body:message.body,created_at:message.created_at,direction:'outgoing',peerPun:pun}});
 }catch{return send(503,{error:'Messaging service unavailable'});}
}
