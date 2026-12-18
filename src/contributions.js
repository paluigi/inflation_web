import {
    registerServiceWorker, initDuckDB, fetchCSV, initSelect,
    parseDateBoundary, initThemeToggle, initNavDropdown,
    setActiveNavLink, exportToExcel, CHART_COLORS, dataFileUrl, queryDataFile
} from './common.js';
import {
    buildHierarchy, candidates, blockedBy, hasOverlap, directChildren, computeContributions,
    reconcile, weightShare
} from './contributions_model.js';

// Contributions need index levels back to the December before the previous
// year, so the downloaded series support them from this month on.
const FIRST_MONTH = '2002-01';
// A complete breakdown is pre-selected when it has at most this many parts
const AUTO_SELECT_LIMIT = 15;
// `kind` is the name the contribution formulas in contributions_model.js know
const METRICS = [
    { code: 'RCH_A', kind: 'yoy', name: 'Year-on-year (12-month rate)', short: 'year-on-year' },
    { code: 'RCH_M', kind: 'mom', name: 'Month-on-month rate', short: 'month-on-month' }
];
const SERIES_COLORS = [
    ...CHART_COLORS,
    '#16a085', '#c0392b', '#8e44ad', '#d35400', '#27ae60', '#2980b9',
    '#f39c12', '#7f8c8d', '#b33771', '#e84393', '#6c5ce7', '#00cec9'
];
const OTHERS_COLOR = '#95a5a6';

// Draws the first dataset of the chart as an outline around the stacked bars.
// Chart.js lays a bar dataset that is not part of a stack out side by side
// with it, so the outline cannot be a bar of its own.
const rateOutline = {
    id: 'rateOutline',
    afterDatasetsDraw(chart) {
        const dataset = chart.data.datasets[0];
        if (!chart.isDatasetVisible(0)) return;
        const x = chart.scales.x;
        const y = chart.scales.y;
        const halfWidth = 0.45 * (x.getPixelForValue(1) - x.getPixelForValue(0));
        const base = y.getPixelForValue(0);

        const ctx = chart.ctx;
        ctx.save();
        ctx.strokeStyle = dataset.borderColor;
        ctx.lineWidth = dataset.borderWidth;
        dataset.data.forEach((rate, index) => {
            if (rate === null) return;
            const edge = y.getPixelForValue(rate);
            const left = Math.round(x.getPixelForValue(index) - halfWidth);
            ctx.strokeRect(left, Math.round(Math.min(base, edge)), Math.round(2 * halfWidth), Math.round(Math.abs(base - edge)));
        });
        ctx.restore();
    }
};

const myChartRef = { value: null };
let currentData = [];      // rows shown in the table and written to Excel
let currentResult = null;  // everything needed to redraw the chart
let hierarchy = null;
let weighted = new Set();  // codes with a published weight for the selected geography
let weightsLoaded = false; // the weights of the selected geography were read
let subOptions = [];       // options currently listed in the sub-component select
const maps = { geo: {}, coicop: {}, metric: {} };

const UI = {
    btnQuery: document.getElementById('btn-query'),
    btnExport: document.getElementById('btn-export'),
    btnSelectChildren: document.getElementById('btn-select-children'),
    btnClear: document.getElementById('btn-clear'),
    status: document.getElementById('status'),
    info: document.getElementById('info'),
    selectionHint: document.getElementById('selection-hint'),
    tbody: document.querySelector('#data-table tbody'),
    tableHead: document.querySelector('#data-table thead'),
    ctx: document.getElementById('myChart').getContext('2d'),
    geo: null, top: null, subs: null, metric: null
};

const label = (code) => `${code} - ${hierarchy.names.get(code)}`;
const known = (value) => (Number.isFinite(value) ? value : null);
// two decimals, without a signed zero for negligible values
const fixed = (value) => (Math.round(value * 100) / 100 + 0).toFixed(2);

