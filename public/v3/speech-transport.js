export function createDirectSpeechTransport({callId,getToken,isActive}){
 return async (_path,options)=>{
  const token=getToken();
  if(!token||!isActive())throw Error('Call unavailable');
  const {from,to,voice,audio,encoding}=JSON.parse(options.body);
  return fetch('/api/direct-azure',{...options,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({id:callId,from,to,voice,audio,encoding})});
 };
}
