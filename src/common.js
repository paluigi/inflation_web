import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.28.0/+esm';

// The first eight colours are the original palette; the rest tell apart up to fifteen series.
export const CHART_COLORS = [
    '#3498db', '#e74c3c', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#34495e',
    '#fd79a8', '#8d6e63', '#00acc1', '#c62828', '#33691e', '#4527a0', '#9e9e9e'
];
export const DATA_CACHE_NAME = 'ea-inflation-data-v1';

export function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js')
                .then(registration => {
                    console.log('ServiceWorker registration successful with scope: ', registration.scope);

                    // Auto-reload when a new service worker is activated
                    registration.addEventListener('updatefound', () => {
                        const newWorker = registration.installing;
                        newWorker.addEventListener('statechange', () => {
                            if (newWorker.state === 'activated' && navigator.serviceWorker.controller) {
                                console.log('[Service Worker] New version activated, reloading page…');
                                window.location.reload();
                            }
                        });
                    });

                    // Periodically check for SW updates (every 30 min)
                    setInterval(() => {
                        registration.update();
                    }, 30 * 60 * 1000);
                })
                .catch(error => {
                    console.log('ServiceWorker registration failed: ', error);
                });
        });
    }
}

export async function initDuckDB() {
    const JSDELIVR_BUNDLES = duckdb.getJsDelivrBundles();
    const bundle = await duckdb.selectBundle(JSDELIVR_BUNDLES);
    const worker = new Worker(URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], {type: 'text/javascript'})));
    const logger = new duckdb.ConsoleLogger();
    const db = new duckdb.AsyncDuckDB(logger, worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    const conn = await db.connect();
    return { db, conn };
}

// Track files already registered in each AsyncDuckDB instance so repeated
// queries on the same page reuse the in-memory buffer with zero I/O.
const registeredFiles = new WeakMap();

function isValidParquet(bytes) {
    // Every valid Parquet file begins and ends with the 4-byte ASCII magic "PAR1".
    const n = bytes.byteLength;
    return n >= 12
        && bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31
        && bytes[n - 4] === 0x50 && bytes[n - 3] === 0x41 && bytes[n - 2] === 0x52 && bytes[n - 1] === 0x31;
}

function hasExpectedLength(bytes, headers) {
    if (headers.get('content-encoding')) return true;
    const contentLength = headers.get('content-length');
    if (!contentLength) return true;
    const expected = Number(contentLength);
    return !Number.isFinite(expected) || bytes.byteLength === expected;
}

function headersMatch(headHeaders, cachedHeaders) {
    const headEtag = headHeaders.get('etag');
    const cachedEtag = cachedHeaders.get('etag');
    if (headEtag && cachedEtag) return headEtag === cachedEtag;

    const headModified = headHeaders.get('last-modified');
    const cachedModified = cachedHeaders.get('last-modified');
    const headLength = headHeaders.get('content-length');
    const cachedLength = cachedHeaders.get('content-length');
    if (headModified && cachedModified && headLength && cachedLength) {
        return headModified === cachedModified && headLength === cachedLength;
    }
    return false;
}

async function openDataCache() {
    if (!('caches' in window)) return null;
    try {
        return await caches.open(DATA_CACHE_NAME);
    } catch {
        return null;
    }
}

async function readValidCachedBytes(cache, cached, url, file) {
    if (!cached) return null;
    try {
        const bytes = new Uint8Array(await cached.arrayBuffer());
        if (isValidParquet(bytes) && hasExpectedLength(bytes, cached.headers)) {
            return bytes;
        }
        // Corrupt or truncated cache entry — drop it before DuckDB ever sees it.
        if (cache) await cache.delete(url);
        console.warn(`[data cache] Removed invalid cached copy of ${file}`);
    } catch {
        // Ignore Cache Storage read failures and fall back to network.
    }
    return null;
}

async function fetchParquetBytes(url, file, cache) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
        throw new Error(`Failed to load ${file} (HTTP ${res.status}).`);
    }
    if (res.status !== 200) {
        throw new Error(`Unexpected response for ${file} (HTTP ${res.status}).`);
    }

    const buffer = await res.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (!hasExpectedLength(bytes, res.headers)) {
        throw new Error(`Incomplete download for ${file}.`);
    }
    if (!isValidParquet(bytes)) {
        throw new Error(`${file} did not return a valid Parquet file.`);
    }

    if (cache) {
        try {
            const headers = new Headers();
            for (const name of ['etag', 'last-modified', 'content-type']) {
                const value = res.headers.get(name);
                if (value) headers.set(name, value);
            }
            if (!res.headers.get('content-encoding')) {
                headers.set('content-length', String(bytes.byteLength));
            }
            // Store an independent copy before handing `bytes` to DuckDB's worker.
            await cache.put(url, new Response(buffer.slice(0), { status: 200, headers }));
        } catch {
            // Quota or policy errors shouldn't break the query.
        }
    }

    return bytes;
}