async function init() {
    try {
        registerServiceWorker();
        initThemeToggle(myChartRef);
        initNavDropdown();
        setActiveNavLink('contributions');
        // the outline colour follows the theme, so the chart is redrawn on toggle
        document.getElementById('theme-toggle').addEventListener('click', () => {
            if (currentResult) renderChart();
        });

        const { db, conn } = await initDuckDB();
        UI._db = db;
        UI._conn = conn;

        // The data files get a new address at every page load and are registered
        // again before every query (see common.js)
        if (!(await fetch(dataFileUrl('hicp_data_by_geo.parquet'), { method: 'HEAD' })).ok) {
            throw new Error("hicp_data_by_geo.parquet is missing. Run hicp_download.py to generate it.");
        }

        Promise.all(['last_update.txt', 'weights_last_update.txt'].map(name =>
            fetch(`./assets/${name}`, { cache: 'no-store' })
                .then(res => res.ok ? res.text() : "Unknown")
                .catch(() => "Unknown")
        )).then(([indices, weights]) => {
            document.getElementById('last-update').innerText = `Last Update: indices ${indices} | weights ${weights}`;
        });

        UI.status.innerText = "Loading dictionaries...";
        const [geoData, coicopData, saData] = await Promise.all([
            fetchCSV('./assets/maps/geo.csv'),
            fetchCSV('./assets/maps/coicop18.csv'),
            fetchCSV('./assets/maps/special_aggregates.csv')
        ]);
        hierarchy = buildHierarchy(coicopData, saData);

        UI.geo = initSelect('#geo', geoData, 'geo', false, maps, { onChange: () => onGeoChange() });
        UI.top = initSelect('#top', coicopData, 'coicop', false, maps, { onChange: () => onTopChange() });
        UI.subs = initSelect('#subcomponents', [], 'coicop', true, maps, {
            onChange: () => updateBlocked(),
            render: { option: renderOption }
        });
        UI.metric = initSelect('#metric', METRICS, 'metric', false, maps);

        UI.metric.setValue(METRICS[0].code);
        UI.geo.setValue(geoData.some(row => row.code === 'EA') ? 'EA' : geoData[0].code);
        UI.top.setValue(coicopData.some(row => row.code === 'TOTAL') ? 'TOTAL' : coicopData[0].code);
        // the whole history would make the bars too thin to read
        document.getElementById('date-from').value = String(new Date().getFullYear() - 5);

        UI.status.innerText = "Engine Ready.";
        UI.btnQuery.disabled = false;
    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    }
}

async function onGeoChange() {
    const geo = UI.geo.getValue();
    if (!geo || !UI._conn) return;

    UI.status.innerText = "Loading weights...";
    try {
        // Sub-components need a published weight, and the codes that carry one
        // differ from country to country (the finest items, for instance, are
        // not published for the aggregates)
        const rows = await runQuery('hicp_weights.parquet', `
            SELECT coicop18, max(CAST(value AS DOUBLE)) AS value
            FROM read_parquet('hicp_weights.parquet')
            WHERE geo = '${geo}'
            GROUP BY coicop18
        `);
        weighted = new Set(rows.filter(row => row.value > 0).map(row => row.coicop18));
        weightsLoaded = true;
        // keep only the sub-components that exist in this geography
        UI.subs.setValue(UI.subs.getValue().filter(code => weighted.has(code)), true);
        updateBlocked();
        selectDefault();
        UI.status.innerText = "Engine Ready.";
    } catch (err) {
        console.error(err);
        weighted = new Set();
        weightsLoaded = false;
        updateBlocked();
        UI.status.innerText = "The weights file could not be read (" + err.message + "). Reload the page to try again.";
    }
}

function onTopChange() {
    const top = UI.top.getValue();
    if (!top || !hierarchy) return;

    subOptions = candidates(hierarchy, top).map(code => ({ value: code, text: label(code) }));
    UI.subs.clear(true);
    UI.subs.clearOptions();
    UI.subs.addOptions(subOptions);
    updateBlocked();
    selectDefault();
}

// A complete breakdown is the natural starting point, unless it gets crowded
function selectDefault() {
    const top = UI.top.getValue();
    if (UI.subs.getValue().length > 0 || !top) return;
    const kids = directChildren(hierarchy, top).filter(code => weighted.has(code));
    if (kids.length > 0 && kids.length <= AUTO_SELECT_LIMIT) UI.subs.setValue(kids);
}

