// Shared authorization boundary for future speech adapters.
// Call records must be fetched from trusted storage, never supplied by clients.
export function authorizeMultilingualSession(call,user,now=Date.now()){
 if(!user?.id||user.is_anonymous||!(user.email_confirmed_at||user.phone_confirmed_at))throw Error('Verified account required');
 if(!call||call.state!=='accepted'||call.mode!=='multilingual'||![call.caller_id,call.recipient_id].includes(user.id))throw Error('Multilingual access denied');
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(call.id))throw Error('Invalid call');
 return {room:'v3-'+call.id,member:user.id,expiresAt:now+60000};
}
// This does not mint provider credentials. Speech adapters must recheck
// call state at credential renewal and terminate processing on call end.
