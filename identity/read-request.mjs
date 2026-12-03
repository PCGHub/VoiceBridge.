export async function readRequest(req,max=16384){
 let body=req.body;
 if(body===undefined){const chunks=[];let size=0;for await(const chunk of req){const b=Buffer.from(chunk);size+=b.length;if(size>max)throw Error('Request too large');chunks.push(b);}body=Buffer.concat(chunks).toString('utf8');}
 if(typeof body==='string'){if(Buffer.byteLength(body)>max)throw Error('Request too large');body=JSON.parse(body);}
 if(!body||typeof body!=='object'||Array.isArray(body)||Buffer.byteLength(JSON.stringify(body))>max)throw Error('Invalid request');
 return body;
}