function updateBlocked() {
    const selected = new Set(UI.subs.getValue());
    const blocked = blockedBy(hierarchy, [...selected]);
    subOptions.forEach(option => {
        const note = selected.has(option.value) ? ''
            : blocked.has(option.value) ? 'covered by a selected sub-component'
            : !weightsLoaded ? 'the weights file could not be read'
            : !weighted.has(option.value) ? 'no published weight for this geography'
            : '';
        if (option.note !== note) {
            option.note = note;
            option.disabled = note !== '';
            // a copy, not the stored object itself: TomSelect caches the rendered
            // row on it and would keep showing the stale one
            UI.subs.updateOption(option.value, { ...option });
        }
    });
    UI.selectionHint.innerText = `${subOptions.length} sub-components listed, ${selected.size} selected.`;
}

function renderOption(option, escape) {
    const note = option.note ? `<span class="option-note">${escape(option.note)}</span>` : '';
    return `<div class="${option.disabled ? 'option-disabled' : ''}">${escape(option.text)}${note}</div>`;
}

async function runQuery(file, sql) {
    const result = await queryDataFile({ db: UI._db, conn: UI._conn }, file, sql);
    return result.toArray().map(row => row.toJSON());
}

// rows of (coicop18, key, value) -> Map(code -> Map(key -> value))
function nest(rows, key) {
    const series = new Map();
    rows.forEach(row => {
        if (!series.has(row.coicop18)) series.set(row.coicop18, new Map());
        series.get(row.coicop18).set(row[key], row.value);
    });
    return series;
}

UI.btnSelectChildren.addEventListener('click', () => {
    const top = UI.top.getValue();
    if (top) UI.subs.setValue(directChildren(hierarchy, top).filter(code => weighted.has(code)));
});

UI.btnClear.addEventListener('click', () => UI.subs.clear());