/**
 * Loads a Parquet file from assets/data/ as a full HTTP 200 response (avoiding
 * Range/206 browser cache bugs), persists it in Cache Storage keyed by ETag /
 * Last-Modified, validates it via a no-store HEAD check across page loads, and
 * registers the bytes inside DuckDB via registerFileBuffer.
 */
export async function ensureDataFile(db, file, { forceRefresh = false } = {}) {
    let files = registeredFiles.get(db);
    if (!files) {
        files = new Map();
        registeredFiles.set(db, files);
    }

    if (!forceRefresh && files.has(file)) {
        return files.get(file);
    }

    const url = new URL(`./assets/data/${file}`, window.location.href).href;
    const loadPromise = (async () => {
        const cache = await openDataCache();

        if (forceRefresh) {
            if (cache) {
                try { await cache.delete(url); } catch {}
            }
            try { await db.dropFile(file); } catch {}
        }

        let bytes = null;
        if (!forceRefresh && cache) {
            let cached = null;
            try {
                cached = await cache.match(url);
            } catch {
                // Ignore Cache Storage read failures and fall back to network.
            }

            if (cached) {
                let useCache = false;
                try {
                    const headRes = await fetch(url, { method: 'HEAD', cache: 'no-store' });
                    if (headRes.ok) {
                        useCache = headersMatch(headRes.headers, cached.headers);
                    } else if (headRes.status === 404 || headRes.status === 410) {
                        try { await cache.delete(url); } catch {}
                        throw new Error(`${file} is missing (HTTP ${headRes.status}).`);
                    }
                    // For other non-ok HEAD statuses (e.g. 405), fall through to full GET.
                } catch (err) {
                    if (err.message?.includes('is missing')) throw err;
                    // Offline or transient network error — serve the cached copy.
                    useCache = true;
                }

                if (useCache) {
                    bytes = await readValidCachedBytes(cache, cached, url, file);
                }
            }
        }

        if (!bytes) {
            bytes = await fetchParquetBytes(url, file, cache);
        }

        await db.registerFileBuffer(file, bytes);
    })();

    files.set(file, loadPromise);
    try {
        await loadPromise;
    } catch (err) {
        if (files.get(file) === loadPromise) {
            files.delete(file);
        }
        throw err;
    }
}

export async function queryDataFile(db, conn, file, sql) {
    await ensureDataFile(db, file);
    try {
        return await conn.query(sql);
    } catch (err) {
        if (/TProtocolException|Invalid data/i.test(err?.message || '')) {
            console.warn(`[data cache] Retrying ${file} after protocol error:`, err);
            await ensureDataFile(db, file, { forceRefresh: true });
            return await conn.query(sql);
        }
        throw err;
    }
}

export async function fetchCSV(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`Failed to load ${path}`);
    const text = await res.text();
    return new Promise(resolve => {
        Papa.parse(text, {
            header: true, skipEmptyLines: true,
            complete: function(results) { resolve(results.data); }
        });
    });
}

/**
 * Export the given data to an .xlsx file, rounding every numeric value to
 * exactly 2 decimal places so that IEEE 754 artifacts (e.g. 2.3400000000000003)
 * never leak into the cell values. Non-numeric cells (strings, nulls) are
 * passed through untouched.
 *
 * Rounding uses Math.round((val + Number.EPSILON) * 100) / 100 which keeps the
 * value as a JS Number (hence a numeric Excel cell), unlike toFixed(2) which
 * would coerce it to a text cell and break downstream analysis.
 */
