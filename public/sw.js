// Service worker sengaja dibuat "tipis": shell SELALU dari jaringan.
// Cache cuma dipakai sebagai fallback saat offline, supaya browser tidak pernah
// menyajikan app.js / index.html versi lama (itu pernah bikin bug "sudah difix tapi masih error").
const CACHE = 'iptv-shell-v8';
const OFFLINE = ['./index.html'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (u.origin !== location.origin) return;
  // stream, API, dan aset shell: langsung ke jaringan
  e.respondWith(fetch(e.request).catch(() => caches.match('./index.html')));
});