UI.btnQuery.addEventListener('click', async () => {
    UI.status.innerText = "Querying Data...";
    UI.btnQuery.disabled = true;
    UI.btnExport.disabled = true;

    try {
        const geo = UI.geo.getValue();
        const top = UI.top.getValue();
        const metric = UI.metric.getValue();
        const picked = new Set(UI.subs.getValue());
        // keep the sub-components in listing order whatever the pick order was
        const selected = subOptions.filter(option => picked.has(option.value)).map(option => option.value);
        if (!geo || !top) throw new Error("Please select a Geography and an Aggregate.");
        if (selected.length === 0) throw new Error("Please select at least one sub-component.");
        // the sub-component list disables overlapping nodes as the selection grows
        if (hasOverlap(hierarchy, selected)) throw new Error("The selected sub-components overlap each other.");

        const from = parseDateBoundary(document.getElementById('date-from').value, false) || FIRST_MONTH;
        const to = parseDateBoundary(document.getElementById('date-to').value, true);
        const start = from < FIRST_MONTH ? FIRST_MONTH : from;
        if (to && start > to) throw new Error("The start date must not be after the end date.");
        const startYear = Number(start.slice(0, 4));

        const inList = [...new Set([top, ...selected])].map(code => `'${code}'`).join(',');
        // the weights of every direct sub-component are needed to scale the selected ones
        const inChildren = [...new Set([top, ...directChildren(hierarchy, top), ...selected])].map(code => `'${code}'`).join(',');
        const bounds = to ? `AND TIME_PERIOD <= '${to}'` : '';

        const [indexRows, rateRows, weightRows] = await Promise.all([
            // indices reach back to the December before the previous year
            runQuery('hicp_data_by_geo.parquet', `
                SELECT coicop18, TIME_PERIOD AS date, CAST(value AS DOUBLE) AS value
                FROM read_parquet('hicp_data_by_geo.parquet')
                WHERE geo = '${geo}' AND unit = 'I25' AND coicop18 IN (${inList})
                  AND TIME_PERIOD >= '${startYear - 2}-12'
            `),
            // the published rate of the aggregate draws the outline; the
            // contributions of the sub-components come from the index levels
            runQuery('hicp_data_by_geo.parquet', `
                SELECT coicop18, TIME_PERIOD AS date, CAST(value AS DOUBLE) AS value
                FROM read_parquet('hicp_data_by_geo.parquet')
                WHERE geo = '${geo}' AND unit = '${metric}' AND coicop18 = '${top}'
                  AND TIME_PERIOD >= '${start}' ${bounds}
            `),
            runQuery('hicp_weights.parquet', `
                SELECT coicop18, CAST(TIME_PERIOD AS INTEGER) AS year, CAST(value AS DOUBLE) AS value
                FROM read_parquet('hicp_weights.parquet')
                WHERE geo = '${geo}' AND coicop18 IN (${inChildren})
                  AND TIME_PERIOD >= '${startYear - 1}'
            `)
        ]);

        const idx = nest(indexRows, 'date');
        const rates = nest(rateRows, 'date');
        const weights = nest(weightRows, 'year');
        // the months shown are those in which the aggregate's rate is
        // published; in a flash month the rates come out before the index
        // levels, so the breakdown of the last month can still be missing
        const inRange = series => [...(series?.keys() || [])]
            .filter(month => month >= start && (!to || month <= to)).sort();
        const months = inRange(rates.get(top));
        if (months.length === 0) throw new Error(`No rate data for ${top} in ${geo}.`);
        if (inRange(idx.get(top)).length === 0) throw new Error(`No index data for ${top} in ${geo}.`);
        // without a published weight the rate of the aggregate cannot be shared out
        if (months.every(month => weightShare(weights, top, selected, Number(month.slice(0, 4))) === null)) {
            throw new Error(`No published weight for ${top} in ${geo}.`);
        }

        const result = computeContributions({
            idx, weights, top, selected, children: directChildren(hierarchy, top),
            metric: METRICS.find(item => item.code === metric).kind, months
        });
        const lined = reconcile({ rates, weights, top, selected, months, contributions: result.contributions });
        currentResult = {
            geo, top, selected, metric, months, rates, weights,
            result: { ...result, contributions: lined.contributions },
            others: lined.others,
            // "Others" exists only where the sub-components do not carry the whole weight
            showOthers: [...lined.complete.values()].some(carries => !carries),
            complete: lined.complete,
            largestAdjustment: lined.largestAdjustment
        };

        renderOutput();
        UI.status.innerText = `Loaded ${months.length} periods.`
            + (from < FIRST_MONTH ? ` Contributions start in ${FIRST_MONTH}.` : '');
        UI.btnExport.disabled = false;

    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    } finally {
        UI.btnQuery.disabled = false;
    }
});

function renderOutput() {
    const { top, selected, months, rates, result, others, showOthers } = currentResult;

    const topRate = `${label(top)} (rate)`;
    const columns = selected.map(code => ({ label: `${label(code)} (contribution)`, values: result.contributions.get(code) }));
    if (showOthers) columns.push({ label: 'Others (contribution)', values: others });

    currentData = months.map((month, index) => {
        const row = { 'Time Period': month, [topRate]: known(rates.get(top)?.get(month)) };
        columns.forEach(column => { row[column.label] = known(column.values[index]); });
        return row;
    });

    renderTable([topRate, ...columns.map(column => column.label)]);
    renderChart();
    renderInfo();
}

function renderTable(columns) {
    const head = document.createElement('tr');
    ['Time Period', ...columns].forEach(name => {
        const th = document.createElement('th');
        th.textContent = name;
        head.appendChild(th);
    });
    UI.tableHead.replaceChildren(head);
    UI.tbody.replaceChildren();

    // newest first, like the other pages
    [...currentData].reverse().forEach(row => {
        const tr = document.createElement('tr');
        [row['Time Period'], ...columns.map(column => row[column] !== null ? fixed(row[column]) : '-')].forEach((text, index) => {
            const cell = document.createElement(index === 0 ? 'strong' : 'span');
            cell.textContent = text;
            const td = document.createElement('td');
            td.appendChild(cell);
            tr.appendChild(td);
        });
        UI.tbody.appendChild(tr);
    });
}

