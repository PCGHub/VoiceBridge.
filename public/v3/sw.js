// One worker for VoiceBridge. Cache only short-lived notification IDs for deduplication.
const dedupCache = "voicebridge-push-dedup-v1";
const pending = new Set();
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function badge() {
  const count = (await self.registration.getNotifications()).length;
  if (count) await self.navigator.setAppBadge?.(count);
  else await self.navigator.clearAppBadge?.();
}

self.addEventListener("push", event => {
  event.waitUntil((async () => {
    let data;
    try { data = event.data?.json(); } catch { return; }
    if (!["call", "message", "missed"].includes(data?.kind) || !uuid.test(data.id) || !uuid.test(data.owner)) return;
    const expires = Date.parse(data.expiresAt);
    if (!Number.isFinite(expires) || expires <= Date.now()) return;
    const ownership = await caches.open("voicebridge-push-owner-v1");
    const marker = await ownership.match(new URL("/v3/push-device-owner", self.location.origin));
    if (!marker || await marker.text() !== data.owner) return;
    const tag = data.kind + ":" + data.id;
    if (pending.has(tag)) return;
    pending.add(tag);
    try {
      const cache = await caches.open(dedupCache);
      const entry = new URL("/v3/push-dedup/" + tag + "?until=" + expires, self.location.origin).href;
      if (await cache.match(entry)) return;
      const pun = /^[1-9]\d{9}$/.test(data.pun) ? data.pun : null;
      const sender = pun ? "PCGH " + pun : "VoiceBridge contact";
      if (data.kind === "missed") {
        for (const notification of await self.registration.getNotifications({ tag: "call:" + data.id })) notification.close();
      }
      const title = data.kind === "call" ? "Incoming call" : data.kind === "missed" ? "Missed call" : "New message";
      const preview = typeof data.preview === "string" ? data.preview.slice(0, 100) : "";
      await self.registration.showNotification(title + " · " + sender, {
        body: data.kind === "message" && preview ? preview : "Open PCGH VoiceBridge.",
        tag, icon: "/v3/icon.svg", silent: !data.sound && !data.vibrate,
        ...(data.vibrate && { vibrate: [180, 100, 180] }),
        ...(data.kind === "call" && { actions: [{ action: "accept", title: "Accept" }, { action: "decline", title: "Decline" }] }),
        data: { id: data.id, owner: data.owner, kind: data.kind, pun, expires },
      });
      await cache.put(entry, new Response(""));
      const keys = await cache.keys();
      await Promise.all(keys.filter((key, index) => index < keys.length - 500
        || Number(new URL(key.url).searchParams.get("until")) <= Date.now()).map(key => cache.delete(key)));
      await badge().catch(() => {});
    } finally {
      pending.delete(tag);
    }
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const { data } = event.notification;
    if (!uuid.test(data?.id) || !uuid.test(data.owner) || !["call", "missed", "message"].includes(data.kind)) return;
    const action = ["accept", "decline"].includes(event.action) ? event.action : "open";
    const entry = { ...data, action };
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => {
      const url = new URL(client.url);
      return url.origin === self.location.origin && /^\/v3\/?$/.test(url.pathname);
    });
    if (existing) {
      await existing.focus();
      existing.postMessage({ type: "voicebridge-notification", entry });
    } else {
      const url = new URL("/v3/", self.location.origin);
      url.hash = new URLSearchParams(Object.entries(entry).filter(([, value]) => value != null));
      await self.clients.openWindow(url.href);
    }
    await badge().catch(() => {});
  })());
});

self.addEventListener("message", event => {
  const url = new URL(event.source?.url ?? self.location.origin);
  if (url.origin !== self.location.origin || !/^\/v3\/?$/.test(url.pathname)) return;
  const { owner, type } = event.data ?? {};
  if (!uuid.test(owner) || !["voicebridge-close", "voicebridge-calls"].includes(type)) return;
  const active = new Set((Array.isArray(event.data.active) ? event.data.active : []).filter(id => uuid.test(id)));
  event.waitUntil((async () => {
    for (const note of await self.registration.getNotifications()) {
      if (note.data?.owner !== owner) continue;
      if (type === "voicebridge-close" || note.data.expires <= Date.now()
        || (note.data.kind === "call" && !active.has(note.data.id))) note.close();
    }
    await badge().catch(() => {});
  })());
});

self.addEventListener("pushsubscriptionchange", event => {
  // Renewal requires a signed-in client. The next authenticated visit reconciles it.
  event.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
      client.postMessage({ type: "voicebridge-renew-notifications" });
    }
  })());
});
