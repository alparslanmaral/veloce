/* Veloce service worker — app shell cache-first, harita tile'ları runtime cache */
const SHELL_CACHE = "veloce-shell-v1";
const TILE_CACHE = "veloce-tiles-v1";
const TILE_LIMIT = 400;

const SHELL = [
  "./",
  "./index.html",
  "./css/app.css",
  "./js/app.js",
  "./manifest.webmanifest",
  "./vendor/leaflet/leaflet.js",
  "./vendor/leaflet/leaflet.css",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k !== SHELL_CACHE && k !== TILE_CACHE).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

async function trimCache(name, limit) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length > limit) {
    await cache.delete(keys[0]);
    return trimCache(name, limit);
  }
}

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;

  // Overpass API: her zaman ağ (dinamik veri)
  if (url.hostname.includes("overpass")) return;

  // Harita tile'ları: cache, yoksa ağdan al ve sakla
  if (url.hostname.includes("basemaps.cartocdn.com")) {
    e.respondWith(
      caches.open(TILE_CACHE).then(async cache => {
        const hit = await cache.match(e.request);
        if (hit) return hit;
        try {
          const res = await fetch(e.request);
          if (res.ok) { cache.put(e.request, res.clone()); trimCache(TILE_CACHE, TILE_LIMIT); }
          return res;
        } catch {
          return new Response("", { status: 408 });
        }
      })
    );
    return;
  }

  // App shell: cache-first, arkada güncelle
  if (url.origin === location.origin) {
    e.respondWith(
      caches.match(e.request).then(hit => {
        const refresh = fetch(e.request).then(res => {
          if (res.ok) caches.open(SHELL_CACHE).then(c => c.put(e.request, res.clone()));
          return res;
        }).catch(() => hit);
        return hit || refresh;
      })
    );
  }
});
