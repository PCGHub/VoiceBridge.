import { inboundPacketDelta, mediaAdvice, mediaBitrate, summarizeProbes } from "./netbridge-connectivity.js";
import { accountCallback, accountRedirect, clearAccountCallback, loadAuth } from "./auth.js";
import { closeStaleCalls, deviceOwner, pushDefaults, pushSupported, removeDevice, saveDevice } from "./push.js";
import { createMediaWarmup } from "./media-warmup.js";
import { applyContactSave, contactNameParts, contactDisplayName } from "./contact-editor.js";

const ui = Object.fromEntries(
  [...document.querySelectorAll("[id]")].map((element) => [element.id, element]),
);
const liveKit = window.LivekitClient;
liveKit?.setLogLevel("warn");
const activeStates = new Set(["ringing", "accepted"]);
const tabPanels = {
  Recents: ui["recent-panel"],
  Contacts: ui["contacts-panel"],
  Messages: ui.messagePanel,
  Identity: ui["identity-panel"],
};

let auth, client;
let cloudReady = false, cloudQueue = Promise.resolve(), cloudContacts = new Map(), cloudPhoto = '';
let config;
let session;
let profile;
let recoveryMode = false;
let possibleRecovery = accountCallback().recovery;
let authBusy = false;
let calls = [];
let contactList = [];
let selectedTab = "Recents";
let showAllRecent = false;
let recentFilter = "all";
let dialPadOpen = false;
let recentDetailPun = null;
let contactEditorMode = "create";
let contactEditorRevision = 0;
let contactMessageBusy = false;
const stateLabel = {
  ended: "Ended", declined: "Declined", missed: "Missed", cancelled: "Cancelled", canceled: "Cancelled",
};
let callingReady = false;
let callPoll;
let callPollOwner;
let callSignalingAvailable = false;
let callActionBusy = false;
let pendingTranslatedCall;
let activeMedia = null;
let audioContext;
let ringSeen = new Set();
let callListSignature;
let callRetries;
let currentlyConsented = new Set();
let messageState = createMessageState();
let verificationPoll;
const mediaWarmup = createMediaWarmup();
function warmVoiceConnection() {
  if (profile && callingReady && navigator.onLine && !document.hidden && !activeMedia && config?.directVoice === true) {
    mediaWarmup.start(config.mediaWarmupUrl);
  }
}

function textStatus(element, message, error = false) {
  element.textContent = message;
  element.toggleAttribute("data-error", error);
  if (element === ui.status || element === ui["identity-status"] || element === ui["push-open-status"]) {
    element.hidden = !message;
  }
}

function button(label, action, className) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  if (className) element.className = className;
  element.addEventListener("click", action);
  return element;
}

function div(className) {
  const element = document.createElement("div");
  if (className) element.className = className;
  return element;
}

function listItem(title, detail, actions = []) {
  const element = document.createElement("article");
  element.className = "list-item";
  const words = div();
  const heading = document.createElement("h3");
  heading.textContent = title;
  words.append(heading);
  if (detail) {
    const paragraph = document.createElement("p");
    paragraph.textContent = detail;
    words.append(paragraph);
  }
  element.append(words);
  if (actions.length) {
    const actionList = div("actions");
    actionList.append(...actions);
    element.append(actionList);
  }
  return element;
}

function timeDisplay(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.valueOf())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

function updateNetwork() {
  ui["network-status"].textContent = navigator.onLine ? "Online" : "Offline";
  ui["network-status"].dataset.online = String(navigator.onLine);
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, body, { retry = true } = {}) {
  const owner = session?.user?.id;
  if (!owner) throw new ApiError("Sign in to continue.", 401);
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
  });
  if (response.status === 401 && retry && owner === session?.user?.id) {
    const { data } = await auth.refreshSession();
    if (data.session?.user?.id === owner && session?.user?.id === owner) {
      session = data.session;
      return request(path, body, { retry: false });
    }
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(typeof result.error === "string" ? result.error : "Service temporarily unavailable.", response.status);
  }
  return result;
}

function setAuthControls() {
  for (const key of ["sign-in", "register", "forgot-password", "logout", "cancel-recovery", "email", "password",
    "reset-password-new", "reset-password-confirm"]) {
    ui[key].disabled = !auth || authBusy;
  }
  ui["reset-password-form"].querySelector("[type=submit]").disabled = !auth || authBusy;
}

function showRecovery() {
  recoveryMode = true;
  possibleRecovery = false;
  ui["sign-in-panel"].hidden = false;
  ui.account.hidden = true;
  ui["reset-password-form"].hidden = false;
  ui["account-heading"].textContent = "Set a new password";
  ui["reset-password-new"].focus();
  textStatus(ui.accountStatus, "Use at least 12 characters.");
}

function hideRecovery() {
  recoveryMode = false;
  possibleRecovery = false;
  ui.account.hidden = false;
  ui["reset-password-form"].hidden = true;
  ui["account-heading"].textContent = "Sign in";
  ui["reset-password-form"].reset();
}

function contactStorageKey(userId = profile?.userId) {
  return `pcgh-voicebridge-v3-contacts:${userId ?? ""}`;
}

function checked(result) { if(result.error) throw result.error; return result.data; }
function enqueueCloud(owner, task, status) {
  cloudQueue=cloudQueue.catch(()=>{}).then(async()=>{
    if(profile!==owner || !cloudReady) return;
    try { await task(); if(profile===owner) textStatus(ui[status],"Synced to cloud."); }
    catch { if(profile===owner) textStatus(ui[status],"Saved locally; cloud sync failed. Reconnect and retry.",true); }
  });
}
function queueCloudContacts() {
  if(!cloudReady || !profile) return;
  const owner=profile, snapshot=contactList.map(c=>({...c}));
  enqueueCloud(owner,async()=>{
    const next=new Map(snapshot.map(c=>[c.pun,c.name]));
    const changed=snapshot.filter(c=>cloudContacts.get(c.pun)!==c.name);
    if(changed.length) checked(await client.from("v3_contacts").upsert(changed.map(c=>({user_id:owner.userId,contact_pun:c.pun,contact_name:c.name,updated_at:new Date().toISOString()})),{onConflict:"user_id,contact_pun"}));
    if(profile!==owner) return;
    const removed=[...cloudContacts.keys()].filter(p=>!next.has(p));
    if(removed.length) checked(await client.from("v3_contacts").delete().eq("user_id",owner.userId).in("contact_pun",removed));
    if(profile===owner) cloudContacts=next;
  },"contacts-status");
}
function queueCloudProfile() {
  if(!cloudReady || !profile) return;
  const owner=profile, photo=localPhoto, path=owner.userId+"/avatar.jpg";
  const row={user_id:owner.userId,display_name:ui["display-name"].value,ringtone:ui["ringtone-choice"].value,message_font:ui["message-font"].value,message_color:ui["message-color"].value,message_text_size:ui["message-size"].value,vibration_enabled:ui["ring-vibrate"].checked,avatar_path:photo?path:null,updated_at:new Date().toISOString()};
  enqueueCloud(owner,async()=>{
    if(photo!==cloudPhoto && photo) {
      const bytes=Uint8Array.from(atob(photo.split(",")[1]),c=>c.charCodeAt(0));
      checked(await client.storage.from("v3-profile-photos").upload(path,bytes,{contentType:"image/jpeg",upsert:true}));
    }
    if(profile!==owner) return;
    checked(await client.from("v3_profiles").upsert(row,{onConflict:"user_id"}));
    if(profile!==owner) return;
    if(!photo && cloudPhoto) checked(await client.storage.from("v3-profile-photos").remove([path]));
    if(profile===owner) cloudPhoto=photo;
  },"preferences-status");
}
async function restoreCloud(owner) {
  try {
    const [contacts,settings]=await Promise.all([client.from("v3_contacts").select("contact_pun,contact_name").eq("user_id",owner.userId).limit(1000),client.from("v3_profiles").select("*").eq("user_id",owner.userId).maybeSingle()]);
    const rows=checked(contacts), p=checked(settings);
    if(profile!==owner) return;
    cloudContacts=new Map(rows.map(c=>[c.contact_pun,c.contact_name]));
    const marker="vb-cloud-initialized:"+owner.userId;
    const first=!localStorage.getItem(marker);
    if(first) contactList=[...new Map([...contactList.map(c=>[c.pun,c]),...rows.map(c=>[c.contact_pun,{pun:c.contact_pun,name:c.contact_name}])]).values()];
    else contactList=rows.map(c=>({pun:c.contact_pun,name:c.contact_name}));
    if(p) {
      const values={"display-name":p.display_name,"ringtone-choice":p.ringtone,"message-font":p.message_font,"message-color":p.message_color,"message-size":p.message_text_size};
      for(const [id,v] of Object.entries(values)) if(typeof v==="string" && (ui[id].tagName!=="SELECT" || [...ui[id].options].some(o=>o.value===v))) ui[id].value=v;
      ui["ring-vibrate"].checked=p.vibration_enabled;
      localPhoto="";
      if(p.avatar_path===owner.userId+"/avatar.jpg") {
        const blob=checked(await client.storage.from("v3-profile-photos").download(p.avatar_path));
        const photo=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);});
        if(profile!==owner) return;
        localPhoto=photo; cloudPhoto=photo;
      }
    }
    if(profile!==owner) return;
    cloudReady=true;
    renderContacts(); saveContacts(); savePreferences();
    localStorage.setItem(marker,"1");
  } catch { if(profile===owner) {textStatus(ui["preferences-status"],"Cloud restore unavailable. Local data retained where possible.",true);textStatus(ui["contacts-status"],"Cloud restore unavailable.",true);} }
}
function loadContacts() {
  try {
    const entries = JSON.parse(localStorage.getItem(contactStorageKey()) ?? "[]");
    return Array.isArray(entries) ? entries.filter(({ name, pun }) =>
      typeof name === "string" && name.length <= 60 && /^[1-9][0-9]{9}$/.test(pun)).slice(0, 200) : [];
  } catch {
    return [];
  }
}

function saveContacts() {
  try {
    localStorage.setItem(contactStorageKey(), JSON.stringify(contactList));
    queueCloudContacts();
    return true;
  } catch {
    return false;
  }
}

function setSignedOut() {
  pendingTranslatedCall = undefined;
  ui["translation-setup"].close();
  callSignalingAvailable = false;
  stopRingback(); ringAcknowledged.clear(); ringAckPending.clear();
  diagnosticPanel.hidden=true; diagnosticText.textContent='';
  cloudReady=false; cloudContacts=new Map(); cloudPhoto='';
  session = null;
  profile = null;
  textStatus(document.getElementById("connectivity-check-status"), "");
  document.getElementById("simulation-record-form").reset();
  textStatus(document.getElementById("simulation-record-status"), "");
  localPhoto = "";
  ui["profile-avatar"].replaceChildren();
  ui["display-name"].value = "";
  ui["contact-history"].hidden = true;
  ui["contact-history-list"].replaceChildren();
  callingReady = false;
  mediaWarmup.reset();
  showAllRecent = false;
  recentFilter = "all";
  dialPadOpen = false;
  recentDetailPun = null;
  ++contactEditorRevision;
  contactMessageBusy = false;
  ui["contact-editor"].close();
  ui["contact-editor-status"].textContent = "";
  ui["contact-save"].disabled = false;
  ui["contact-cancel"].disabled = false;
  ui["contact-existing"].replaceChildren();
  ui["dial-number-action-status"].textContent = "";
  ui["recent-search"].value = "";
  ui["recent-search-box"].hidden = true;
  ui["recent-search-toggle"].setAttribute("aria-expanded", "false");
  ui["recent-detail"].close();
  ui["recent-detail-heading"].textContent = "Call details";
  ui["recent-detail-number"].textContent = "";
  ui["recent-detail-summary"].textContent = "";
  updateRecentFilters();
  ui["calling-setup"].close();
  calls = [];
  updateCallScreen();
  contactList = [];
  currentlyConsented.clear();
  ringSeen.clear();
  callRetries = null;
  callListSignature = undefined;
  disconnectMedia();
  if (audioContext) {
    void audioContext.close().catch(() => {});
    audioContext = null;
  }
  messageState = createMessageState();
  ui["new-chat"].reset();
  ui["new-chat"].querySelector("button").disabled = false;
  ui.messageForm.querySelector("button").disabled = false;
  renderMessages();
  ui["message-alert"].hidden = true;
  updateMessageBadge();
  ui.dashboard.hidden = true;
  ui.dashboard.inert = false;
  document.body.removeAttribute("data-signed-in");
  ui["sign-in-panel"].hidden = false;
  ui["identity-pun"].textContent = "—";
  ui["profile-pun"].textContent = "";
  ui["profile-email"].textContent = "";
  ui["verification-panel"].hidden = true;
  for (const list of [ui.callList, ui["recent-list"], ui["contact-list"], ui.messageList, ui["verification-list"]]) {
    list.replaceChildren();
  }
  for (const form of [ui.dialer, ui["contact-form"], ui.messageForm]) form.reset();
  for (const element of [ui.status, ui["identity-status"], ui.messageStatus, ui["contacts-status"], ui["verification-status"]]) {
    textStatus(element, "");
  }
  ui.password.value = "";
  setTabs("Recents");
  if (!possibleRecovery) hideRecovery();
}

