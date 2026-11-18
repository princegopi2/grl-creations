const CACHE_NAME = 'grl-creations-shell-v3'
const APP_SHELL = [
  '/',
  '/manifest.webmanifest',
  '/grl-creations-icon.svg',
  '/icons/grl-creations-192.png',
  '/icons/grl-creations-512.png',
  '/icons/grl-creations-maskable-512.png',
]

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)))
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => Promise.all(names.filter((name) => (name.startsWith('dayframe-') || name.startsWith('grl-creations-shell-')) && name !== CACHE_NAME).map((name) => caches.delete(name)))),
  )
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return
  const url = new URL(request.url)

  // Account, schedule, and media responses are private and must always go to the service.
  if (url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(async (response) => {
      try { await (await caches.open(CACHE_NAME)).put('/', response.clone()) } catch { /* the page should still load if storage is full */ }
      return response
    }).catch(() => caches.match('/')))
    return
  }

  const isPublicAsset = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || ['/manifest.webmanifest', '/grl-creations-icon.svg', '/favicon.svg'].includes(url.pathname)
  if (!isPublicAsset) return

  event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then(async (response) => {
    if (!response.ok) return response
    try { await (await caches.open(CACHE_NAME)).put(request, response.clone()) } catch { /* the asset remains available from the network */ }
    return response
  })))
})
