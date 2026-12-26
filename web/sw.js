const CACHE_NAME = "voice-room-web-v58";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=58",
  "./app.js?v=58",
  "./friends.js?v=58",
  "./webrtc.js?v=58",
  "./voice-effects.js?v=58",
  "./assets/spider-mark.png?v=58",
  "./assets/favicon-64.png?v=41",
  "./assets/apple-touch-icon.png?v=41",
  "./assets/icon-tboycall-192.png?v=41",
  "./assets/icon-tboycall-512.png?v=41",
  "./assets/img_welcome_hero.jpg",
  "./assets/img_empty_chat.jpg",
  "./assets/img_empty_friends.jpg",
  "./manifest.webmanifest?v=41",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((asset) =>
            fetch(new Request(asset, { cache: "no-store" }))
              .then((resp) => (resp.ok ? cache.put(asset, resp) : null))
              .catch(() => null)
          )
        )
      )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never cache Firebase/Google APIs or runtime config.js
  if (url.origin !== self.location.origin || url.pathname.endsWith("/config.js")) {
    return;
  }

  // Always network-first with no-store so phones pick up updates immediately
  event.respondWith(
    fetch(req, { cache: "no-store" })
      .then((resp) => {
        if (resp.ok) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(req))
  );
});

self.addEventListener("notificationclick", (event) => {
  const action = event.action || "";
  if (action === "hangup") {
    event.notification.close();
  }
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientsList) => {
        const target = clientsList.find((c) => "focus" in c) || null;
        if (target) {
          if (action !== "toggle-mic" && action !== "hangup") {
            target.focus().catch(() => {});
          }
          if (action === "toggle-mic" || action === "hangup") {
            target.postMessage({ type: "webber-notif-action", action });
          }
          return;
        }
        if (action !== "hangup" && self.clients.openWindow) {
          return self.clients.openWindow("./");
        }
      })
  );
});