let profileRequest;
async function recognizeSession(next) {
  const id = next?.user?.id;
  if (!id) {
    setSignedOut();
    return;
  }
  if (session?.user?.id && session.user.id !== id) setSignedOut();
  session = next;
  if (recoveryMode || possibleRecovery || profile?.userId === id || profileRequest?.id === id) return;
  const pending = { id };
  profileRequest = pending;
  try {
    ui["retry-account"].hidden = true;
    textStatus(ui.accountStatus, "Restoring your PCGH number…");
    let assigned;
    for (let attempt=0; attempt<3; attempt++) {
      if (profileRequest !== pending || session?.user?.id !== id || recoveryMode || possibleRecovery) return;
      try { assigned = await request("/api/identity", { action: "assign" }); break; }
      catch(error) {
        if (attempt===2 || (error.status && error.status<500 && error.status!==429)) throw error;
        textStatus(ui.accountStatus, "Reconnecting to your account…");
        await new Promise(resolve=>setTimeout(resolve, 700*(attempt+1)));
      }
    }
    const { pun } = assigned;
    if (profileRequest !== pending || session?.user?.id !== id || recoveryMode || possibleRecovery) return;
    if (!/^[1-9][0-9]{9}$/.test(pun ?? "")) throw new Error("VoiceBridge did not return a valid PCGH number.");
    profile = { userId: id, pun };
    ui["identity-pun"].textContent = pun;
    ui["profile-pun"].textContent = pun;
    ui["profile-email"].textContent = session.user.email ?? "";
    ui["sign-in-panel"].hidden = true;
    ui.dashboard.hidden = false;
    document.body.setAttribute("data-signed-in", "");
    if (!ui["calling-setup"].open) ui["calling-setup"].showModal();
    ui["share-pun"].hidden = typeof navigator.share !== "function";
    void loadPushSettings();
    void openNotification();
    textStatus(ui.accountStatus, "");
    textStatus(ui.callStatus, "Ready to make or receive a call.");
    loadPreferences();
    contactList = loadContacts();
    renderContacts();
    void restoreCloud(profile);
    refreshCallsSoon();
    if (new URL(location.href).searchParams.get("view")==="messages") setTabs("Messages");
    void refreshMessages();
  } catch {
    if (profileRequest !== pending || session?.user?.id !== id) return;
    profile = null;
    ui.dashboard.hidden = true;
    ui["sign-in-panel"].hidden = false;
    ui["calling-setup"].close();
    document.body.removeAttribute("data-signed-in");
    textStatus(ui.accountStatus, "Could not finish loading your account. Retry without creating a new account.", true);
    ui["retry-account"].hidden = false;
  } finally {
    if (profileRequest === pending) profileRequest = null;
  }
}

async function signInOrRegister(register) {
  if (!auth || authBusy || !ui.account.reportValidity()) return;
  if (register && ui.password.value.length < 12) {
    textStatus(ui.accountStatus, "Choose a password with at least 12 characters.", true);
    ui.password.focus();
    return;
  }
  const email = ui.email.value.trim();
  const password = ui.password.value;
  authBusy = true;
  setAuthControls();
  textStatus(ui.accountStatus, register ? "Sending confirmation email…" : "Signing in…");
  try {
    if (register) {
      const { error } = await auth.signUp({ email, password, options: { emailRedirectTo: accountRedirect() } });
      if (error) throw error;
      textStatus(ui.accountStatus, "If this address can register, a confirmation link will arrive by email.");
    } else {
      const { error } = await auth.signInWithPassword({ email, password });
      if (error) throw error;
    }
  } catch (error) {
    textStatus(ui.accountStatus, register
      ? "Registration is unavailable right now. Try again shortly."
      : error.code === "email_not_confirmed" ? "Confirm your email before signing in." : error.code === "invalid_credentials" ? "Incorrect email or password." : "Sign-in unavailable. Try again shortly.", true);
  } finally {
    ui.password.value = "";
    authBusy = false;
    setAuthControls();
  }
}

async function sendRecovery() {
  if (!auth || authBusy || !ui.email.reportValidity()) return;
  authBusy = true;
  setAuthControls();
  textStatus(ui.accountStatus, "Requesting a password reset link…");
  try {
    const { error } = await auth.resetPasswordForEmail(ui.email.value.trim(), { redirectTo: accountRedirect(true) });
    if (error) throw error;
    textStatus(ui.accountStatus, "If the address has an account, you’ll receive a reset link. Open it in this browser.");
  } catch {
    textStatus(ui.accountStatus, "Password reset is unavailable right now. Try again shortly.", true);
  } finally {
    authBusy = false;
    setAuthControls();
  }
}

async function completeRecovery(event) {
  event.preventDefault();
  if (!auth || authBusy || !recoveryMode || !ui["reset-password-form"].reportValidity()) return;
  const password = ui["reset-password-new"].value;
  if (password !== ui["reset-password-confirm"].value) {
    textStatus(ui.accountStatus, "The passwords don’t match.", true);
    ui["reset-password-confirm"].focus();
    return;
  }
  authBusy = true;
  setAuthControls();
  try {
    const { error } = await auth.updateUser({ password });
    if (error) throw error;
    const result = await auth.signOut({ scope: "global" }).catch(() => ({ error: true }));
    if (result.error) await auth.signOut({ scope: "local" }).catch(() => {});
    setSignedOut();
    textStatus(ui.accountStatus, result.error
      ? "Password updated. Sign in again. Sign-out on other devices could not be confirmed."
      : "Password updated. Sign in with your new password.");
    ui.email.focus();
  } catch {
    textStatus(ui.accountStatus, "The password could not be updated. Request another reset link if this one expired.", true);
  } finally {
    authBusy = false;
    setAuthControls();
  }
}

async function signOut() {
  if (!auth || authBusy) return;
  authBusy = true;
  setAuthControls();
  ui.dashboard.inert = true;
  const active = calls.find((call) => call.state === "accepted");
  const outgoing = calls.find((call) => call.state === "ringing" && call.caller_id === profile?.userId);
  disconnectMedia();
  if (active || outgoing) {
    const call = active ?? outgoing;
    await request("/api/direct-calls", { id: call.id, action: active ? "end" : "cancel" }).catch(() => {});
  }
  let notificationError = false;
  textStatus(ui["push-open-status"], "");
  if (profile) await removeDevice(profile.userId, request).catch(() => { notificationError = true; });
  const result = await auth.signOut({ scope: "local" }).catch(() => ({ error: true }));
  if (session || !ui.dashboard.hidden || recoveryMode) setSignedOut();
  authBusy = false;
  setAuthControls();
  textStatus(ui.accountStatus, result.error ? "Signed out here. Server revocation could not be confirmed."
    : notificationError ? "Signed out. Check this site's notification permission if alerts continue." : "Signed out.");
  ui.email.focus();
}

function peerName(pun) {
  return contactList.find((contact) => contact.pun === pun)?.name ?? pun ?? "VoiceBridge user";
}

function callerConsentKey(id) {
  return `pcgh-voicebridge-v3-active:${profile?.userId}:${id}`;
}

function allowMicrophone(id) {
  currentlyConsented.add(id);
  try {
    sessionStorage.setItem(callerConsentKey(id), "1");
  } catch {
    // Microphone consent remains available for the current page.
  }
}

function microphoneAllowed(id) {
  if (currentlyConsented.has(id)) return true;
  try {
    return sessionStorage.getItem(callerConsentKey(id)) === "1";
  } catch {
    return false;
  }
}

function clearMicrophoneConsent(id) {
  currentlyConsented.delete(id);
  try {
    sessionStorage.removeItem(callerConsentKey(id));
  } catch {
    // Browser storage may be unavailable.
  }
}

function currentCall() {
  return calls.find((call) => call.state === "accepted");
}

function callDirection(call) {
  return call.recipient_id === profile?.userId ? "Incoming" : "Outgoing";
}

