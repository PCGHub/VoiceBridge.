export const terminalStates = Object.freeze(['declined','cancelled','missed','ended']);
export function transitionCall(call, actor, action, now = Date.now()) {
 if (!call || !actor || ![call.callerId,call.recipientId].includes(actor)) throw new Error('Forbidden');
 if (terminalStates.includes(call.state)) throw new Error('Call closed');
 const caller = actor === call.callerId;
 let state;
 if (call.state === 'ringing') {
   if (now >= call.expiresAt) state = 'missed';
   else if (action === 'accept' && !caller) state = 'accepted';
   else if (action === 'decline' && !caller) state = 'declined';
   else if (action === 'cancel' && caller) state = 'cancelled';
 } else if (call.state === 'accepted' && action === 'end') state = 'ended';
 if (!state) throw new Error('Invalid call transition');
 return {...call,state,updatedAt:now};
}
// Persist transitions atomically using a database transaction or compare-and-swap.
// This module does not create media rooms, send notifications or persist history.
