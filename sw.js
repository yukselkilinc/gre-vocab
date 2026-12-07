const CACHE_NAME = 'gre-vocab-v21';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './index.js',
  './mastery.js',
  './index.css',
  './apple.css',
  './database.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  'https://cdn.tailwindcss.com'
];

// Install Event: Cache assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        return cache.addAll(ASSETS_TO_CACHE);
      })
      .then(() => self.skipWaiting())   // take over right away instead of waiting for every tab to close
  );
});

// Fetch Event: network first (so updates show up on the next load), cache when offline
self.addEventListener('fetch', (event) => {
  // leave streaming media (pronunciation audio) alone; Safari needs real range responses for it
  if (event.request.method !== 'GET' || event.request.destination === 'audio' || event.request.headers.has('range')) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.ok && new URL(event.request.url).origin === self.location.origin) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// Activate Event: Clean up old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});