function callDuration(call) {
  const start = Date.parse(call.accepted_at);
  const end = Date.parse(call.ended_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function setTranslationVisibility() {
  const inCall = currentCall();
  const translates = inCall?.mode === "multilingual";
  ui["translation-settings"].hidden = !translates;
  ui["captions-panel"].hidden = !translates;
  ui["microphone-notice"].textContent = translates
    ? "Multilingual calls also send microphone audio to the translation service."
    : "Calling or accepting shares microphone audio with the other participant.";
}

// Missed-call notices are local to this account and browser.
function missedIncoming(call) {
  return callDirection(call) === "Incoming" && !call.accepted_at &&
    (call.state === "missed" || (["cancelled","canceled"].includes(call.state) && !!call.ringing_ack_at));
}
function updateMissedCalls() {
  if (!profile) return;
  const key = "vb-missed-seen:" + profile.userId;
  let seen = [];
  try { seen = JSON.parse(localStorage.getItem(key) || "[]"); } catch {}
  if (!Array.isArray(seen)) seen = [];
  const missed = calls.filter(missedIncoming);
  const unread = missed.filter(c => !seen.includes(c.id));
  const tab = document.querySelector('[data-tab="Recents"]');
  if (!tab) return;
  let badge = tab.querySelector("[data-missed-count]");
  if (!badge) {
    badge = document.createElement("span");
    badge.dataset.missedCount = "";
    badge.style.cssText = "background:#b91c1c;color:white;border-radius:12px;padding:2px 7px;margin-left:5px;font-size:12px";
    tab.append(badge);
  }
  badge.hidden = !unread.length;
  badge.textContent = String(unread.length);
  badge.setAttribute("aria-label", unread.length + " unread missed calls");
  let notice = document.getElementById("missed-call-notice");
  if (!notice) {
    notice = document.createElement("div");
    notice.id = "missed-call-notice";
    notice.setAttribute("role","status");
    notice.style.cssText = "color:#fca5a5;padding:8px 0";
    ui["recent-list"].before(notice);
  }
  notice.replaceChildren();
  notice.hidden = !unread.length;
  if (unread.length) {
    notice.append(document.createTextNode(unread.length + " missed call(s) · " + peerName(unread[0].peerPun) + " "));
    notice.append(button("Mark as seen", () => {
      try { localStorage.setItem(key, JSON.stringify([...new Set([...seen,...missed.map(c=>c.id)])].slice(-500))); } catch {}
      updateMissedCalls();
    }));
  }
}

let screenCallId = null;
let screenMinimized = false;
const callScreen = ui["call-panel"];
const screenTools = div("call-screen-tools");
const minimizeCall = button("Minimize", () => {
  screenMinimized = !screenMinimized;
  callScreen.classList.toggle("call-screen-expanded", !screenMinimized);
  minimizeCall.textContent = screenMinimized ? "Expand call" : "Minimize";
});
const screenTimer = document.createElement("p");
screenTimer.className = "call-screen-timer";
screenTools.append(minimizeCall, screenTimer);
callScreen.prepend(screenTools);
function updateCallScreen() {
  const call = calls.find(c => activeStates.has(c.state));
  if (screenCallId !== (call?.id ?? null)) {
    screenCallId = call?.id ?? null;
    screenMinimized = false;
  }
  callScreen.classList.toggle("call-screen-expanded", !!call && !screenMinimized);
  minimizeCall.textContent = screenMinimized ? "Expand call" : "Minimize";
  const accepted = call?.state === "accepted" && Date.parse(call.accepted_at);
  const seconds = accepted ? Math.max(0,Math.floor((Date.now()-accepted)/1000)) : 0;
  screenTimer.textContent = accepted ? Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0") : "";
}
setInterval(() => { if (profile && screenCallId) updateCallScreen(); },1000);

function renderCalls() {
  if (!profile) return;
  syncRingback();
  updateMissedCalls();
  updateCallScreen();
  const signature = JSON.stringify([calls, contactList, callActionBusy, showAllRecent, callingReady]);
  if (signature === callListSignature) return;
  callListSignature = signature;
  ui.callList.replaceChildren();
  ui["recent-list"].replaceChildren();
  const liveCalls = calls.filter((call) => activeStates.has(call.state));
  const archivedCalls = calls.filter((call) => !activeStates.has(call.state));
  const live = currentCall();
  document.querySelector(".workspace").toggleAttribute("data-call-present", liveCalls.length > 0);
  ui["active-call"].hidden = !live;
  ui["call-panel"].hidden = liveCalls.length === 0;
  ui.check.disabled = !callingReady || callActionBusy || liveCalls.length > 0 || !navigator.onLine || config.directVoice === false;
  ui["translated-call"].disabled = ui.check.disabled || config.directMultilingual !== true;
  ui["translation-availability"].hidden = config.directMultilingual === true;
  ui["hang-up"].disabled = callActionBusy;
  if (config.directVoice === false) textStatus(ui.status, "Direct calls are unavailable in this deployment.", true);

  for (const call of liveCalls) {
    const incoming = callDirection(call) === "Incoming";
    const labels = [];
    let detail;
    if (call.state === "ringing" && incoming) {
      labels.push(button("Accept", () => {
        const action = { id: call.id, action: "accept" };
        if (call.mode === "multilingual") openTranslationSetup(action, peerName(call.peerPun));
        else void callAction(action);
      }, "primary"));
      labels.push(button("Decline", () => void callAction({ id: call.id, action: "decline" })));
      detail = call.mode === "multilingual"
        ? "Incoming multilingual call. Accepting shares audio with the translation service."
        : "Incoming call";
    } else if (call.state === "ringing") {
      labels.push(button("Cancel call", () => void callAction({ id: call.id, action: "cancel" })));
      detail = call.ringing_ack_at ? "Ringing…" : "Calling…";
    } else {
      if (!microphoneAllowed(call.id)) {
        labels.push(button("Resume call", () => {
          allowMicrophone(call.id);
          void enableAudio();
          callListSignature = undefined;
          renderCalls();
          void joinMedia(call);
        }, "primary"));
      }
      detail = call.mode === "multilingual" ? "Multilingual call" : "Voice call";
    }
    for (const control of labels) control.disabled = callActionBusy;
    const item = listItem(peerName(call.peerPun), detail, labels);
    const number = document.createElement("p");
    number.className = "call-screen-number"; number.textContent = call.peerPun || "";
    item.firstElementChild.append(number);
    item.toggleAttribute("data-outgoing-ringing", !incoming && call.state === "ringing");
    item.toggleAttribute("data-incoming", incoming && call.state === "ringing");
    ui.callList.append(item);
    if (incoming && call.state === "ringing" && Date.parse(call.expires_at) > Date.now()) {
      if (call.mode === "normal") warmVoiceConnection();
      ring(call);
      acknowledgeRing(call);
    }
  }

  renderRecentCalls(archivedCalls);
  setTranslationVisibility();
}

function updateRecentFilters() {
  for (const control of document.querySelectorAll("[data-recent-filter]")) {
    control.setAttribute("aria-pressed", String(control.dataset.recentFilter === recentFilter));
  }
}

function compactCallTime(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.valueOf())) return "";
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function openRecentDetail(call) {
  if (!profile) return;
  recentDetailPun = call.peerPun || null;
  ui["recent-detail-heading"].textContent = peerName(call.peerPun);
  ui["recent-detail-number"].textContent = call.peerPun || "";
  ui["recent-detail-summary"].textContent = [
    callDirection(call), missedIncoming(call) ? "Missed call" : (stateLabel[call.state] ?? call.state),
    timeDisplay(call.created_at), callDuration(call),
  ].filter(Boolean).join(" · ");
  ui["recent-detail-dial"].disabled = !recentDetailPun;
  ui["recent-detail-save"].disabled = !recentDetailPun;
  ui["recent-detail"].showModal();
}

function renderRecentCalls(archivedCalls = calls.filter(c => !activeStates.has(c.state))) {
  if (!profile) return;
  const query = ui["recent-search"].value.trim().toLowerCase();
  const visible = archivedCalls.filter(call => (
    (recentFilter !== "missed" || missedIncoming(call)) &&
    (!query || peerName(call.peerPun).toLowerCase().includes(query) || (call.peerPun || "").includes(query))
  ));
  const maximum = 12;
  ui["recent-list"].replaceChildren();
  ui["recent-toggle"].hidden = visible.length <= maximum;
  ui["recent-toggle"].textContent = showAllRecent ? "Show fewer calls" : "View all calls";
  ui["recent-toggle"].setAttribute("aria-expanded", String(showAllRecent));
  for (const call of (showAllRecent ? visible : visible.slice(0, maximum))) {
    const missed = missedIncoming(call);
    const incoming = callDirection(call) === "Incoming";
    const item = document.createElement("article");
    item.className = "recent-row";
    item.toggleAttribute("data-missed", missed);
    const glyph = document.createElement("span");
    glyph.className = "recent-direction";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = incoming ? "↙" : "↗";
    const peer = button("", () => selectDialNumber(call.peerPun), "recent-peer");
    peer.disabled = !call.peerPun;
    const name = document.createElement("strong");
    name.textContent = peerName(call.peerPun);
    const detail = document.createElement("small");
    detail.textContent = [missed ? "Missed call" : callDirection(call),
      call.mode === "multilingual" ? "Translated" : "VoiceBridge", callDuration(call)].filter(Boolean).join(" · ");
    peer.append(name, detail);
    const when = document.createElement("time");
    when.className = "recent-time";
    when.textContent = compactCallTime(call.created_at);
    if (call.created_at) when.dateTime = call.created_at;
    const info = button("i", () => openRecentDetail(call), "recent-info");
    info.setAttribute("aria-label", "Call details for " + peerName(call.peerPun));
    item.append(glyph, peer, when, info);
    ui["recent-list"].append(item);
  }
  textStatus(ui["recent-status"], visible.length ? "" : query ? "No matching calls." :
    recentFilter === "missed" ? "No missed calls." : "No completed calls yet.");
}

function revealDialPad() {
  // Mobile portrait uses a viewport-sized layout with its own scrollable
  // recent list. Other layouts retain normal document scrolling.
  if (window.matchMedia("(max-width: 660px) and (min-height: 431px)").matches
    && !document.querySelector(".workspace[data-call-present]")) {
    window.scrollTo(0, 0);
  } else {
    ui["dial-panel"].scrollIntoView({ block: "nearest" });
  }
}

function setDialPad(open) {
  dialPadOpen = !!open;
  const visible = selectedTab === "Recents" && dialPadOpen;
  ui["dial-panel"].hidden = !visible;
  ui.dashboard.classList.toggle("dial-pad-open", visible);
  ui["dial-shortcut"].setAttribute("aria-expanded", String(visible));
  ui["dial-shortcut"].setAttribute("aria-label", visible ? "Close dial pad" : "Open dial pad");
  updateDialNumberActions();
  if (visible) warmVoiceConnection();
}


let callActionRevision = 0;

async function callAction(body) {
  if (!profile || callActionBusy) return;
  if (!callingReady && ["dial", "accept"].includes(body.action)) { ui["calling-setup"].showModal(); return; }
  if (body.action === "end") {
    clearMicrophoneConsent(body.id);
    disconnectMedia();
    textStatus(ui.callStatus, "Microphone stopped. Closing the call…");
  }
  if (!navigator.onLine) {
    const message = body.action === "end"
      ? "Your microphone stopped. Reconnect to confirm the call ended."
      : "Reconnect to the internet to update this call.";
    textStatus(ui.callStatus, message, true);
    if (body.action === "end") {
      callListSignature = undefined;
      renderCalls();
    }
    return;
  }
  const owner = profile;
  if (["dial", "accept"].includes(body.action)) {
    void enableAudio({ quiet: true });
    if (body.action === "dial" ? body.mode === "normal" : calls.some(call => call.id === body.id && call.mode === "normal")) warmVoiceConnection();
  }
  callActionRevision += 1;
  callActionBusy = true;
  renderCalls();
  const actionStarted = performance.now();
  try {
    const { call, mediaCleanupPending } = await request("/api/direct-calls", body);
    if (profile !== owner) return;
    if (["dial", "accept"].includes(body.action) && call?.id) allowMicrophone(call.id);
    if (body.action === "end") {
      textStatus(ui.callStatus, mediaCleanupPending ? "Call ended. Media cleanup is still pending." : "Call ended.");
    }
    if (body.action === "dial") {
      ui.pun.value = "";
      textStatus(ui.status, "");
    }
    if (call?.id) {
      callSignalingAvailable = true;
      const updated = body.action === "accept" ? {...call, localAcceptMs: performance.now() - actionStarted} : call;
      calls = [updated, ...calls.filter(({ id }) => id !== call.id)];
      syncMedia();
    }
  } catch (error) {
    if (profile === owner) {
      const message = body.action === "end" ? `Your microphone stopped. ${error.message}` : error.message;
      textStatus(body.action === "dial" ? ui.status : ui.callStatus, message, true);
    }
  } finally {
    callActionBusy = false;
    renderCalls();
    refreshCallsSoon();
  }
}

async function enableAudio({ quiet = false } = {}) {
  const Context = window.AudioContext ?? window.webkitAudioContext;
  try {
    if (Context && !audioContext) {
      audioContext = new Context();
      audioContext.addEventListener("statechange", syncRingback);
    }
    const resume = audioContext?.resume();
    const playback = activeMedia?.room.startAudio();
    await Promise.all([resume, playback]);
    syncRingback();
    if (!quiet) textStatus(ui.callStatus, "Ringing and call audio enabled.");
    if (callRetries) {
      callRetries = null;
      syncMedia();
    }
  } catch {
    if (!quiet) textStatus(ui.callStatus, "The browser blocked audio. Allow sound and try again.", true);
  }
}

const preferenceIds = ["ringtone-choice","message-size","message-font","message-color","display-name"];
let localPhoto = "";
function paintPhoto() {
  const avatar = ui["profile-avatar"];
  avatar.replaceChildren();
  if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(localPhoto)) {
    const img = document.createElement("img"); img.src = localPhoto; img.alt = "Your profile photo"; avatar.append(img);
  } else avatar.textContent = ui["display-name"].value.trim().slice(0,2).toUpperCase() || "PCGH";
}
function applyPreferences() {
  ui.messageList.style.setProperty("--message-size", ui["message-size"].value + "px");
  ui.messageList.style.setProperty("--message-font", ui["message-font"].value);
  ui.messageList.style.setProperty("--message-color", ui["message-color"].value);
  paintPhoto();
}
function loadPreferences() {
  for (const id of preferenceIds) ui[id].value = ui[id].tagName === "SELECT" ? ui[id].options[0].value : "";
  ui["ring-vibrate"].checked = false;
  localPhoto = "";
  try {
    const p = JSON.parse(localStorage.getItem("vb-preferences:" + profile.userId) || "{}");
    for (const id of preferenceIds) {
      const v = p[id] ?? (id === "ringtone-choice" ? p.ringtone : id === "message-size" ? p.size : undefined);
      if (typeof v === "string" && (ui[id].tagName === "SELECT" ? [...ui[id].options].some(o=>o.value===v) : v.length<=60)) ui[id].value=v;
    }
    ui["ring-vibrate"].checked = p.vibrate === true;
    if (typeof p.photo === "string" && p.photo.length < 350000) localPhoto = p.photo;
  } catch {}
  applyPreferences();
}
function savePreferences() {
  if (!profile) return;
  applyPreferences();
  try {
    const p = Object.fromEntries(preferenceIds.map(id=>[id,ui[id].value]));
    localStorage.setItem("vb-preferences:" + profile.userId, JSON.stringify({...p,photo:localPhoto,vibrate:ui["ring-vibrate"].checked}));
    textStatus(ui["preferences-status"], "Saved on this device.");
    queueCloudProfile();
  } catch { textStatus(ui["preferences-status"], "Browser storage unavailable.", true); }
}
for (const id of [...preferenceIds,"ring-vibrate"]) ui[id].addEventListener("change",savePreferences);
ui["profile-photo"].addEventListener("change", async () => {
  const owner = profile, file = ui["profile-photo"].files[0];
  if (!owner || !file) return;
  try {
    if (!["image/jpeg","image/png","image/webp"].includes(file.type) || file.size > 8000000) throw Error("Choose a JPEG, PNG or WebP under 8 MB.");
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas"); canvas.width=256; canvas.height=256;
    const side=Math.min(bitmap.width,bitmap.height);
    canvas.getContext("2d").drawImage(bitmap,(bitmap.width-side)/2,(bitmap.height-side)/2,side,side,0,0,256,256);
    bitmap.close();
    if (profile !== owner) return;
    localPhoto=canvas.toDataURL("image/jpeg",0.8); savePreferences();
  } catch(error) { if(profile===owner) textStatus(ui["preferences-status"],error.message,true); }
  finally { ui["profile-photo"].value=""; }
});
ui["remove-photo"].addEventListener("click",()=>{localPhoto="";savePreferences();});
ui["ringtone-preview"].addEventListener("click", async () => {
  await enableAudio({quiet:true});
  if (audioContext?.state !== "running") return;
  const tone = audioContext.createOscillator(), gain = audioContext.createGain();
  tone.frequency.value = Number(ui["ringtone-choice"].value) || 460;
  gain.gain.value = 0.08;
  tone.connect(gain).connect(audioContext.destination);
  tone.start(); tone.stop(audioContext.currentTime + 0.55);
});
const ringAcknowledged = new Set();
const ringAckPending = new Set();
let ringbackTimer, ringbackId, ringbackOscillator;
function stopRingback() {
  clearInterval(ringbackTimer);
  ringbackTimer = ringbackId = undefined;
  ringbackOscillator?.stop();
  ringbackOscillator = undefined;
}

