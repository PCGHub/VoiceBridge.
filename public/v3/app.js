
const input=document.getElementById("pun"),status=document.getElementById("status");
document.querySelectorAll("[data-digit]").forEach(b=>b.addEventListener("click",()=>{if(input.value.length<25)input.value+=b.dataset.digit;input.focus()}));
document.getElementById("clear").addEventListener("click",()=>{input.value="";status.textContent="This preview cannot place calls.";status.classList.remove("error");input.focus()});
document.getElementById("backspace").addEventListener("click",()=>{input.value=input.value.slice(0,-1);input.focus()});
document.getElementById("check").addEventListener("click",()=>callAction({action:"dial",pun:input.value}));
const messages={Recents:"Call history will appear after authenticated calling is available.",Contacts:"Verified contacts will appear after registration and privacy controls are built.",Messages:"Private PCGH messages. External SMS is not supported.",Identity:"Permanent PUN assignment will require verified registration."};
document.querySelectorAll("[data-tab]").forEach(b=>b.addEventListener("click",()=>{document.querySelectorAll("[data-tab]").forEach(t=>t.setAttribute("aria-pressed",String(t===b)));document.getElementById("tabStatus").textContent=messages[b.dataset.tab];document.getElementById("messagePanel").hidden=b.dataset.tab!=="Messages";if(b.dataset.tab==="Messages")refreshMessages()}));

const account=document.getElementById('account'), accountStatus=document.getElementById('accountStatus');
let session=null;
async function auth(mode){
 if(!account.reportValidity())return;
 accountStatus.textContent='Please wait…';
 try{
 const c=await fetch('/api/identity-config',{cache:'no-store'});
 if(!c.ok)throw Error('Account service is not configured.');
 const {url,key}=await c.json();
 const r=await fetch(new URL(mode==='signup'?'/auth/v1/signup':'/auth/v1/token?grant_type=password',url),{method:'POST',headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,password:document.getElementById('password').value})});
 document.getElementById('password').value='';
 if(!r.ok)throw Error('Account request failed. Check credentials or try again later.');
 const data=await r.json();
 if(mode==='signup'){accountStatus.textContent='Check your email for confirmation, then sign in.';return;}
 if(!data.access_token)throw Error('Sign in failed.');
 session={token:data.access_token,url,key,userId:data.user?.id};
 const identity=await fetch('/api/identity',{method:'POST',headers:{Authorization:'Bearer '+session.token}});
 if(!identity.ok)throw Error('PUN assignment unavailable. Confirm your email and retry.');
 const {pun}=await identity.json();
 document.querySelector('.identity').textContent=pun;
 accountStatus.textContent='Signed in. Your permanent PUN is assigned.'; refreshCalls();refreshMessages();
 }catch(e){accountStatus.textContent=e.message;}
}
account.addEventListener('submit',e=>{e.preventDefault();auth('login')});
document.getElementById('register').addEventListener('click',()=>auth('signup'));
document.getElementById('logout').addEventListener('click',async()=>{
 const old=session;session=null;document.getElementById("messageList").replaceChildren();document.getElementById("messageBody").value="";document.getElementById("messageStatus").textContent="Signed out."; disconnectMedia(); document.getElementById("callList").replaceChildren();
 document.querySelector('.identity').textContent='Sign in to receive your PUN';
 accountStatus.textContent='Signed out locally.';
 if(old)try{const r=await fetch(new URL('/auth/v1/logout',old.url),{method:'POST',headers:{apikey:old.key,Authorization:'Bearer '+old.token}});if(!r.ok)throw Error();accountStatus.textContent='Signed out.';}catch{accountStatus.textContent='Signed out locally; server revocation not confirmed.';}
});

