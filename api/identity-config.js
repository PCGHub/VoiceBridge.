export default function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 res.setHeader('Content-Type','application/json');
 if(req.method!=='GET'){res.statusCode=405;return res.end('{}')}
 const url=process.env.SUPABASE_URL;
 const key=process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY;
 if(!url||!key||key===process.env.SUPABASE_SERVICE_ROLE_KEY){res.statusCode=503;return res.end('{}')}
 if(!key.startsWith('sb_publishable_')){
 try{if(JSON.parse(Buffer.from(key.split('.')[1],'base64url')).role!=='anon')throw Error()}catch{res.statusCode=503;return res.end('{}')}
 }
 res.end(JSON.stringify({url,key}));
}