function outgoingRingingCall() {
  if (!profile || !navigator.onLine || !callSignalingAvailable || callActionBusy || audioContext?.state !== "running") return;
  return calls.find(call => call.caller_id === profile.userId && call.state === "ringing"
    && Date.parse(call.ringing_ack_at) && Date.parse(call.expires_at) > Date.now());
}

function syncRingback() {
  const call = outgoingRingingCall();
  if (call && ringbackId === call.id) return;
  stopRingback();
  if (!call) return;
  ringbackId = call.id;

  const beep = () => {
    if (outgoingRingingCall()?.id !== call.id) {
      stopRingback();
      return;
    }
    const tone = audioContext.createOscillator();
    const volume = audioContext.createGain();
    ringbackOscillator = tone;
    tone.frequency.value = 440;
    volume.gain.value = 0.12;
    tone.connect(volume).connect(audioContext.destination);
    const start = audioContext.currentTime;
    tone.start(start);
    tone.stop(start + 0.25);
    tone.onended = () => {
      if (ringbackOscillator === tone) ringbackOscillator = undefined;
      tone.disconnect();
      volume.disconnect();
    };
  };
  beep();
  ringbackTimer = setInterval(beep, 1250);
}

async function acknowledgeRing(call) {
  if (!profile || !navigator.onLine || call.recipient_id !== profile.userId
    || call.ringing_ack_at || ringAcknowledged.has(call.id) || ringAckPending.has(call.id)) return;
  const owner = profile;
  ringAckPending.add(call.id);
  try {
    const result = await request("/api/direct-calls", { action: "ring_ack", id: call.id });
    if (profile !== owner) return;
    if (result.call?.id !== call.id || !Date.parse(result.call.ringing_ack_at)) {
      throw new Error("The call service did not confirm ringing.");
    }
    ringAcknowledged.add(call.id);
  } catch (error) {
    if (profile === owner && ![404, 409].includes(error.status)) {
      textStatus(ui.callStatus, "Ringing confirmation failed: " + error.message, true);
    }
  } finally {
    if (profile === owner) ringAckPending.delete(call.id);
  }
}
function ring(call) {
  if (ringSeen.has(call.id)) return;
  ringSeen.add(call.id);
  if (ui["ring-vibrate"].checked) navigator.vibrate?.([180,100,180]);
  if (audioContext?.state === "running") {
    const tone = audioContext.createOscillator();
    const volume = audioContext.createGain();
    volume.gain.value = 0.08;
    tone.frequency.value = Number(ui["ringtone-choice"].value) || 460;
    tone.connect(volume).connect(audioContext.destination);
    tone.start();
    tone.stop(audioContext.currentTime + 0.55);
  }

}

// Local-only RTP diagnostics: no audio recording or telemetry upload.
const diagnosticPanel=document.createElement("details");
diagnosticPanel.hidden=true;
const diagnosticTitle=document.createElement("summary");
diagnosticTitle.textContent="Call network diagnostics";
const diagnosticText=document.createElement("pre");
diagnosticText.style.whiteSpace="pre-wrap";
diagnosticPanel.append(diagnosticTitle,diagnosticText);
ui["call-panel"].after(diagnosticPanel);
function startDiagnostics(media) {
  const started=performance.now(), totals=new Map(), inboundBuffers=new Map();
  const packetCounters = new Map();
  const probes = [];
  let sent=0, received=0, busy=false, lastProbeAt=-Infinity, probePending=false;
  async function probe(now) {
    if (probePending || !navigator.onLine || now - lastProbeAt < 15000) return;
    probePending = true;
    lastProbeAt = now;
    let ok = false;
    try {
      const response = await fetch("/v3/netbridge-connectivity.js", {
        method: "HEAD", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000),
      });
      ok = response.ok && response.headers.get("content-type")?.includes("javascript") === true;
    } catch {
      // A failed HTTP probe does not imply the existing media path is down.
    } finally {
      probePending = false;
    }
    if (activeMedia !== media) return;
    probes.push({ok, ms:performance.now()-now});
    if (probes.length > 3) probes.shift();
  }
  diagnosticPanel.hidden=false;
  diagnosticText.textContent="Collecting audio RTP statistics…";
  async function sample(){
    if(busy || activeMedia!==media)return;
    busy=true;
    void probe(performance.now());
    try {
      const reports=[];
      const sender=media.publication?.track?.sender;
      if(sender?.getStats) reports.push(await sender.getStats());
      for(const participant of media.room.remoteParticipants.values()){
        for(const publication of participant.audioTrackPublications.values()){
          const receiver=publication.track?.receiver;
          if(receiver?.getStats) reports.push(await receiver.getStats());
        }
      }
      if(activeMedia!==media)return;
      let loss=0, packets=0, jitter=0, rtt=0, count=0;
      let bufferedSeconds=0, emittedSamples=0, windowReceived=0, windowLost=0;
      const seen=new Set();
      for(const report of reports) for(const stat of report.values()){
        if(seen.has(stat.id))continue;
        seen.add(stat.id);
        if(stat.type==="remote-inbound-rtp" && (stat.kind??stat.mediaType)==="audio" && Number.isFinite(stat.roundTripTime))rtt=Math.max(rtt,stat.roundTripTime);
        if(!["inbound-rtp","outbound-rtp"].includes(stat.type)||(stat.kind??stat.mediaType)!=="audio")continue;
        const outbound=stat.type==="outbound-rtp", bytes=outbound?stat.bytesSent:stat.bytesReceived;
        if(!Number.isFinite(bytes))continue;
        count++;
        const previous=totals.get(stat.id);
        const delta=previous===undefined?bytes:Math.max(0,bytes-previous);
        totals.set(stat.id,bytes);
        if(outbound)sent+=delta;else{received+=delta;loss+=Math.max(0,stat.packetsLost||0);packets+=stat.packetsReceived||0;jitter=Math.max(jitter,stat.jitter||0);}
        if (!outbound && Number.isFinite(stat.packetsReceived) && Number.isFinite(stat.packetsLost)) {
          const current = {received:stat.packetsReceived, lost:stat.packetsLost};
          const recent = inboundPacketDelta(packetCounters.get(stat.id), current);
          if (recent) { windowReceived += recent.received; windowLost += recent.lost; }
          packetCounters.set(stat.id, current);
        }
        if (!outbound && Number.isFinite(stat.jitterBufferDelay) && Number.isFinite(stat.jitterBufferEmittedCount)) {
          const previousBuffer = inboundBuffers.get(stat.id);
          if (previousBuffer && stat.jitterBufferEmittedCount > previousBuffer.samples && stat.jitterBufferDelay >= previousBuffer.delay) {
            bufferedSeconds += stat.jitterBufferDelay - previousBuffer.delay;
            emittedSamples += stat.jitterBufferEmittedCount - previousBuffer.samples;
          }
          inboundBuffers.set(stat.id, { delay: stat.jitterBufferDelay, samples: stat.jitterBufferEmittedCount });
        }
      }
      if (!media.reconnecting && rtt > 0 && windowReceived + windowLost > 0) {
        media.measurement = {at:performance.now(),latencyMs:rtt*1000,packetLossRatio:windowLost/(windowReceived+windowLost)};
      }
      const quality = media.room.localParticipant.connectionQuality;
      if (media.adaptationReady && !media.reconnecting) adjustAudioBitrate(media, quality);
      const probeSummary = summarizeProbes(probes);
      const advice = media.reconnecting ? null : mediaAdvice(quality, navigator.onLine, media.measurement);
      const target = media.reconnecting ? null : mediaBitrate(quality, navigator.onLine, media.measurement);
      const minutes=(performance.now()-started)/60000, mb=(sent+received)/1e6, rate=mb/Math.max(minutes,0.01);
      const timing = ms => Number.isFinite(ms) ? Math.round(ms)+" ms" : "waiting";
      diagnosticText.textContent=count?[
        "Elapsed: "+(minutes*60).toFixed(0)+" s",
        "Accept response: "+(Number.isFinite(media.setup.accept) ? timing(media.setup.accept) : "not measured on this device"),
        "Media setup: credentials "+timing(media.setup.credentials)+", room "+timing(media.setup.room)+", signal "+timing(media.setup.signal),
        ...(media.setup.warmup ? ["Media origin warmup: "+media.setup.warmup.status+", age "+timing(media.setup.warmup.age)] : ["Media origin warmup: not attempted recently"]),
        ...(media.setup.credentialTiming ? ["Credential server: auth "+timing(media.setup.credentialTiming.auth)+", admission "+timing(media.setup.credentialTiming.admission)+", room "+timing(media.setup.credentialTiming.room)+", signing "+timing(media.setup.credentialTiming.sign)+", recheck "+timing(media.setup.credentialTiming.confirm)] : []),
        "Room after signaling: "+timing(Number.isFinite(media.setup.room) && Number.isFinite(media.setup.signal) ? Math.max(0, media.setup.room-media.setup.signal) : undefined),
        "Microphone capture (parallel with room join): "+timing(media.setup.microphone)+", publication "+timing(media.setup.publish),
        "Remote audio subscribed: "+timing(media.setup.subscribed)+" from local media setup",
        "Remote playback started: "+timing(media.setup.playback)+" from local media setup",
        "Audio RTP payload: "+mb.toFixed(3)+" MB (sent + received)",
        "Average: "+rate.toFixed(3)+" MB/min",
        "Projected 10 min: "+(rate*10).toFixed(2)+" MB; 60 min: "+(rate*60).toFixed(2)+" MB",
        "Inbound packet loss: "+(packets+loss? (100*loss/(packets+loss)).toFixed(1)+"%":"unavailable"),
        "Jitter: "+(jitter*1000).toFixed(0)+" ms; RTT: "+(rtt?(rtt*1000).toFixed(0)+" ms":"unavailable"),
        "Receive buffer: "+(emittedSamples ? (1000*bufferedSeconds/emittedSamples).toFixed(0)+" ms" : "unavailable"),
        "NetBridge advice: "+(advice?.quality ?? "checking")+(target ? " · "+target/1000+" kbps audio target" : ""),
        "Endpoint probe: "+(probeSummary.reachable === null ? "checking" : probeSummary.reachable ? Math.round(probeSummary.latency)+" ms median" : "last request failed"),
        "Reconnect events: "+(media.reconnectCount||0),
        "Excludes protocol overhead, signaling and other app traffic. Not total mobile data."
      ].join("\n"):"Audio statistics unavailable on this browser.";
    }catch{if(activeMedia===media)diagnosticText.textContent="Audio statistics temporarily unavailable.";}
    finally{busy=false;}
  }
  void sample();media.diagnosticTimer=setInterval(sample,3000);
}
function disconnectMedia() {
  const media = activeMedia;
  activeMedia = null;
  if (!media) return;
  clearTimeout(media.testDeadlineTimer);
  clearInterval(media.heartbeat);
  clearInterval(media.diagnosticTimer);
  clearTimeout(media.bitrateTimer);
  media.translation?.close();
  media.pendingMicrophone?.stop();
  void media.room.disconnect().catch(() => {});
  ui.remoteAudio.replaceChildren();
  ui["caption-list"].replaceChildren();
  ui["captions-empty"].hidden = false;
  ui["mute-call"].disabled = false;
  ui["mute-call"].setAttribute("aria-pressed", "false");
  ui["mute-call"].textContent = "Mute";
  textStatus(ui["translation-status"], "");
}

function syncMedia() {
  const call = currentCall();
  if (activeMedia && activeMedia.id !== call?.id) {
    clearMicrophoneConsent(activeMedia.id);
    disconnectMedia();
    textStatus(ui.callStatus, "Call ended.");
  }
  if (call && !activeMedia && microphoneAllowed(call.id)) void joinMedia(call);
}

function receiveCaption(media, { id, from, to, speaker, text, translation }) {
  if (activeMedia !== media || typeof text !== "string" || text.length > 3000 || typeof id !== "string") return;
  const key = `${speaker}:${id}`;
  let entry = media.captions.get(key);
  if (!entry) {
    const item = document.createElement("li");
    item.className = "caption";
    const label = document.createElement("small");
    const original = document.createElement("p");
    original.dataset.original = "";
    const translated = document.createElement("p");
    item.append(label, original, translated);
    ui["caption-list"].append(item);
    media.captions.set(key, entry = { item, label, original, translated });
    ui["captions-empty"].hidden = true;
    if (media.captions.size > 100) {
      const oldest = media.captions.keys().next().value;
      media.captions.get(oldest).item.remove();
      media.captions.delete(oldest);
    }
  }
  entry.label.textContent = `${speaker === profile?.userId ? "You" : "Guest"} · ${from} → ${to}`;
  entry.original.textContent = text;
  entry.original.lang = from;
  entry.translated.textContent = translation ?? "Translating…";
  entry.translated.lang = to;
  ui["caption-list"].scrollTop = ui["caption-list"].scrollHeight;
}

