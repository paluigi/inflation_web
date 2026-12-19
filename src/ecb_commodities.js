import {
    registerServiceWorker, initDuckDB, fetchCSV, initSelect,
    parseDateBoundary, renderOutput, initThemeToggle, initNavDropdown,
    setActiveNavLink, exportToExcel, queryDataFile
} from './common.js';

const DATA_FILE = 'ecb_commodities_data.parquet';

const myChartRef = { value: null };
let currentData = [];
const maps = { series: {}, metric: {} };

const UI = {
    btnQuery: document.getElementById('btn-query'),
    btnExport: document.getElementById('btn-export'),
    status: document.getElementById('status'),
    tbody: document.querySelector('#data-table tbody'),
    tableHead: document.querySelector('#data-table thead'),
    ctx: document.getElementById('myChart').getContext('2d'),
    series: null, metric: null
};

async function init() {
    try {
        registerServiceWorker();
        initThemeToggle(myChartRef);
        initNavDropdown();
        setActiveNavLink('ecb-commodities');

        const { db, conn } = await initDuckDB();
        UI._db = db;
        UI._conn = conn;

        fetch('./assets/ecb_commodities_last_update.txt', { cache: 'no-store' })
            .then(res => res.ok ? res.text() : "Unknown")
            .then(text => document.getElementById('last-update').innerText = `Last Update: ${text}`)
            .catch(() => {});

        UI.status.innerText = "Loading dictionaries...";
        const [seriesData, metricData] = await Promise.all([
            fetchCSV('./assets/maps/ecb_commodities_series.csv'),
            fetchCSV('./assets/maps/ecb_commodities_metric.csv')
        ]);

        UI.series = initSelect('#cm-series', seriesData, 'series', true, maps);
        UI.metric = initSelect('#cm-metric', metricData, 'metric', false, maps);

        if (seriesData.length > 0) UI.series.setValue('NEC_TOT_IW');
        if (metricData.length > 0) UI.metric.setValue('YOY');

        UI.status.innerText = "Engine Ready.";
        UI.btnQuery.disabled = false;
    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    }
}

UI.btnQuery.addEventListener('click', async () => {
    UI.status.innerText = "Querying Data...";
    UI.btnQuery.disabled = true;

    try {
        const series = UI.series.getValue();
        const metric = UI.metric.getValue();
        if (series.length === 0 || !metric) throw new Error("Please select at least one series and a metric.");

        const dFrom = parseDateBoundary(document.getElementById('date-from').value, false);
        const dTo = parseDateBoundary(document.getElementById('date-to').value, true);

        // Pivot values are passed as an explicit IN list: a dynamic ON makes DuckDB
        // create a temporary enum type (__pivot_enum_0_0) that intermittently fails
        // with "Catalog Error" when the query is re-run on the same connection.
        const pivotList = [...series].sort().map(v => `'${v}'`).join(',');

        // One metric for several series: one line per series.
        const whereClauses = [`indicator = '${metric}'`, `series IN (${pivotList})`];
        if (dFrom) whereClauses.push(`TIME_PERIOD >= '${dFrom}'`);
        if (dTo) whereClauses.push(`TIME_PERIOD <= '${dTo}'`);

        const query = `
            PIVOT (
                SELECT TIME_PERIOD as date, series, CAST(value AS FLOAT) as value
                FROM read_parquet('${DATA_FILE}')
                WHERE ${whereClauses.join(' AND ')}
            )
            ON series IN (${pivotList})
            USING first(value)
            ORDER BY date ASC
        `;

        const result = await queryDataFile(UI._db, UI._conn, DATA_FILE, query);
        const rawData = result.toArray().map(r => r.toJSON());

        currentData = rawData.map(row => {
            const newRow = { 'Time Period': row.date };
            for (const key in row) {
                if (key !== 'date') {
                    newRow[maps.series[key] || key] = row[key];
                }
            }
            return newRow;
        });

        renderOutput(currentData, `${maps.metric[metric]} — Euro area (ECB commodity prices)`,
            'series', maps, 'series', UI.tbody, UI.tableHead, UI.ctx, myChartRef);
        UI.status.innerText = `Loaded ${currentData.length} periods.`;
        UI.btnExport.disabled = currentData.length === 0;

    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    } finally {
        UI.btnQuery.disabled = false;
    }
});

UI.btnExport.addEventListener('click', () => {
    exportToExcel(currentData, "ecb_commodities_data.xlsx");
});

init();
