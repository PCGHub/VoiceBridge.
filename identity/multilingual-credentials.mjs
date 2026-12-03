import {authorizeMultilingualSession} from './multilingual-session.mjs';
// Provider adapter must independently enforce the same call lifecycle,
// including termination, before this path can be enabled.
export async function issueMultilingualCredentials({call,user,provider,now=Date.now()}){
 const scope=authorizeMultilingualSession(call,user,now);
 if(!provider || typeof provider.issue!=='function')throw Error('Translation provider unavailable');
 const credentials=await provider.issue(scope);
 if(!credentials || typeof credentials.token!=='string'||!credentials.token||!Number.isFinite(credentials.expiresAt)||credentials.expiresAt>scope.expiresAt||credentials.expiresAt<=now)throw Error('Invalid speech credentials');
 return credentials;
}