function speechSettings() {
  return { from: ui["source-language"].value, listen: ui["target-language"].value };
}

async function connectTranslation(media, call, track) {
  const owner = profile;
  try {
    if (!audioContext) await enableAudio({ quiet: true });
    if (!audioContext || !track || activeMedia !== media || profile !== owner) throw new Error();
    const { createDirectSpeech } = await import("./speech-transport.js");
    const peerId = call.caller_id === owner.userId ? call.recipient_id : call.caller_id;
    const translation = await createDirectSpeech({
      room: media.room, context: audioContext, track, callId: call.id,
      memberId: owner.userId, peerId,
      getToken: () => session?.access_token,
      isActive: () => activeMedia === media && profile === owner,
      settings: speechSettings(),
      playback: ui["playback-mode"].value,
      onCaption: (caption) => receiveCaption(media, caption),
      onState: (state) => {
        if (activeMedia === media) textStatus(ui["translation-status"], state);
      },
      onUnavailable: () => {
        if (activeMedia !== media) return;
        useOriginalAudio(media, true);
        textStatus(ui["translation-status"], "Translation unavailable. Original voice is active.");
      },
      onOriginalAudio: (audible) => useOriginalAudio(media, audible),
    });
    if (activeMedia !== media) {
      translation.close();
      return;
    }
    media.translation = translation;
    media.translation.setMuted(media.muted);
  } catch {
    if (activeMedia === media) {
      useOriginalAudio(media, true);
      textStatus(ui["translation-status"], "Translation could not start. Original voice is active.");
    }
  }
}

function useOriginalAudio(media, audible) {
  if (activeMedia !== media) return;
  media.originalAudio = audible;
  for (const audio of ui.remoteAudio.querySelectorAll("audio")) {
    audio.muted = !audible;
  }
}

async function heartbeat(media, call) {
  if (activeMedia !== media || media.heartbeatPending) return;
  media.heartbeatPending = true;
  try {
    await request("/api/direct-calls", { action: "heartbeat", id: call.id });
  } catch (error) {
    if ([403, 404, 409, 410].includes(error.status) && activeMedia === media) {
      disconnectMedia();
      clearMicrophoneConsent(call.id);
      refreshCallsSoon();
    }
    throw error;
  } finally {
    media.heartbeatPending = false;
  }
}

function adjustAudioBitrate(media, quality) {
  const maxBitrate = mediaBitrate(quality, navigator.onLine, media.measurement);
  if (media.pendingBitrate === maxBitrate) return;
  clearTimeout(media.bitrateTimer);
  media.pendingBitrate = maxBitrate;
  if (maxBitrate === null) return;
  media.bitrateTimer = setTimeout(async () => {
    media.bitrateTimer = null;
    const sender = media.publication?.track?.sender;
    if (activeMedia !== media || !sender?.getParameters || !sender.setParameters) return;
    const parameters = sender.getParameters();
    const encoding = parameters.encodings?.[0];
    if (!encoding || encoding.maxBitrate === maxBitrate) return;
    encoding.maxBitrate = maxBitrate;
    try {
      await sender.setParameters(parameters);
    } catch {
      // The original Opus preset remains active in browsers that reject runtime changes.
    }
  }, maxBitrate < 16000 ? 2000 : 8000);
}

