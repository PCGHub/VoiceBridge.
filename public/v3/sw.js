// Notification worker. No caching of authenticated requests or messages.
self.addEventListener("push", event => {
  event.waitUntil(self.registration.showNotification("PCGH VoiceBridge", {
    body: "You have a new message.", tag: "voicebridge-message", icon: "/v3/icon.svg"
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:"window",includeUncontrolled:true});
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin && new URL(client.url).pathname.startsWith("/v3/"));
    if (existing) { await existing.focus(); existing.postMessage({type:"open-messages"}); }
    else await self.clients.openWindow("/v3/?view=messages");
  })());
});