export function exportToExcel(data, filename) {
    if (!data || data.length === 0) return;

    const roundedData = data.map(row => {
        const newRow = {};
        for (const key in row) {
            const val = row[key];
            newRow[key] = (typeof val === 'number' && Number.isFinite(val))
                ? Math.round((val + Number.EPSILON) * 100) / 100
                : val;
        }
        return newRow;
    });

    const worksheet = XLSX.utils.json_to_sheet(roundedData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Data");
    XLSX.writeFile(workbook, filename);
}

export function initSelect(selector, data, mapKey, isMultiple, maps, extraConfig = {}) {
    const options = data.map(row => {
        maps[mapKey][row.code] = row.name;
        return { value: row.code, text: `${row.code} - ${row.name}` };
    });

    return new TomSelect(selector, {
        options: options,
        maxItems: isMultiple ? null : 1,
        valueField: 'value',
        labelField: 'text',
        searchField: ['value', 'text'],
        plugins: isMultiple ? ['remove_button'] : [],
        ...extraConfig
    });
}

export function parseDateBoundary(dateStr, isEnd) {
    if (!dateStr) return null;
    let val = dateStr.trim();
    if (/^\d{4}$/.test(val)) return isEnd ? `${val}-12` : `${val}-01`;
    if (/^\d{4}-\d{2}$/.test(val)) return val;
    return null;
}

export function renderOutput(data, titlePrefix, groupDimension, maps, mapKey, tbody, tableHead, ctx, myChartRef) {
    tbody.innerHTML = '';
    tableHead.innerHTML = '';

    if (!data || data.length === 0) {
        tbody.innerHTML = `<tr><td colspan="2" style="text-align:center; padding: 20px; color: var(--text-muted);">No data found.</td></tr>`;
        if (myChartRef.value) myChartRef.value.destroy();
        return;
    }

    const columns = Object.keys(data[0]).filter(k => k !== 'Time Period');

    let headerHTML = '<tr><th>Time Period</th>';
    columns.forEach(colName => {
        headerHTML += `<th>${colName}</th>`;
    });
    headerHTML += '</tr>';
    tableHead.innerHTML = headerHTML;

    [...data].reverse().forEach(row => {
        const tr = document.createElement('tr');
        let rowHTML = `<td><strong>${row['Time Period']}</strong></td>`;
        columns.forEach(colName => {
            const val = row[colName];
            rowHTML += `<td>${val !== null && val !== undefined ? val.toFixed(2) : '-'}</td>`;
        });
        tr.innerHTML = rowHTML;
        tbody.appendChild(tr);
    });

    const uniqueDates = data.map(d => d['Time Period']);

    const datasets = columns.map((colName, index) => {
        return {
            label: colName,
            data: data.map(row => row[colName] !== undefined ? row[colName] : null),
            borderColor: CHART_COLORS[index % CHART_COLORS.length],
            backgroundColor: CHART_COLORS[index % CHART_COLORS.length] + '33',
            borderWidth: 2,
            fill: false,
            tension: 0.1,
            spanGaps: true
        };
    });

    if (myChartRef.value) myChartRef.value.destroy();

    const isDarkMode = document.documentElement.getAttribute('data-theme') === 'dark';
    Chart.defaults.color = isDarkMode ? '#e9e9e9' : '#666';

    myChartRef.value = new Chart(ctx, {
        type: 'line',
        data: { labels: uniqueDates, datasets: datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                title: { display: true, text: `Data for: ${titlePrefix}`, font: { size: 16 } },
                legend: { position: 'bottom' }
            }
        }
    });
}

export function initThemeToggle(myChartRef) {
    document.getElementById('theme-toggle').addEventListener('click', () => {
        const html = document.documentElement;
        const isDark = html.getAttribute('data-theme') === 'dark';
        html.setAttribute('data-theme', isDark ? 'light' : 'dark');
        if (myChartRef.value) {
            Chart.defaults.color = isDark ? '#666' : '#e9e9e9';
            myChartRef.value.update();
        }
    });
}

export function initTabs() {
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', (e) => {
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
            tab.classList.add('active');
            const target = tab.getAttribute('data-target');
            document.getElementById(target).classList.add('active');
        });
    });
}

export function initNavDropdown() {
    const dropdowns = Array.from(document.querySelectorAll('.nav-dropdown'));

    const closeAll = (except = null) => {
        dropdowns.forEach(dropdown => {
            if (dropdown === except) return;
            dropdown.classList.remove('open');
            const toggle = dropdown.querySelector('.nav-dropdown-toggle');
            if (toggle) toggle.setAttribute('aria-expanded', 'false');
        });
    };

    dropdowns.forEach(dropdown => {
        const toggle = dropdown.querySelector('.nav-dropdown-toggle');
        if (!toggle) return;

        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            closeAll(dropdown); // opening one dropdown closes the others
            const isOpen = dropdown.classList.toggle('open');
            toggle.setAttribute('aria-expanded', isOpen);
        });
    });
    document.addEventListener('click', (e) => {
        if (!dropdowns.some(dropdown => dropdown.contains(e.target))) closeAll();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAll();
    });
}

export function setActiveNavLink(pageId) {
    const link = document.querySelector(`.nav-links a[data-page="${pageId}"]`);
    if (!link) return;
    link.classList.add('active');
    // A link inside a dropdown is only visible with the menu open: the toggle
    // of that dropdown shows which section the page belongs to.
    const toggle = link.closest('.nav-dropdown')?.querySelector('.nav-dropdown-toggle');
    if (toggle) toggle.classList.add('active');
}
