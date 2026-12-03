import {randomInt,createHmac,timingSafeEqual} from 'node:crypto';
export function generateCode(){return String(randomInt(0,1000000)).padStart(6,'0');}
export function digestCode({id,userId,purpose,code,secret}){
 if(typeof secret!=='string'||Buffer.byteLength(secret)<32)throw Error('Verification unavailable');
 if(!/^\d{6}$/.test(code))throw Error('Invalid code');
 return createHmac('sha256',secret).update(JSON.stringify([id,userId,purpose,code])).digest('hex');
}
export function matchesCode(input,stored){
 if(typeof stored!=='string'||!/^[a-f0-9]{64}$/.test(stored))return false;
 try{return timingSafeEqual(Buffer.from(digestCode(input),'hex'),Buffer.from(stored,'hex'));}catch{return false;}
}
