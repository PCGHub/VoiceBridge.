import {loadAuth} from "/v3/auth.js";
const el=id=>document.getElementById(id);
const status=message=>{el("status").textContent=message;};
const id=new URL(location.href).searchParams.get("authorization_id");
let auth,details;
function redirect(value){
  const url=new URL(value);
  if(url.protocol!=="https:" && !(url.protocol==="http:" && ["localhost","127.0.0.1"].includes(url.hostname)))throw new Error("Unsafe redirect");
  if(url.username||url.password)throw new Error("Unsafe redirect");
  location.assign(url.href);
}
async function review(){
  const {data,error}=await auth.getUser();
  if(error||!data.user){el("login").hidden=false;status("Sign in to review this request.");return;}
  el("login").hidden=true;
  const result=await auth.oauth.getAuthorizationDetails(id);
  if(result.error)throw result.error;
  details=result.data;
  if(!details||!("authorization_id" in details)){status("This request cannot be reviewed here. Restart authorization from the requesting app.");return;}
  const scopes=Array.isArray(details.scope)?details.scope.join(" "):details.scope;
  if(typeof scopes!=="string"||!scopes.trim()||scopes.split(/\s+/).some(s=>!["openid","email","profile"].includes(s)))throw new Error("Unsupported scope");
  if(!details.client?.name||!details.redirect_uri)throw new Error("Missing client details");
  el("client").textContent=details.client.name;
  el("destination").textContent="Return address: "+details.redirect_uri;
  el("scopes").textContent="Requested access: "+scopes;
  el("consent").hidden=false;status("Review the application and requested access.");
}
async function decide(allow){
  el("approve").disabled=el("deny").disabled=true;
  try{
    const result=await (allow?auth.oauth.approveAuthorization(id,{skipBrowserRedirect:true}):auth.oauth.denyAuthorization(id,{skipBrowserRedirect:true}));
    if(result.error)throw result.error;
    redirect(result.data.redirect_url);
  }catch{status("Authorization could not be completed. Restart from the requesting application.");}
}
el("approve").onclick=()=>void decide(true);
el("deny").onclick=()=>void decide(false);
el("login").onsubmit=async event=>{
  event.preventDefault();
  try{
    const result=await auth.signInWithPassword({email:el("email").value,password:el("password").value});
    el("password").value="";
    if(result.error)throw result.error;
    await review();
  }catch{status("Sign-in or authorization failed. Try again.");}
};
try{
  if(!id||!/^[a-zA-Z0-9_-]{1,128}$/.test(id))throw new Error("Missing authorization request");
  ({auth}=await loadAuth());
  await review();
}catch{status("No valid authorization request, or PCGH Identity is not enabled yet.");}
