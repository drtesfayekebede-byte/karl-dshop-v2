const CACHE_VERSION = 'gmh-v2-001';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;

const SHELL_URLS = [
    './',
    './index.html',
    './manifest.json',
    './logo.png',
    './logo-192.png',
    './logo-512.png',
    './stamp.png',
    './supabase.min.js',
    './theme-preload.js',
    './app.js'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(SHELL_CACHE).then((cache) => {
            return Promise.allSettled(
                SHELL_URLS.map(url => cache.add(url).catch(err => {
                    console.warn('[SW] failed to precache:', url, err);
                }))
            );
        })
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter(k => !k.startsWith(CACHE_VERSION)).map(k => caches.delete(k))
            );
        })
        .then(() => trimCache(SHELL_CACHE, 80))
        .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    if (url.pathname.endsWith('/index.html') || url.pathname === '/' || url.pathname === '') {
        event.respondWith(networkFirst(event, req));
        return;
    }

    if (/\.(png|jpg|jpeg|svg|ico|webp|woff2?|ttf)$/i.test(url.pathname)) {
        event.respondWith(cacheFirst(event, req));
        return;
    }

    if (url.pathname.endsWith('/manifest.json')) {
        if (url.searchParams.has('probe')) {
            event.respondWith(fetch(req).catch(() => new Response('', { status: 503 })));
            return;
        }
        event.respondWith(cacheFirst(event, req));
        return;
    }

    event.respondWith(staleWhileRevalidate(event, req));
});

async function trimCache(name, max) {
    const cache = await caches.open(name);
    const keys = await cache.keys();
    if (keys.length > max) {
        await Promise.all(keys.slice(0, keys.length - max).map(k => cache.delete(k)));
    }
}

async function cacheFirst(event, req) {
    const cached = await caches.match(req);
    if (cached) return cached;
    try {
        const res = await fetch(req);
        if (res && res.status === 200) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(req, res.clone());
        }
        return res;
    } catch (err) {
        return new Response('Offline', { status: 503 });
    }
}

async function networkFirst(event, req) {
    const cached = await caches.match(req);

    if (!cached) {
        try {
            const res = await fetch(req);
            if (res && res.status === 200) {
                const cache = await caches.open(SHELL_CACHE);
                await cache.put(req, res.clone());
            }
            return res;
        } catch (err) {
            return new Response('Offline. Please reconnect.', {
                status: 503,
                headers: { 'Content-Type': 'text/plain' }
            });
        }
    }

    let timerId;
    const timeout = new Promise((resolve) => {
        timerId = setTimeout(() => resolve(cached), 800);
    });

    const network = fetch(req).then(async (res) => {
        if (res && res.status === 200) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(req, res.clone());
        }
        return res;
    }).catch(() => cached);

    try {
        return await Promise.race([network, timeout]);
    } finally {
        clearTimeout(timerId);
    }
}

async function staleWhileRevalidate(event, req) {
    const cached = await caches.match(req);

    const fetchPromise = fetch(req).then(async (res) => {
        if (res && res.status === 200) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(req, res.clone());
            await trimCache(SHELL_CACHE, 80);
        }
        return res;
    }).catch(() => null);

    if (cached) return cached;

    const fresh = await fetchPromise;
    if (fresh) return fresh;

    return new Response('Offline', { status: 503 });
}

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
    if (event.data && event.data.type === 'CLEAR_CACHE') {
        event.waitUntil(
            caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
        );
    }
});