const CACHE_NAME = 'ea-inflation-app-v11';
const DATA_CACHE_NAME = 'ea-inflation-data-v1';

// The "App Shell" — files to pre-cache for offline fallback
const PRECACHE_ASSETS = [
    './',
    './index.html',
    './ppi.html',
    './weights.html',
    './contributions.html',
    './hicp_sa.html',
    './ecb_commodities.html',
    './ppi_domestic.html',
    './ppi_nondomestic.html',
    './import_prices.html',
    './import_prices_euro.html',
    './import_prices_noneuro.html',
    './styles.css',
    './common.js',
    './index.js',
    './ppi.js',
    './weights.js',
    './contributions.js',
    './contributions_model.js',
    './hicp_sa.js',
    './ecb_commodities.js',
    './ppi_domestic.js',
    './ppi_nondomestic.js',
    './import_prices.js',
    './import_prices_euro.js',
    './import_prices_noneuro.js',
    './manifest.json',
    './assets/maps/geo.csv',
    './assets/maps/coicop18.csv',
    './assets/maps/special_aggregates.csv',
    './assets/maps/unit.csv',
    './assets/maps/hicp_sa_item.csv',
    './assets/maps/hicp_sa_indicator.csv',
    './assets/maps/ecb_commodities_series.csv',
    './assets/maps/ecb_commodities_metric.csv',
    './assets/maps/nace_r2.csv',
    './assets/maps/geo_ppi.csv',
    './assets/maps/unit_ppi.csv',
    './assets/maps/cpa21.csv',
    './assets/maps/geo_import_prices.csv',
    './assets/maps/unit_import_prices.csv',
    './assets/maps/cpa21_euro.csv',
    './assets/maps/geo_import_prices_euro.csv',
    './assets/maps/cpa21_noneuro.csv',
    './assets/maps/geo_import_prices_noneuro.csv'
];

// 1. Install Event: Pre-cache the App Shell for offline fallback
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => {
                console.log('[Service Worker] Pre-caching offline fallback');
                return cache.addAll(PRECACHE_ASSETS);
            })
            .then(() => self.skipWaiting())
    );
});

// 2. Activate Event: Clean up old caches
self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(cacheNames => {
            return Promise.all(
                cacheNames.map(cache => {
                    if (cache !== CACHE_NAME && cache !== DATA_CACHE_NAME) {
                        console.log('[Service Worker] Deleting old cache:', cache);
                        return caches.delete(cache);
                    }
                })
            );
        })
    );
    self.clients.claim();
});

// 3. Fetch Event: Intercept network requests
self.addEventListener('fetch', event => {
    // CRITICAL: DuckDB uses HTTP Range requests to read chunks of the Parquet file.
    // Service Workers do not support 206 Partial Content responses well.
    // We MUST bypass the Service Worker completely for Range requests!
    if (event.request.headers.has('range') || new URL(event.request.url).pathname.endsWith('.parquet')) {
        return; // Let the browser handle this natively
    }

    // Network-Only with no-store for the *_last_update.txt indicators — always fresh
    if (new URL(event.request.url).pathname.split('/').pop().endsWith('last_update.txt')) {
        const noCacheRequest = new Request(event.request, { cache: 'no-store' });
        event.respondWith(
            fetch(noCacheRequest).catch(() => caches.match(event.request))
        );
        return;
    }

    // Network First, Cache Fallback for all app assets (HTML, JS, CSS, CSVs)
    // When online: always serve the latest version from the server
    // When offline: fall back to the pre-cached version
    // "no-cache" makes the browser revalidate with the server: a plain fetch
    // would be answered by the HTTP cache with a script from before an update.
    event.respondWith(
        fetch(new Request(event.request, { cache: 'no-cache' }))
            .then(networkResponse => {
                // Don't cache bad responses or 3rd party opaque responses
                if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
                    return networkResponse;
                }

                // Update cache with the fresh response
                const responseToCache = networkResponse.clone();
                caches.open(CACHE_NAME).then(cache => {
                    cache.put(event.request, responseToCache);
                });

                return networkResponse;
            })
            .catch(() => {
                // Network failed — fall back to cache (offline support)
                return caches.match(event.request);
            })
    );
});
