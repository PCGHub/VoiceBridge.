import {createIdentityService} from '../identity/accounts.mjs';
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 res.setHeader('Content-Type','application/json');
 const send=(code,data)=>{res.statusCode=code;res.end(JSON.stringify(data))};
 if(req.method!=='POST') return send(405,{error:'Use POST'});
 const token=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
 if(!token) return send(401,{error:'Sign in required'});
 try{
 const service=createIdentityService({url:process.env.SUPABASE_URL,serviceKey:process.env.SUPABASE_SERVICE_ROLE_KEY});
 return send(200,await service.assign(token));
 }catch(e){return send(/Unauthorized|Verified account/.test(e.message)?401:503,{error:'Identity unavailable or account not verified'});}
}
