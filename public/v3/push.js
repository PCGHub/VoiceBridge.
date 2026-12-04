const scope = "/v3/";
export const pushDefaults = { call: true, message: true, missed: true, preview: false, sound: true, vibrate: true };
const ownerKey = "voicebridge-push-device-owner";
const ownerMarker = "/v3/push-device-owner";

async function setWorkerOwner(owner) {
  const cache = await caches.open("voicebridge-push-owner-v1");
  const marker = new URL(ownerMarker, location.origin);
  if (owner) await cache.put(marker, new Response(owner));
  else await cache.delete(marker);
}

export function pushSupported() {
  return Boolean(window.Notification && window.PushManager && navigator.serviceWorker);
}

export function deviceOwner() {
  return localStorage.getItem(ownerKey);
}

async function readyWorker() {
  const registration = await navigator.serviceWorker.register("/v3/sw.js", { scope });
  if (registration.active) return registration;
  // A first visit to /v3 has no controlling worker because scope is /v3/.
  const worker = registration.installing ?? registration.waiting;
  if (worker && worker.state !== "activated") await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Notification setup timed out.")), 8000);
    worker.addEventListener("statechange", () => {
      if (["activated", "redundant"].includes(worker.state)) {
        clearTimeout(timer);
        if (worker.state === "activated") resolve();
        else reject(new Error("Notification setup failed."));
      }
    });
  });
  return registration;
}

export async function saveDevice(owner, publicKey, preferences, request) {
  const registration = await readyWorker();
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && deviceOwner() !== owner) {
    await setWorkerOwner(null);
    await subscription.unsubscribe();
    subscription = null;
  }
  const currentKey = subscription?.options?.applicationServerKey;
  const applicationServerKey = Uint8Array.from(atob(publicKey.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
  if (subscription && currentKey && !new Uint8Array(currentKey).every((value, index) => value === applicationServerKey[index])) {
    await removeDevice(owner, request);
    subscription = null;
  }
  if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  try {
    await request("/api/push", { action: "register", ...subscription.toJSON(), preferences });
    await setWorkerOwner(owner);
    localStorage.setItem(ownerKey, owner);
  } catch (error) {
    if (deviceOwner() !== owner) await subscription.unsubscribe().catch(() => {});
    throw error;
  }
}

export async function removeDevice(owner, request) {
  if (!pushSupported()) return;
  const registration = await navigator.serviceWorker.getRegistration(scope);
  registration?.active?.postMessage({ type: "voicebridge-close", owner });
  if (deviceOwner() !== owner) return;
  const subscription = await registration?.pushManager.getSubscription();
  await setWorkerOwner(null).catch(() => {});
  localStorage.removeItem(ownerKey);
  if (!subscription) return;
  try {
    await request("/api/push", { action: "remove", endpoint: subscription.endpoint });
  } finally {
    const removed = await subscription.unsubscribe().catch(() => false);
    if (!removed && await registration.pushManager.getSubscription()) {
      throw new Error("The browser could not remove this subscription. Revoke its notification permission in browser settings.");
    }
  }
}

export function closeStaleCalls(owner, active) {
  if (!pushSupported() || deviceOwner() !== owner) return;
  void navigator.serviceWorker.getRegistration(scope).then(registration => {
    registration?.active?.postMessage({ type: "voicebridge-calls", owner, active });
  }).catch(() => {});
}
