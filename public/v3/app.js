
const input=document.getElementById("pun"),status=document.getElementById("status");
document.querySelectorAll("[data-digit]").forEach(b=>b.addEventListener("click",()=>{if(input.value.length<25)input.value+=b.dataset.digit;input.focus()}));
document.getElementById("clear").addEventListener("click",()=>{input.value="";status.textContent="This preview cannot place calls.";status.classList.remove("error");input.focus()});
document.getElementById("backspace").addEventListener("click",()=>{input.value=input.value.slice(0,-1);input.focus()});
document.getElementById("check").addEventListener("click",()=>{
const n=input.value.replace(/[\s-]/g,"");
if(!/^\d{10}$/.test(n)){status.textContent="Enter exactly 10 digits; country codes and dialing symbols are not yet supported. No call placed.";status.classList.add("error");return}
status.classList.remove("error");status.textContent="Valid 10-digit PUN format. Recipient lookup and live calling are not yet connected.";
});
const messages={Recents:"Call history will appear after authenticated calling is available.",Contacts:"Verified contacts will appear after registration and privacy controls are built.",Messages:"In-app messages and verification codes are planned; external SMS is not supported.",Identity:"Permanent PUN assignment will require verified registration."};
document.querySelectorAll("[data-tab]").forEach(b=>b.addEventListener("click",()=>{document.querySelectorAll("[data-tab]").forEach(t=>t.setAttribute("aria-pressed",String(t===b)));document.getElementById("tabStatus").textContent=messages[b.dataset.tab]}));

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
 session={token:data.access_token,url,key};
 const identity=await fetch('/api/identity',{method:'POST',headers:{Authorization:'Bearer '+session.token}});
 if(!identity.ok)throw Error('PUN assignment unavailable. Confirm your email and retry.');
 const {pun}=await identity.json();
 document.querySelector('.identity').textContent=pun;
 accountStatus.textContent='Signed in. Your permanent PUN is assigned.';
 }catch(e){accountStatus.textContent=e.message;}
}
account.addEventListener('submit',e=>{e.preventDefault();auth('login')});
document.getElementById('register').addEventListener('click',()=>auth('signup'));
document.getElementById('logout').addEventListener('click',async()=>{
 const old=session;session=null;
 document.querySelector('.identity').textContent='Sign in to receive your PUN';
 accountStatus.textContent='Signed out locally.';
 if(old)try{const r=await fetch(new URL('/auth/v1/logout',old.url),{method:'POST',headers:{apikey:old.key,Authorization:'Bearer '+old.token}});if(!r.ok)throw Error();accountStatus.textContent='Signed out.';}catch{accountStatus.textContent='Signed out locally; server revocation not confirmed.';}
});