function renderChart() {
    if (myChartRef.value) myChartRef.value.destroy();

    const { geo, top, selected, metric, months, rates, result, others, showOthers } = currentResult;
    const metricName = METRICS.find(item => item.code === metric).short;
    const isDarkMode = document.documentElement.getAttribute('data-theme') === 'dark';
    Chart.defaults.color = isDarkMode ? '#e9e9e9' : '#666';
    const outlineColor = getComputedStyle(document.documentElement).getPropertyValue('--text-color').trim();

    const stacked = { stack: 'contributions', categoryPercentage: 0.9, barPercentage: 0.7 };

    myChartRef.value = new Chart(UI.ctx, {
        type: 'bar',
        data: {
            labels: months,
            datasets: [
                {
                    // invisible: it feeds the legend, the tooltip and the y-axis
                    // range, while rateOutline draws the outline itself
                    type: 'line',
                    stack: 'rate',
                    label: `${top} (rate)`,
                    text: `${label(top)} (rate)`,
                    data: months.map(month => known(rates.get(top)?.get(month))),
                    showLine: false,
                    pointRadius: 0,
                    pointHoverRadius: 0,
                    borderColor: outlineColor,
                    borderWidth: 2,
                    backgroundColor: 'transparent'
                },
                // the legend shows codes only, to keep the plot area tall;
                // tooltips spell the names out
                ...selected.map((code, index) => ({
                    label: code,
                    text: label(code),
                    data: result.contributions.get(code),
                    ...stacked,
                    backgroundColor: SERIES_COLORS[index % SERIES_COLORS.length]
                })),
                ...(showOthers ? [{ label: 'Others', text: 'Others', data: others, ...stacked, backgroundColor: OTHERS_COLOR }] : [])
            ]
        },
        plugins: [rateOutline],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                title: {
                    display: true,
                    text: `Contribution to the ${metricName} rate of ${label(top)} — ${geo}`,
                    font: { size: 16 }
                },
                legend: { position: 'bottom' },
                tooltip: {
                    callbacks: {
                        label: context => context.parsed.y === null
                            ? `${context.dataset.text}: n/a`
                            : `${context.dataset.text}: ${fixed(context.parsed.y)} pp`
                    }
                }
            },
            scales: {
                x: { stacked: true, ticks: { maxRotation: 0, autoSkip: true }, grid: { display: false } },
                y: { stacked: true, title: { display: true, text: 'percentage points' } }
            }
        }
    });
}

function renderInfo() {
    const { geo, top, selected, months, weights, result, complete, showOthers, largestAdjustment } = currentResult;
    const notes = [];

    const year = Number(months[months.length - 1].slice(0, 4));
    const share = weightShare(weights, top, selected, year);
    if (!showOthers) {
        notes.push(`The selected sub-components carry the whole weight of the aggregate, so the difference to its published rate (at most ${fixed(largestAdjustment)} pp) is spread over them.`);
    } else if (share !== null) {
        notes.push(`Selected sub-components hold ${(100 * share).toFixed(1)}% of the aggregate's published weight in ${year}; the rest of the rate is shown as "Others".`);
        // the weights can add up in some years and not in others
        const years = [...complete].filter(([, carries]) => carries).map(([year]) => year);
        if (years.length > 0) notes.push(`In ${years.join(', ')} they add up to the aggregate's, so no "Others" is shown for those months.`);
    }

    const gaps = [...result.missing.entries()].filter(([, count]) => count > 0);
    if (gaps.length > 0) {
        notes.push(`No index levels published in ${geo} for some months of: ${gaps.map(([code]) => code).join(', ')}.`);
    }

    UI.info.innerText = notes.join(' ');
}

UI.btnExport.addEventListener('click', () => {
    const { geo, top, metric } = currentResult;
    exportToExcel(currentData, `hicp_contributions_${geo}_${top}_${metric}.xlsx`);
});

init();
