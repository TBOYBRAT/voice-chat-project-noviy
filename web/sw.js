const CACHE_NAME = "voice-room-web-v7";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./webrtc.js",
  "./voice-effects.js",
  "./games.js",
  "./games-data.js",
  "./sound-engine.js",
  "./interactive.js",
  "./icon.svg",
  "./assets/img_welcome_hero.jpg",
  "./assets/img_empty_chat.jpg",
  "./manifest.webmanifest",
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

  // Always network-first with no-store so iOS Safari picks up auth/effect fixes immediately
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