let room=null, mediaId=null, joining=false, polling=false, audioContext=null, lastRing=null;
let recoveryId=null, failures=0, retryAt=0;
const callStatus=document.getElementById('callStatus'), callList=document.getElementById('callList');
async function requestCall(path,body){
 if(!session)throw Error('Sign in first.');
 const r=await fetch(path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+session.token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
 const data=await r.json();if(!r.ok)throw Error(data.error||'Call unavailable');return data;
}
function disconnectMedia(){const old=room;room=null;mediaId=null;if(old)old.disconnect();document.getElementById('remoteAudio').replaceChildren();}
async function joinMedia(id){
 if(recoveryId!==id){recoveryId=id;failures=0;retryAt=0;}
 if(joining||mediaId===id||!navigator.onLine||failures>=5||Date.now()<retryAt)return;
 const owner=session;
 joining=true;
 try{
 disconnectMedia();
 const data=await requestCall('/api/direct-media',{id});
 if(!session||session!==owner) return;
 const lk=window.LivekitClient;if(!lk)throw Error('Audio SDK unavailable');
 const next=new lk.Room({adaptiveStream:true, audioCaptureDefaults:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1},publishDefaults:{audioPreset:{maxBitrate:16000},dtx:true,red:false}});room=next;
 next.on(lk.RoomEvent.TrackSubscribed,track=>{if(track.kind==='audio')document.getElementById('remoteAudio').append(track.attach());});
 next.on(lk.RoomEvent.TrackUnsubscribed,track=>track.detach().forEach(el=>el.remove()));
 next.on(lk.RoomEvent.Reconnecting,()=>{if(room===next)callStatus.textContent='Connection interrupted. Reconnecting…';});
 next.on(lk.RoomEvent.Reconnected,()=>{if(room===next)callStatus.textContent='Voice connection restored.';});
 next.on(lk.RoomEvent.Disconnected,()=>{if(room===next){room=null;mediaId=null;document.getElementById('remoteAudio').replaceChildren();callStatus.textContent='Voice disconnected. Checking call status…';}});
 await next.connect(data.url,data.token);
 if(session!==owner||room!==next){await next.disconnect();return;}
 await next.localParticipant.setMicrophoneEnabled(true);
 await next.startAudio().catch(()=>{});
 if(session!==owner||room!==next){await next.disconnect();return;}
 mediaId=id;failures=0;retryAt=0;callStatus.textContent='Voice connected. Enable audio if playback is blocked.';
 }catch(e){disconnectMedia();failures++;retryAt=Date.now()+Math.min(30000,2000*2**(failures-1));callStatus.textContent=failures>=5?'Automatic recovery paused. Enable call audio to retry.': 'Voice connection failed. Retrying with backoff.';}finally{joining=false;}
}
document.getElementById('enableAudio').addEventListener('click',async()=>{
 try{failures=0;retryAt=0;audioContext ||= new AudioContext();await audioContext.resume();if(room)await room.startAudio();callStatus.textContent='Audio enabled.';refreshCalls();}catch{callStatus.textContent='Audio permission unavailable.';}
});
function ring(id){if(lastRing===id||!audioContext||audioContext.state!=='running')return;lastRing=id;const o=audioContext.createOscillator(),g=audioContext.createGain();g.gain.value=.08;o.frequency.value=440;o.connect(g).connect(audioContext.destination);o.start();o.stop(audioContext.currentTime+.5);}
async function callAction(body){
 try{await requestCall('/api/direct-calls',body);if(body.action==='end')disconnectMedia();await refreshCalls();}catch(e){callStatus.textContent=e.message;}
}
async function refreshCalls(){
 if(!session||polling)return;polling=true;const current=session;
 try{
 const {calls}=await requestCall('/api/direct-calls');if(session!==current)return;
 callList.replaceChildren();
 for(const c of calls){
 const incoming=c.recipient_id===session.userId;
 const line=document.createElement('p');line.textContent=(incoming?'Incoming':'Outgoing')+' · '+c.state+' · '+new Date(c.created_at).toLocaleString();
 const add=(label,action)=>{const b=document.createElement('button');b.textContent=label;b.addEventListener('click',()=>callAction({id:c.id,action}));line.append(' ',b);};
 if(c.state==='ringing'){if(incoming){add('Accept','accept');add('Decline','decline');ring(c.id);}else add('Cancel','cancel');}
 if(c.state==='accepted')add('End','end');
 callList.append(line);
 }
 const active=calls.find(c=>c.state==='accepted');
 if(active){if(mediaId!==active.id&&!joining)await joinMedia(active.id);}else if(room&&!joining)disconnectMedia();
 }catch(e){callStatus.textContent=e.message;}finally{polling=false;}
}
let pollDelay=3000;
async function pollLoop(){
 try{if(navigator.onLine&&session)await refreshCalls();}finally{
 pollDelay=!navigator.onLine?15000:room?5000:document.hidden?10000:3000;
 setTimeout(pollLoop,pollDelay);
 }
}
window.addEventListener('online',()=>refreshCalls());
window.addEventListener('offline',()=>{callStatus.textContent='Network unavailable. Waiting for connection.';});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshCalls();});
setTimeout(pollLoop,3000);

let messageBusy=false;
async function refreshMessages(){
 if(!session||messageBusy||document.getElementById('messagePanel').hidden)return;
 const owner=session;messageBusy=true;
 try{
 const {messages}=await requestCall('/api/messages');if(owner!==session)return;
 const list=document.getElementById('messageList');list.replaceChildren();
 for(const m of messages){const item=document.createElement('article'),heading=document.createElement('strong'),body=document.createElement('p');heading.textContent=(m.direction==='incoming'?'From ':'To ')+(m.peerPun||'Unknown')+' · '+new Date(m.created_at).toLocaleString();body.textContent=m.body;item.append(heading,body);list.append(item);}
 document.getElementById('messageStatus').textContent=messages.length?'Latest messages':'No messages yet.';
 }catch(e){if(owner===session)document.getElementById('messageStatus').textContent=e.message;}finally{messageBusy=false;}
}
document.getElementById('messageForm').addEventListener('submit',async e=>{
 e.preventDefault();const owner=session,button=e.currentTarget.querySelector('button');button.disabled=true;
 try{await requestCall('/api/messages',{pun:document.getElementById('messagePun').value,body:document.getElementById('messageBody').value});if(owner!==session)return;document.getElementById('messageBody').value='';await refreshMessages();}catch(e){if(owner===session)document.getElementById('messageStatus').textContent=e.message;}finally{button.disabled=false;}
});
setInterval(()=>{if(navigator.onLine&&!document.hidden)refreshMessages();},5000);
