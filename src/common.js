import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.28.0/+esm';

export const CHART_COLORS = ['#3498db', '#e74c3c', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#34495e'];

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

// ===========================
// DATA FILE ADDRESSES
// ===========================
// The engine reads the data files with byte-range requests, and the browser
// cache answers them with what it stored on earlier visits. That copy can be
// wrong while the file on the server is fine, and it stays wrong for as long
// as the cache counts it valid: a reload does not fetch it again (only
// emptying the cache does). So every page load gives the data files an
// address of their own. Nothing stored by an earlier visit can be reused,
// while the blocks read here remain available to the queries of this page.
const loadToken = Date.now();

// The address of a file in assets/data for this page load
export function dataFileUrl(file, fresh = false) {
    const url = new URL(`./assets/data/${file}`, window.location.href);
    url.searchParams.set('t', fresh ? `${loadToken}.${Date.now()}` : String(loadToken));
    return url.href;
}

// Registers a data file under the address of this page load and runs a query
// on it. When the engine cannot make sense of the bytes it read, the file is
// registered again under a never-used address and the query runs once more,
// so that the bytes come from the server. A file that cannot be opened at all
// would fail again, and the engine stops answering after a few failed opens,
// so that error is passed on as it is
export async function queryDataFile({ db, conn }, file, sql) {
    const register = url => db.registerFileURL(file, url, duckdb.DuckDBDataProtocol.HTTP, false);
    await register(dataFileUrl(file));
    try {
        return await conn.query(sql);
    } catch (error) {
        if (/Opening file '.+' failed/.test(error.message)) throw error;
        console.warn(`Reading ${file} failed, retrying with a fresh copy`, error);
        await register(dataFileUrl(file, true));
        return await conn.query(sql);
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
    if (link) link.classList.add('active');
}
