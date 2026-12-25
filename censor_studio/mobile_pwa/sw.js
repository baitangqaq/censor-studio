const CACHE_NAME = "censor-studio-pwa-v3";
const ASSETS = [
  "./",
  "./index.html",
  "./mobile.css",
  "./engine.js",
  "./mobile.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./fonts/LXGWMarkerGothic-Regular.ttf",
  "./fonts/SweiToothpasteCJKsc-Bold.woff2",
  "./fonts/SmileySans-Oblique.woff2"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