async function joinMedia(call) {
  if (!profile || !liveKit || activeMedia || !navigator.onLine || !microphoneAllowed(call.id)) return;
  const retry = callRetries?.id === call.id ? callRetries : { id: call.id, failures: 0, at: 0 };
  if (retry.failures >= 5 || retry.at > Date.now()) return;
  const owner = profile;
  const room = new liveKit.Room({
    adaptiveStream: true,
    audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    publishDefaults: { audioPreset: { maxBitrate: 16000 }, dtx: true, red: false },
  });
  const media = { id: call.id, room, captions: new Map(), originalAudio: true, muted: false, setupStarted: performance.now(), setup: {accept: call.localAcceptMs, warmup: call.mode === "normal" ? mediaWarmup.snapshot(config.mediaWarmupUrl) : null} };
  activeMedia = media;
  ui["mute-call"].disabled = true;
  textStatus(ui.callStatus, "Connecting audio…");
  textStatus(ui["connection-quality"], "Checking connection");

  room.on(liveKit.RoomEvent.SignalConnected, () => {
    if (activeMedia === media && media.roomStarted !== undefined) {
      media.setup.signal ??= performance.now() - media.roomStarted;
    }
  });
  room.on(liveKit.RoomEvent.TrackSubscribed, (track) => {
    if (activeMedia !== media || track.kind !== liveKit.Track.Kind.Audio) return;
    media.setup.subscribed ??= performance.now() - media.setupStarted;
    if (call.mode === "normal") {
      try {
        const receiver = track.receiver;
        if (receiver && "jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 60;
        else if (receiver && "playoutDelayHint" in receiver) track.setPlayoutDelay(0.06);
      } catch {
        // Keep the browser's default buffering if it rejects the preference.
      }
    }
    const audio = track.attach();
    audio.muted = !media.originalAudio;
    audio.setAttribute("playsinline", "");
    audio.addEventListener("playing", () => {
      if (activeMedia === media) media.setup.playback ??= performance.now() - media.setupStarted;
    }, { once: true });
    ui.remoteAudio.append(audio);
  });
  room.on(liveKit.RoomEvent.TrackUnsubscribed, (track) => {
    track.detach().forEach((audio) => audio.remove());
  });
  room.on(liveKit.RoomEvent.ConnectionQualityChanged, (quality, participant) => {
    if (activeMedia !== media || participant !== room.localParticipant) return;
    const labels = { excellent: "Excellent", good: "Good", poor: "Poor", lost: "Connection lost", unknown: "Checking connection" };
    const advice = mediaAdvice(quality, navigator.onLine, media.measurement);
    textStatus(ui["connection-quality"], (labels[quality] ?? "Checking connection") + (advice?.mode === "low-data" ? " · Low-data mode" : ""));
    if (media.adaptationReady && !media.reconnecting) adjustAudioBitrate(media, quality);
  });
  room.on(liveKit.RoomEvent.Reconnecting, () => {
    if (activeMedia === media) {
      clearTimeout(media.bitrateTimer);
      media.bitrateTimer = null;
      media.pendingBitrate = undefined;
      media.measurement = undefined;
      media.reconnecting = true;
      media.reconnectCount=(media.reconnectCount||0)+1;
      textStatus(ui.callStatus, "Network interrupted. Reconnecting…");
      textStatus(ui["connection-quality"], "Reconnecting");
    }
  });
  room.on(liveKit.RoomEvent.Reconnected, () => {
    if (activeMedia === media) {
      media.reconnecting = false;
      textStatus(ui.callStatus, "Call audio recovered.");
      adjustAudioBitrate(media, room.localParticipant.connectionQuality);
      void heartbeat(media, call).catch(() => {});
    }
  });
  room.on(liveKit.RoomEvent.AudioPlaybackStatusChanged, () => {
    if (activeMedia === media && !room.canPlaybackAudio) textStatus(ui.callStatus, "Select Enable ringing and audio to hear the call.");
  });
  room.on(liveKit.RoomEvent.Disconnected, () => {
    if (activeMedia !== media) return;
    disconnectMedia();
    textStatus(ui.callStatus, "Audio disconnected. Checking whether the call is still active.");
    refreshCallsSoon();
  });

  try {
    // Accept starts both leases, and direct-media verifies both leases and membership.
    // The first periodic renewal is sufficient, so joining needs no separate heartbeat request.
    const credentials = await request("/api/direct-media", { id: call.id });
    media.setup.credentials = performance.now() - media.setupStarted;
    media.setup.credentialTiming = credentials.timing;
    if (activeMedia !== media || profile !== owner) return;
    if (!microphoneAllowed(call.id)) {
      disconnectMedia();
      return;
    }
    if (Number.isFinite(credentials.testRemainingMs)) {
      // Stop the client even if the next heartbeat is delayed. The provider is
      // also independently supervised during the bounded test window.
      media.testDeadlineTimer = setTimeout(() => {
        if (activeMedia !== media) return;
        clearMicrophoneConsent(call.id);
        disconnectMedia();
        textStatus(ui.callStatus, "Isolated voice test window ended.");
        void callAction({ id: call.id, action: "end" });
      }, Math.max(0, credentials.testRemainingMs - 2000));
      if (credentials.testRemainingMs <= 2000) { disconnectMedia(); return; }
    }
    media.roomStarted = performance.now();
    const joined = room.connect(credentials.url, credentials.token).then(() => {
      media.setup.room = performance.now() - media.roomStarted;
    });
    const microphone = liveKit.createLocalAudioTrack(room.options.audioCaptureDefaults).then(track => {
      media.setup.microphone = performance.now() - media.roomStarted;
      if (activeMedia !== media || profile !== owner || !microphoneAllowed(call.id)) {
        track.stop();
        return null;
      }
      media.pendingMicrophone = track;
      return track;
    });
    const [, track] = await Promise.all([joined, microphone]);
    if (!track || activeMedia !== media || profile !== owner || !microphoneAllowed(call.id)) {
      if (activeMedia === media) disconnectMedia();
      return;
    }
    const publishStarted = performance.now();
    const publication = await room.localParticipant.publishTrack(track, { source: liveKit.Track.Source.Microphone });
    media.setup.publish = performance.now() - publishStarted;
    if (activeMedia !== media) return;
    media.pendingMicrophone = null;
    media.publication = publication;
    startDiagnostics(media);
    media.heartbeat = setInterval(() => void heartbeat(media, call).catch(() => {}), 30_000);
    await room.startAudio().catch(() => {});
    if (activeMedia !== media) return;
    callRetries = null;
    media.adaptationReady = true;
    adjustAudioBitrate(media, room.localParticipant.connectionQuality);
    ui["mute-call"].disabled = false;
    textStatus(ui.callStatus, room.canPlaybackAudio ? "Voice connected." : "Select Enable ringing and audio to hear the call.");
    if (call.mode === "multilingual") void connectTranslation(media, call, publication?.track?.mediaStreamTrack);
  } catch (error) {
    if (activeMedia !== media) return;
    disconnectMedia();
    const requiresPermission = ["NotAllowedError", "PermissionDeniedError", "SecurityError"].includes(error.name);
    if (requiresPermission) {
      clearMicrophoneConsent(call.id);
      callListSignature = undefined;
      renderCalls();
      textStatus(ui.callStatus, "Microphone access was denied. Allow access in your browser, then select Resume call.", true);
      return;
    }
    retry.failures += 1;
    retry.at = Date.now() + Math.min(30_000, 2000 * (2 ** (retry.failures - 1)));
    callRetries = retry;
    textStatus(ui.callStatus, retry.failures >= 5 ? "Audio recovery paused. Enable ringing and audio to retry." : "Voice connection failed. Retrying…", true);
  }
}

async function refreshCalls() {
  if (!profile || callPollOwner || callActionBusy || !navigator.onLine) return;
  const owner = profile;
  const revision = callActionRevision;
  callPollOwner = owner;
  try {
    const data = await request("/api/direct-calls");
    if (profile !== owner || revision !== callActionRevision) return;
    if (!Array.isArray(data.calls)) throw new Error("Call history is unavailable.");
    callSignalingAvailable = true;
    calls = data.calls;
    closeStaleCalls(owner.userId, calls.filter(call => call.recipient_id === owner.userId
      && call.state === "ringing" && Date.parse(call.expires_at) > Date.now()).map(call => call.id));
    for(const id of ringAcknowledged)if(!calls.some(c=>c.id===id && c.state==='ringing'))ringAcknowledged.delete(id);
    const ids = new Set(calls.filter((call) => activeStates.has(call.state)).map(({ id }) => id));
    for (const id of currentlyConsented) if (!ids.has(id)) clearMicrophoneConsent(id);
    for (const id of ringSeen) if (!ids.has(id)) ringSeen.delete(id);
    renderCalls();
    // Retry transient failures even when the presented call list has not changed.
    for (const call of calls) {
      if (call.state === "ringing" && Date.parse(call.expires_at) > Date.now()) void acknowledgeRing(call);
    }
    syncMedia();
  } catch (error) {
    if (profile === owner && revision === callActionRevision) {
      callSignalingAvailable = false;
      stopRingback();
      textStatus(ui.callStatus, error.message, true);
    }
  } finally {
    if (callPollOwner === owner) callPollOwner = null;
  }
}

function refreshCallsSoon(delay = 0) {
  clearTimeout(callPoll);
  callPoll = setTimeout(async () => {
    await refreshCalls();
    const interval = !navigator.onLine ? 15_000 : calls.some(c=>c.state==="ringing") ? 1000 : document.hidden ? 10_000 : activeMedia ? 4500 : 3000;
    if (profile) refreshCallsSoon(interval);
  }, delay);
}

async function muteCall() {
  const media = activeMedia;
  if (!media) return;
  ui["mute-call"].disabled = true;
  const muted = !media.muted;
  if (muted) media.translation?.setMuted(true);
  try {
    await media.room.localParticipant.setMicrophoneEnabled(!muted);
    if (activeMedia !== media) return;
    media.muted = muted;
    media.translation?.setMuted(muted);
    ui["mute-call"].setAttribute("aria-pressed", String(muted));
    ui["mute-call"].textContent = muted ? "Unmute" : "Mute";
  } catch {
    media.translation?.setMuted(media.muted);
    if (activeMedia === media) textStatus(ui.callStatus, "Microphone state couldn’t be updated.", true);
  } finally {
    if (activeMedia === media) ui["mute-call"].disabled = false;
  }
}

function selectDialNumber(pun) {
  setTabs("Recents");
  ui.pun.value = pun || "";
  setDialPad(true);
  if (!window.matchMedia("(pointer: coarse)").matches) ui.pun.focus({preventScroll:true});
  revealDialPad();
}

function showContactHistory(pun) {
  ui["contact-history-title"].textContent = peerName(pun) + " · Call history";
  const list = ui["contact-history-list"]; list.replaceChildren();
  for (const call of calls.filter(c=>c.peerPun===pun && !activeStates.has(c.state))) {
    list.append(listItem(callDirection(call),[stateLabel[call.state]??call.state,timeDisplay(call.created_at),callDuration(call)].filter(Boolean).join(" · ")));
  }
  if (!list.children.length) list.textContent="No calls in loaded history.";
  ui["contact-history"].hidden=false;
  ui["contact-history"].scrollIntoView({block:"nearest"});
}
ui["close-contact-history"].addEventListener("click",()=>{ui["contact-history"].hidden=true;});
function updateDialNumberActions() {
  const visible = selectedTab === "Recents" && dialPadOpen && Boolean(ui.pun.value.trim());
  ui["dial-number-actions"].hidden = !visible;
  ui.dashboard.classList.toggle("dial-number-entered", visible);
  ui["dial-add-existing"].disabled = !contactList.length;
  ui["dial-send-message"].disabled = contactMessageBusy;
  if (!visible) textStatus(ui["dial-number-action-status"], "");
}

function openContactEditor(mode = "create", raw = "", contact = null) {
  if (!profile || ui["contact-editor"].open) return;
  const known = contactList.find(item => item.pun === raw.trim());
  // Never silently replace an existing number. Offer explicit edit mode.
  if (mode === "create" && known) { mode = "edit"; contact = known; }
  if (mode === "existing" && !contactList.length) return;
  ++contactEditorRevision;
  contactEditorMode = mode;
  ui["contact-form"].reset();
  textStatus(ui["contact-editor-status"], "");
  ui["contact-editor-title"].textContent = mode === "edit" ? "Edit Contact" :
    mode === "existing" ? "Add to Existing Contact" : "Create New Contact";
  ui["contact-existing-picker"].hidden = mode !== "existing";
  ui["contact-name-fields"].hidden = mode === "existing";
  ui["contact-label"].required = mode !== "existing";
  ui["contact-existing"].required = mode === "existing";
  ui["contact-existing"].replaceChildren(new Option("Select contact", ""));
  if (mode === "existing") {
    for (const item of contactList) {
      ui["contact-existing"].append(new Option(item.name + " · " + item.pun, item.pun));
    }
  }
  const [first, last] = contactNameParts(contact?.name);
  ui["contact-label"].value = first;
  ui["contact-last-name"].value = last;
  ui["contact-pun"].value = contact?.pun ?? raw;
  ui["contact-pun"].readOnly = mode === "edit";
  ui["contact-save"].disabled = false;
  ui["contact-cancel"].disabled = false;
  ui["contact-editor"].showModal();
  if (mode === "existing") ui["contact-existing"].focus();
  else ui["contact-label"].focus();
}

async function openDialMessage() {
  if (!profile || contactMessageBusy || !ui.pun.value.trim()) return;
  const owner = profile, raw = ui.pun.value.trim();
  contactMessageBusy = true;
  updateDialNumberActions();
  textStatus(ui["dial-number-action-status"], "Checking PCGH number…");
  try {
    const known = contactList.find(item => item.pun === raw);
    const { pun } = known ?? await request("/api/identity", { action: "lookup", pun: raw });
    if (profile !== owner || ui.pun.value.trim() !== raw || !dialPadOpen) return;
    if (!/^[1-9][0-9]{9}$/.test(pun ?? "")) throw new Error("This PCGH number could not be verified.");
    setTabs("Messages");
    selectChat(pun);
    ui.messageBody.focus();
  } catch (error) {
    if (profile === owner && ui.pun.value.trim() === raw) textStatus(ui["dial-number-action-status"], error.message, true);
  } finally {
    if (profile === owner) {
      contactMessageBusy = false;
      updateDialNumberActions();
    }
  }
}

function renderContacts() {
  updateDialNumberActions();
  ui["contact-list"].replaceChildren();
  if (!contactList.length) {
    const empty = document.createElement("p");
    empty.className = "status";
    empty.textContent = "No contacts yet.";
    ui["contact-list"].append(empty);
  }
  const search = ui["contact-search"].value.trim().toLowerCase();
  for (const { name, pun } of contactList.filter(c => !search || c.name.toLowerCase().includes(search) || c.pun.includes(search))) {
    ui["contact-list"].append(listItem(name, pun, [
      button("Dial", () => selectDialNumber(pun)),
      button("Message", () => { setTabs("Messages"); selectChat(pun); ui.messageBody.focus(); }),
      button("History", () => showContactHistory(pun)),
      button("Edit", () => openContactEditor("edit", pun, {name,pun})),
      button("Remove", () => {
        contactList = contactList.filter((contact) => contact.pun !== pun);
        const saved = saveContacts();
        textStatus(ui["contacts-status"], saved ? "Contact removed." : "Removed for this session. Browser storage is unavailable.");
        renderContacts();
        renderCalls();
      }),
    ]));
  }
}

async function addContact(event) {
  event.preventDefault();
  if (!profile || ui["contact-save"].disabled) return;
  const owner = profile, revision = contactEditorRevision, mode = contactEditorMode;
  const raw = ui["contact-pun"].value.trim();
  const previous = mode === "existing"
    ? contactList.find(item => item.pun === ui["contact-existing"].value) : null;
  const name = mode === "existing" ? previous?.name :
    contactDisplayName(ui["contact-label"].value, ui["contact-last-name"].value);
  if (!name || name.length > 60) {
    textStatus(ui["contact-editor-status"], name ? "Use a contact name of 60 characters or fewer." :
      mode === "existing" ? "Choose a contact first." : "Enter a contact name.", true);
    return;
  }
  ui["contact-save"].disabled = true;
  ui["contact-cancel"].disabled = true;
  textStatus(ui["contact-editor-status"], "Verifying PCGH number…");
  try {
    const existing = contactList.find(({pun}) => pun === raw);
    const { pun } = existing ?? await request("/api/identity", {action:"lookup", pun:raw});
    if (profile !== owner || revision !== contactEditorRevision) return;
    contactList = applyContactSave(contactList, {mode, pun, name, originalPun:raw});
    const saved = saveContacts();
    ui["contact-editor"].close();
    ui["contact-form"].reset();
    ui["contact-search"].value = "";
    setTabs("Contacts");
    textStatus(ui["contacts-status"], saved ? "Contact saved." : "Contact saved for this session. Browser storage is unavailable.");
    renderContacts();
    renderCalls();
    renderMessages();
  } catch (error) {
    if (profile === owner && revision === contactEditorRevision) textStatus(ui["contact-editor-status"], error.message, true);
  } finally {
    if (revision === contactEditorRevision) {
      ui["contact-save"].disabled = false;
      ui["contact-cancel"].disabled = false;
    }
  }
}

function updateMessageBadge() {
  const tab = document.querySelector('[data-tab="Messages"]');
  const count = messageState.unseen.size;
  let badge = tab.querySelector("[data-message-count]");
  if (!badge) {
    badge = document.createElement("span");
    badge.dataset.messageCount = "";
    badge.className = "message-count";
    tab.append(badge);
  }
  badge.hidden = !count;
  badge.textContent = String(count);
  badge.setAttribute("aria-label", count + " unread messages");
}
function clearMessageAlerts() {
  messageState.unseen.clear();
  if (profile) localStorage.setItem("voicebridge-message-seen:" + profile.userId, String(Date.now()));
  ui["message-alert"].hidden = true;
  updateMessageBadge();
}
function alertMessages(items) {
  if (!profile) return;
  if (selectedTab === "Messages" && !document.hidden) return;
  for (const item of items) messageState.unseen.add(item.id);
  updateMessageBadge();
  ui["message-alert-text"].textContent = messageState.unseen.size + " new message(s)";
  ui["message-alert"].hidden = false;
  if (audioContext?.state === "running") {
    try {
      const tone=audioContext.createOscillator(), gain=audioContext.createGain();
      tone.frequency.value=740; gain.gain.value=0.045;
      tone.connect(gain).connect(audioContext.destination);
      tone.start(); tone.stop(audioContext.currentTime+0.18);
    } catch {}
  }
}
ui["open-message-alert"].addEventListener("click", () => setTabs("Messages"));
document.addEventListener("visibilitychange",()=>{if(!document.hidden){if(selectedTab==="Messages")clearMessageAlerts();void refreshMessages();}});
const pushInputs = [...document.querySelectorAll("[data-push-pref]")];
const pushPrefsKey = owner => "voicebridge-push-preferences:" + owner;
let pushKey, pushBusy = false;
const notificationParams = new URLSearchParams(location.hash.slice(1));
let pendingNotification = notificationParams.has("kind") ? Object.fromEntries(notificationParams) : null;
if (pendingNotification) history.replaceState(null, "", location.pathname + location.search);

function pushPreferences(owner) {
  try { return { ...pushDefaults, ...JSON.parse(localStorage.getItem(pushPrefsKey(owner)) || "{}") }; }
  catch { return { ...pushDefaults }; }
}

function renderPushSettings(message = "", failed = false) {
  const enabled = profile && deviceOwner() === profile.userId;
  ui["push-enable"].disabled = !pushKey || pushBusy || Notification.permission === "denied";
  ui["push-enable"].textContent = enabled ? "Save notification settings" : "Enable background notifications";
  ui["push-disable"].disabled = !enabled || pushBusy;
  ui["enable-notifications"].hidden = !pushKey || enabled || Notification.permission === "denied";
  textStatus(ui["push-status"], message || (enabled ? "Background notifications are enabled on this device." : ""), failed);
}

function pushRequestFor(owner) {
  return (path, body) => {
    if (profile !== owner || authBusy) throw new Error("Sign in again to manage notifications.");
    return request(path, body);
  };
}

async function loadPushSettings() {
  const owner = profile;
  if (!owner) return;
  const prefs = pushPreferences(owner.userId);
  for (const input of pushInputs) input.checked = prefs[input.dataset.pushPref] === true;
  pushKey = null;
  renderPushSettings();
  if (!pushSupported()) {
    return renderPushSettings("Background notifications are unavailable here. On iPhone, open VoiceBridge from the Home Screen.");
  }
  if (Notification.permission === "denied") return renderPushSettings("Notifications are blocked in browser settings.");
  try {
    const { publicKey } = await request("/api/push");
    if (profile !== owner) return;
    pushKey = publicKey;
    renderPushSettings(publicKey ? "" : "Background notifications are unavailable on this deployment.");
    if (publicKey && deviceOwner() === owner.userId && Notification.permission === "granted") {
      await saveDevice(owner.userId, publicKey, prefs, pushRequestFor(owner));
    }
  } catch (error) {
    if (profile === owner && error.status !== 429) renderPushSettings("Notification registration could not be renewed.", true);
  }
}

async function enablePush() {
  const owner = profile;
  if (!owner || !pushKey || pushBusy || !pushSupported() || Notification.permission === "denied") return;
  pushBusy = true;
  try {
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (profile !== owner) return;
    if (permission !== "granted") {
      const message = "Notifications are off. You can change this in browser settings.";
      textStatus(ui["setup-status"], message);
      return renderPushSettings(message);
    }
    const prefs = Object.fromEntries(pushInputs.map(input => [input.dataset.pushPref, input.checked]));
    await saveDevice(owner.userId, pushKey, prefs, pushRequestFor(owner));
    localStorage.setItem(pushPrefsKey(owner.userId), JSON.stringify(prefs));
    textStatus(ui["setup-status"], "Background notifications enabled.");
    renderPushSettings();
  } catch (error) {
    if (profile === owner) {
      textStatus(ui["setup-status"], error.message, true);
      renderPushSettings(error.message, true);
    }
  } finally {
    pushBusy = false;
    if (profile === owner) {
      ui["push-enable"].disabled = !pushKey || Notification.permission === "denied";
      ui["push-disable"].disabled = deviceOwner() !== owner.userId;
    }
  }
}

ui["push-enable"].addEventListener("click", () => void enablePush());
ui["enable-notifications"].addEventListener("click", () => void enablePush());
ui["push-disable"].addEventListener("click", async () => {
  const owner = profile;
  if (!owner || pushBusy) return;
  pushBusy = true;
  let error;
  try { await removeDevice(owner.userId, request); }
  catch (failure) { error = failure; }
  finally { pushBusy = false; }
  if (profile === owner) renderPushSettings(error?.message || "Background notifications disabled on this device.", !!error);
});

async function openNotification() {
  const owner = profile;
  if (!owner || !pendingNotification) return;
  const intent = pendingNotification;
  pendingNotification = null;
  textStatus(ui["push-open-status"], "");
  if (intent.owner !== owner.userId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(intent.id)) return;
  if (intent.kind === "message" && /^[1-9]\d{9}$/.test(intent.pun)) {
    setTabs("Messages");
    selectChat(intent.pun);
    void refreshMessages();
    return;
  }
  if (intent.kind === "missed") {
    setTabs("Recents");
    refreshCallsSoon();
    return;
  }
  if (intent.kind !== "call") return;
  try {
    const data = await request("/api/direct-calls");
    if (profile !== owner) return;
    const incoming = data.calls.find(call => call.id === intent.id && call.recipient_id === owner.userId
      && call.state === "ringing" && Date.parse(call.expires_at) > Date.now());
    if (!incoming) {
      textStatus(ui["push-open-status"], "This incoming call is no longer available.");
      refreshCallsSoon();
      return;
    }
    if (intent.action === "decline") {
      await callAction({ id: incoming.id, action: "decline" });
      return;
    }
    await refreshCalls();
    if (profile !== owner) return;
    if (screenCallId === incoming.id) {
      screenMinimized = false;
      updateCallScreen();
    }
    if (intent.action === "accept") {
      textStatus(ui.callStatus, "Select Accept to connect your microphone.");
      ui.callList.querySelector("[data-incoming] button")?.focus();
    }
  } catch {
    if (profile === owner) textStatus(ui["push-open-status"], "Could not check this incoming call. Reconnect and try again.", true);
  }
}

navigator.serviceWorker?.addEventListener("message", event => {
  if (event.data?.type === "voicebridge-notification") {
    pendingNotification = event.data.entry;
    void openNotification();
  } else if (event.data?.type === "voicebridge-renew-notifications") {
    void loadPushSettings();
  }
});

function createMessageState() {
  return { items: new Map(), nextCursor: null, loaded: false, busy: false, pending: new Map(), unseen: new Set(), peer: null, drafts: new Map() };
}

function selectChat(pun) {
  if (messageState.peer !== pun) {
    if (messageState.peer) messageState.drafts.set(messageState.peer, ui.messageBody.value);
    messageState.peer = pun;
    ui.messageBody.value = messageState.drafts.get(pun) ?? "";
    textStatus(ui.messageStatus, "");
  }
  renderMessages();
  if (pun) ui["chat-name"].focus();
  else ui.messagePun.focus();
}

ui["chat-back"].addEventListener("click", () => selectChat(null));
ui["new-chat"].addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = messageState;
  const submit = event.currentTarget.querySelector("button");
  if (!profile || submit.disabled) return;
  submit.disabled = true;
  try {
    const { pun } = await request("/api/identity", { action: "lookup", pun: ui.messagePun.value.trim() });
    if (messageState !== current) return;
    ui.messagePun.value = "";
    selectChat(pun);
    ui.messageBody.focus();
  } catch (error) {
    if (messageState === current) textStatus(ui.messageStatus, error.message, true);
  } finally {
    if (messageState === current) submit.disabled = false;
  }
});

function renderMessages() {
  const byPeer = new Map();
  const chosen = messageState.peer;
  const sorted = [...messageState.items.values()].sort((first, second) => Date.parse(second.created_at) - Date.parse(first.created_at));
  for (const item of sorted) {
    if (!item.peerPun) continue;
    if (!byPeer.has(item.peerPun)) byPeer.set(item.peerPun, []);
    byPeer.get(item.peerPun).push(item);
  }
  if (chosen && !byPeer.has(chosen)) byPeer.set(chosen, []);

  const peers = ui["chat-peers"];
  const focused = peers.contains(document.activeElement) ? document.activeElement.dataset.peer : null;
  peers.replaceChildren();
  for (const [pun, notes] of byPeer) {
    const entry = button("", () => selectChat(pun));
    entry.className = "chat-peer";
    entry.dataset.peer = pun;
    if (pun === chosen) entry.setAttribute("aria-current", "true");
    const name = document.createElement("strong");
    name.textContent = peerName(pun);
    const preview = document.createElement("small");
    const latest = notes[0];
    preview.textContent = latest ? (latest.direction === "outgoing" ? "You: " : "") + latest.body : "New conversation";
    entry.append(name, preview);
    peers.append(entry);
    if (pun === focused) entry.focus({ preventScroll: true });
  }

  ui.messagePanel.classList.toggle("chat-open", !!chosen);
  ui["chat-placeholder"].hidden = !!chosen;
  ui["chat-thread"].hidden = !chosen;
  ui["chat-name"].textContent = chosen ? peerName(chosen) : "";
  ui["chat-number"].textContent = chosen && peerName(chosen) !== chosen ? chosen : "";
  const history = ui.messageList;
  const changedPeer = history.dataset.peer !== (chosen ?? "");
  const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 32;
  history.dataset.peer = chosen ?? "";
  history.replaceChildren();
  for (const note of [...(byPeer.get(chosen) ?? [])].reverse()) {
    const item = document.createElement("article");
    item.className = "chat-bubble";
    item.dataset.direction = note.direction;
    const body = document.createElement("p");
    body.dataset.messageBody = "";
    body.textContent = note.body;
    const stamp = document.createElement("time");
    stamp.dateTime = note.created_at;
    stamp.textContent = timeDisplay(note.created_at);
    stamp.setAttribute("aria-label", (note.direction === "incoming" ? "Received " : "Sent ") + stamp.textContent);
    item.append(body, stamp);
    history.append(item);
  }
  if (changedPeer || atBottom) history.scrollTop = history.scrollHeight;
  ui["older-messages"].hidden = !messageState.nextCursor;
}

async function refreshMessages(older = false) {
  if (!profile || messageState.busy || !navigator.onLine) return;
  if (older && !messageState.nextCursor) return;
  const current = messageState;
  current.busy = true;
  ui["older-messages"].disabled = true;
  try {
    const url = new URL("/api/messages", location.origin);
    if (older) url.searchParams.set("before", current.nextCursor);
    const { messages, nextCursor } = await request(url);
    if (messageState !== current) return;
    const fresh = [];
    const seen = Number(localStorage.getItem("voicebridge-message-seen:" + profile.userId) ?? 0);
    for (const item of messages) {
      if (typeof item.id !== "string") continue;
      if (!older && !current.items.has(item.id) && item.direction === "incoming"
        && (current.loaded || Date.parse(item.created_at) > seen)) fresh.push(item);
      current.items.set(item.id, item);
    }
    if (fresh.length) alertMessages(fresh);
    if (older || !current.loaded || current.items.size <= messages.length) current.nextCursor = nextCursor;
    current.loaded = true;
    renderMessages();
  } catch (error) {
    if (messageState === current) textStatus(ui.messageStatus, ["TimeoutError","AbortError","TypeError"].includes(error.name) ? "Connection interrupted. Try again; your draft is preserved." : error.message, true);
  } finally {
    current.busy = false;
    ui["older-messages"].disabled = false;
  }
}

async function sendMessage(event) {
  event.preventDefault();
  if (!profile || !messageState.peer) return;
  const submit = ui.messageForm.querySelector("[type=submit]");
  if (submit.disabled) return;
  if (!navigator.onLine) {
    textStatus(ui.messageStatus, "You’re offline. Your draft is ready to send when you reconnect.", true);
    return;
  }
  const current = messageState;
  const pun = current.peer;
  const body = ui.messageBody.value.trim();
  if (!body) {
    textStatus(ui.messageStatus, "Write a message before sending.", true);
    return;
  }
  const key = JSON.stringify([pun, body]);
  const idempotencyKey = current.pending.get(key) ?? crypto.randomUUID();
  current.pending.set(key, idempotencyKey);
  if (current.pending.size > 12) current.pending.delete(current.pending.keys().next().value);
  submit.disabled = true;
  try {
    let result;
    try { result = await request("/api/messages", { pun, body, idempotencyKey }); }
    catch (error) {
      if (!["TimeoutError","AbortError","TypeError"].includes(error.name) || messageState !== current || !navigator.onLine) throw error;
      textStatus(ui.messageStatus, "Connection interrupted. Retrying…");
      result = await request("/api/messages", { pun, body, idempotencyKey });
    }
    const { message } = result;
    if (messageState !== current) return;
    current.pending.delete(key);
    if (message?.id) current.items.set(message.id, message);
    if (current.peer === pun && ui.messageBody.value.trim() === body) ui.messageBody.value = "";
    if (current.drafts.get(pun)?.trim() === body) current.drafts.delete(pun);
    renderMessages();
    if (current.peer === pun) textStatus(ui.messageStatus, "Message sent.");
    void refreshMessages();
  } catch (error) {
    if (messageState === current) textStatus(ui.messageStatus, ["TimeoutError","AbortError","TypeError"].includes(error.name) ? "Connection interrupted. Your draft is preserved; try again." : error.message, true);
  } finally {
    if (messageState === current) submit.disabled = false;
  }
}

async function refreshVerification() {
  const owner = profile;
  if (!owner || selectedTab !== "Identity" || verificationPoll || !navigator.onLine) return;
  verificationPoll = owner;
  try {
    const { challenges } = await request("/api/verification");
    if (profile !== owner || selectedTab !== "Identity") return;
    ui["verification-panel"].hidden = false;
    ui["verification-list"].replaceChildren();
    for (const challenge of challenges) {
      if (Date.parse(challenge.expiresAt) > Date.now()) {
        const item = listItem(challenge.code, `${challenge.purpose} · Expires ${timeDisplay(challenge.expiresAt)}`);
        ui["verification-list"].append(item);
      }
    }
    textStatus(ui["verification-status"], ui["verification-list"].children.length ? "" : "No active verification codes.");
  } catch (error) {
    if (profile === owner && [404, 503].includes(error.status)) {
      ui["verification-panel"].hidden = true;
      ui["verification-list"].replaceChildren();
    }
  } finally {
    if (verificationPoll === owner) verificationPoll = null;
  }
}

function setTabs(tab) {
  selectedTab = tab;
  ui["recents-identity"].hidden = tab !== "Recents";
  if (tab !== "Recents") dialPadOpen = false;
  setDialPad(dialPadOpen);
  for (const control of document.querySelectorAll("[data-tab]")) {
    const selected = control.dataset.tab === tab;
    control.setAttribute("aria-pressed", String(selected));
    tabPanels[control.dataset.tab].hidden = !selected;
  }
  if (tab === "Messages") { if (!document.hidden) clearMessageAlerts(); void refreshMessages(); }
  if (tab === "Identity") void refreshVerification();
  else ui["verification-list"].replaceChildren();
}

ui.account.addEventListener("submit", (event) => {
  event.preventDefault();
  void signInOrRegister(false);
});
ui.register.addEventListener("click", () => void signInOrRegister(true));
ui["forgot-password"].addEventListener("click", () => void sendRecovery());
ui["reset-password-form"].addEventListener("submit", (event) => void completeRecovery(event));
ui["cancel-recovery"].addEventListener("click", () => {
  hideRecovery();
  void signOut();
});
ui.logout.addEventListener("click", () => void signOut());
ui["copy-pun"].addEventListener("click", async () => {
  if (!profile) return;
  try {
    await navigator.clipboard.writeText(profile.pun);
    textStatus(ui["identity-status"], "PCGH number copied.");
  } catch {
    textStatus(ui["identity-status"], "Select the PCGH number to copy it.", true);
  }
});
ui["share-pun"].addEventListener("click", async () => {
  try {
    await navigator.share({ title: "VoiceBridge", text: `My PCGH number is ${profile.pun}.` });
  } catch (error) {
    if (error.name !== "AbortError") textStatus(ui["identity-status"], "Sharing is unavailable on this device.", true);
  }
});

document.querySelectorAll("[data-digit]").forEach((control) => control.addEventListener("click", () => {
  if (ui.pun.value.length < ui.pun.maxLength) ui.pun.value += control.dataset.digit;
  textStatus(ui["dial-number-action-status"], "");
  updateDialNumberActions();
}));
ui.backspace.addEventListener("click", () => {
  ui.pun.value = ui.pun.value.slice(0, -1);
  textStatus(ui["dial-number-action-status"], "");
  updateDialNumberActions();
});
ui.clear.addEventListener("click", () => {
  ui.pun.value = "";
  textStatus(ui.status, "");
  updateDialNumberActions();
});
function openTranslationSetup(action, peer) {
  if (!callingReady) {
    if (!ui["calling-setup"].open) ui["calling-setup"].showModal();
    return;
  }
  pendingTranslatedCall = action;
  ui["translation-peer"].textContent = peer;
  ui["translation-source"].value = ui["source-language"].value;
  ui["translation-target"].value = ui["target-language"].value;
  ui["translation-confirm"].textContent = action.action === "accept"
    ? "Accept translated call" : "Start translated call";
  if (!ui["translation-setup"].open) ui["translation-setup"].showModal();
}

ui["translated-call"].addEventListener("click", () => {
  if (!ui.pun.reportValidity()) return;
  const pun = ui.pun.value.trim();
  openTranslationSetup({ action: "dial", pun, mode: "multilingual" }, peerName(pun));
});
ui["translation-cancel"].addEventListener("click", () => ui["translation-setup"].close());
ui["translation-setup-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  const action = pendingTranslatedCall;
  pendingTranslatedCall = undefined;
  ui["translation-setup"].close();
  if (!action || !profile || callActionBusy) return;
  if (action.action === "accept" && !calls.some(call => call.id === action.id && call.state === "ringing")) {
    textStatus(ui.callStatus, "This incoming call is no longer available.", true);
    return;
  }
  ui["source-language"].value = ui["translation-source"].value;
  ui["target-language"].value = ui["translation-target"].value;
  void callAction(action);
});
ui.dialer.addEventListener("submit", (event) => {
  event.preventDefault();
  void callAction({ action: "dial", pun: ui.pun.value, mode: "normal" });
});
ui["source-language"].addEventListener("change", () => activeMedia?.translation?.update(speechSettings()));
ui["target-language"].addEventListener("change", () => activeMedia?.translation?.update(speechSettings()));
ui["playback-mode"].addEventListener("change", () => activeMedia?.translation?.setPlayback(ui["playback-mode"].value));
ui["mute-call"].addEventListener("click", () => void muteCall());
ui["hang-up"].addEventListener("click", () => {
  const active = currentCall();
  if (active) void callAction({ id: active.id, action: "end" });
});
ui["calling-setup"].addEventListener("cancel", event => event.preventDefault());
const connectivityCheck = document.getElementById("check-connectivity");
const connectivityStatus = document.getElementById("connectivity-check-status");
connectivityCheck.addEventListener("click", async () => {
  const owner = profile;
  if (!owner) return;
  connectivityCheck.disabled = true;
  textStatus(connectivityStatus, "Checking your VoiceBridge identity…");
  try {
    const result = await request("/api/v3/connectivity");
    if (profile !== owner) return;
    if (result.pun !== owner.pun || result.simulation !== true || result.eligible !== false
        || result.reason !== "NO_VERIFIED_CONNECTIVITY_EVIDENCE") {
      throw new Error("The connectivity check could not verify your VoiceBridge identity.");
    }
    textStatus(connectivityStatus, "NetBridge recognized your PCGH number. Your data balance is unknown. Assistance needs verified connectivity evidence.");
  } catch (error) {
    if (profile === owner) textStatus(connectivityStatus, error.message, true);
  } finally {
    connectivityCheck.disabled = false;
  }
});
const simulationRecordForm = document.getElementById("simulation-record-form");
const simulationRecordId = document.getElementById("simulation-record-id");
const simulationRecordStatus = document.getElementById("simulation-record-status");
simulationRecordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const owner = profile;
  if (!owner) return;
  const button = simulationRecordForm.querySelector("button");
  button.disabled = true;
  textStatus(simulationRecordStatus, "Looking up the simulation record…");
  try {
    const result = await request("/api/v3/connectivity?order=" + encodeURIComponent(simulationRecordId.value.trim()));
    if (profile !== owner) return;
    if (result.simulation !== true || !result.record) throw new Error("Simulation record unavailable.");
    textStatus(simulationRecordStatus, "Simulation record found. Status: " + result.record.state + ".");
  } catch (error) {
    if (profile === owner) textStatus(simulationRecordStatus, error.message, true);
  } finally {
    button.disabled = false;
  }
});
ui["setup-logout"].addEventListener("click", () => void signOut());
ui["recent-toggle"].addEventListener("click", () => { showAllRecent = !showAllRecent; renderRecentCalls(); });
ui["dial-shortcut"].addEventListener("click", () => {
  setDialPad(!dialPadOpen);
  if (dialPadOpen) revealDialPad();
});
ui["recent-search-toggle"].addEventListener("click", () => {
  const show = ui["recent-search-box"].hidden;
  ui["recent-search-box"].hidden = !show;
  ui["recent-search-toggle"].setAttribute("aria-expanded", String(show));
  if (show) ui["recent-search"].focus();
  else { ui["recent-search"].value = ""; renderRecentCalls(); }
});
ui["recent-search"].addEventListener("input", () => { showAllRecent = false; renderRecentCalls(); });
document.querySelectorAll("[data-recent-filter]").forEach(control => control.addEventListener("click", () => {
  recentFilter = control.dataset.recentFilter;
  showAllRecent = false;
  updateRecentFilters();
  renderRecentCalls();
}));
ui["recent-detail-close"].addEventListener("click", () => ui["recent-detail"].close());
ui["recent-detail"].addEventListener("close", () => { recentDetailPun = null; });
ui["recent-detail-dial"].addEventListener("click", () => {
  const pun = recentDetailPun;
  ui["recent-detail"].close();
  if (pun) selectDialNumber(pun);
});
ui.enableAudio.addEventListener("click", async () => {
  const owner = profile;
  if (!owner) return;
  ui.enableAudio.disabled = true;
  textStatus(ui["setup-status"], "Waiting for microphone permission. Check your browser prompt.");
  let timer;
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      textStatus(ui["setup-status"], "Microphone access is unavailable in this browser.", true);
      return;
    }
    // Sound unlock can wait on the browser. Microphone setup must not wait on it.
    void enableAudio({ quiet: true });
    const microphone = navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
      stream.getTracks().forEach(track => track.stop());
      return true;
    });
    const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve(false), 20000); });
    const allowed = await Promise.race([microphone, timedOut]);
    if (profile !== owner) return;
    if (!allowed) {
      textStatus(ui["setup-status"], "Respond to the microphone prompt, then select Enable calling again.", true);
      return;
    }
    callingReady = true;
    warmVoiceConnection();
    textStatus(ui["setup-status"], "");
    ui["calling-setup"].close();
    callListSignature = undefined;
    renderCalls();
  } catch (error) {
    if (profile !== owner) return;
    const message = error.name === "NotAllowedError"
      ? "Allow microphone access in your browser's site settings, then try again."
      : "Check that your microphone is connected and available, then try again.";
    textStatus(ui["setup-status"], message, true);
  } finally {
    clearTimeout(timer);
    ui.enableAudio.disabled = false;
  }
});
document.querySelectorAll("[data-tab]").forEach((control) => control.addEventListener("click", () => {
  const tab = control.dataset.tab;
  setTabs(tab);
  if (window.matchMedia("(max-width: 660px)").matches) tabPanels[tab].scrollIntoView({ block: "start" });
}));
ui.pun.addEventListener("input", () => { textStatus(ui["dial-number-action-status"], ""); updateDialNumberActions(); });
ui["dial-create-contact"].addEventListener("click", () => openContactEditor("create", ui.pun.value));
ui["dial-add-existing"].addEventListener("click", () => openContactEditor("existing", ui.pun.value));
ui["dial-send-message"].addEventListener("click", () => void openDialMessage());
ui["new-contact"].addEventListener("click", () => openContactEditor());
ui["contact-cancel"].addEventListener("click", () => { if (!ui["contact-save"].disabled) ui["contact-editor"].close(); });
ui["contact-editor"].addEventListener("cancel", event => { if (ui["contact-save"].disabled) event.preventDefault(); });
ui["recent-detail-save"].addEventListener("click", () => { const pun=recentDetailPun; ui["recent-detail"].close(); if (pun) openContactEditor("create",pun); });
ui["contact-search"].addEventListener("input", renderContacts);
ui["contact-form"].addEventListener("submit", (event) => void addContact(event));
ui.messageForm.addEventListener("submit", (event) => void sendMessage(event));
ui["older-messages"].addEventListener("click", () => void refreshMessages(true));
window.addEventListener("online", () => {
  updateNetwork();
  callListSignature = undefined;
  renderCalls();
  refreshCallsSoon();
  void refreshMessages();
});
window.addEventListener("offline", () => {
  mediaWarmup.reset();
  callSignalingAvailable = false;
  updateNetwork();
  callListSignature = undefined;
  renderCalls();
  textStatus(ui.callStatus, "Network unavailable. Waiting to reconnect.");
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && profile) {
    refreshCallsSoon();
    void refreshMessages();
    void refreshVerification();
  }
});
window.addEventListener("pagehide", ()=>{mediaWarmup.reset();stopRingback();disconnectMedia();});

setInterval(() => {
  if (document.hidden) return;
  if (profile && navigator.onLine && !activeMedia) void refreshMessages();
  if (selectedTab === "Identity") void refreshVerification();
}, 7000);

ui["retry-account"].addEventListener("click", async () => {
  const { data } = await auth.getSession();
  if (data.session) await recognizeSession(data.session);
  else textStatus(ui.accountStatus, "Please sign in again.", true);
});
let resendUntil = 0;
ui["resend-confirmation"].addEventListener("click", async () => {
  if (!auth || Date.now() < resendUntil || !ui.email.reportValidity() || !ui.email.value.trim()) return;
  resendUntil = Date.now() + 60000;
  ui["resend-confirmation"].disabled = true;
  try {
    const { error } = await auth.resend({ type: "signup", email: ui.email.value.trim(), options: { emailRedirectTo: accountRedirect() } });
    if (error) throw error;
    textStatus(ui.accountStatus, "If confirmation is needed, a new email will arrive.");
  } catch { textStatus(ui.accountStatus, "Unable to resend right now. Try again later.", true); }
  finally { setTimeout(() => { ui["resend-confirmation"].disabled = false; }, Math.max(0, resendUntil - Date.now())); }
});
updateNetwork();
try {
  const callback = accountCallback();
  ({ auth, config, client } = await loadAuth());
  setAuthControls();
  auth.onAuthStateChange((event, next) => {
    setTimeout(async () => {
      try {
        const { data } = await auth.getSession();
        const local = data.session;
        if (event === "PASSWORD_RECOVERY" && local && next?.user?.id === local.user?.id
          && (callback.recovery || callback.code || callback.tokenHash)) {
          session = local;
          showRecovery();
          clearAccountCallback();
        } else {
          await recognizeSession(local);
        }
      } catch {
        textStatus(ui.accountStatus, "Unable to restore your session. Try signing in again.", true);
      }
    }, 0);
  });
  if (callback.tokenHash && ["signup", "email", "recovery"].includes(callback.type)
    && /^[A-Za-z0-9_-]{24,256}$/.test(callback.tokenHash)) {
    const { data, error } = await auth.verifyOtp({ token_hash: callback.tokenHash, type: callback.type });
    clearAccountCallback();
    if (error) {
      possibleRecovery = false;
      textStatus(ui.accountStatus, "This email link is invalid or expired. Request a new link.", true);
    } else if (callback.recovery && data.session) {
      session = data.session;
      showRecovery();
    }
  } else {
    const { error: initializationError } = await auth.initialize();
    const { data } = await auth.getSession();
    if (callback.error || (callback.recovery && (!callback.code || !data.session || initializationError))) {
      possibleRecovery = false;
      textStatus(ui.accountStatus, "This reset link is invalid or expired. Request a new link in this browser.", true);
    } else if (!data.session && !callback.recovery) {
      textStatus(ui.accountStatus, "");
    }
    if (callback.error || callback.code || callback.recovery) clearAccountCallback();
  }
} catch (error) {
  textStatus(ui.accountStatus, error.message, true);
}
