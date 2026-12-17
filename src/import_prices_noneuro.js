import {
    registerServiceWorker, initDuckDB, fetchCSV, initSelect,
    parseDateBoundary, renderOutput, initThemeToggle, initTabs, initNavDropdown,
    setActiveNavLink, exportToExcel
} from './common.js';
import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.28.0/+esm';

const myChartRef = { value: null };
let currentData = [];
let activeTab = 'tab1';
const maps = { geo: {}, cpa21: {}, unit: {} };

const UI = {
    btnQuery: document.getElementById('btn-query'),
    btnExport: document.getElementById('btn-export'),
    status: document.getElementById('status'),
    tbody: document.querySelector('#data-table tbody'),
    tableHead: document.querySelector('#data-table thead'),
    ctx: document.getElementById('myChart').getContext('2d'),
    t1Cpa: null, t1Geo: null, t2Geo: null, t2Cpa: null, sharedUnit: null
};

async function init() {
    try {
        registerServiceWorker();
        initThemeToggle(myChartRef);
        initTabs();
        initNavDropdown();
        setActiveNavLink('import-prices-noneuro');

        const { db, conn } = await initDuckDB();
        UI._db = db;
        UI._conn = conn;

        fetch('./assets/import_prices_noneuro_last_update.txt', { cache: 'no-store' })
            .then(res => res.ok ? res.text() : "Unknown")
            .then(text => document.getElementById('last-update').innerText = `Last Update: ${text}`)
            .catch(() => {});

        UI.status.innerText = "Loading dictionaries...";
        const [geoData, cpaData, unitData] = await Promise.all([
            fetchCSV('./assets/maps/geo_import_prices_noneuro.csv'),
            fetchCSV('./assets/maps/cpa21_noneuro.csv'),
            fetchCSV('./assets/maps/unit_import_prices.csv')
        ]);

        UI.t1Cpa = initSelect('#t1-cpa', cpaData, 'cpa21', false, maps);
        UI.t1Geo = initSelect('#t1-geo', geoData, 'geo', true, maps);
        UI.t2Geo = initSelect('#t2-geo', geoData, 'geo', false, maps);
        UI.t2Cpa = initSelect('#t2-cpa', cpaData, 'cpa21', true, maps);
        UI.sharedUnit = initSelect('#shared-unit', unitData, 'unit', false, maps);

        if (cpaData.length > 0) UI.t1Cpa.setValue(cpaData[1].code);
        if (unitData.length > 0) UI.sharedUnit.setValue(unitData[1].code);

        UI.status.innerText = "Engine Ready.";
        UI.btnQuery.disabled = false;
    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    }
}

document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
        activeTab = tab.getAttribute('data-target');
    });
});

UI.btnQuery.addEventListener('click', async () => {
    UI.status.innerText = "Querying Data...";
    UI.btnQuery.disabled = true;

    try {
        const unit = UI.sharedUnit.getValue();
        const dFrom = parseDateBoundary(document.getElementById('date-from').value, false);
        const dTo = parseDateBoundary(document.getElementById('date-to').value, true);

        let whereClauses = [`UNIT = '${unit}'`];
        let singleTitleName = "";
        let groupDimension = "";
        let pivotValues = [];

        if (activeTab === 'tab1') {
            const cpa = UI.t1Cpa.getValue();
            const geos = UI.t1Geo.getValue();
            if (!cpa || geos.length === 0) throw new Error("Please select a CPA 2.1 activity and at least one Geo.");

            singleTitleName = maps.cpa21[cpa];
            groupDimension = "geo";

            whereClauses.push(`cpa2_1 = '${cpa}'`);
            whereClauses.push(`geo IN (${geos.map(g => `'${g}'`).join(',')})`);
            pivotValues = geos;
        } else {
            const geo = UI.t2Geo.getValue();
            const cpas = UI.t2Cpa.getValue();
            if (!geo || cpas.length === 0) throw new Error("Please select a Geo and at least one CPA 2.1 activity.");

            singleTitleName = maps.geo[geo];
            groupDimension = "cpa2_1";

            whereClauses.push(`geo = '${geo}'`);
            whereClauses.push(`cpa2_1 IN (${cpas.map(c => `'${c}'`).join(',')})`);
            pivotValues = cpas;
        }

        if (dFrom) whereClauses.push(`TIME_PERIOD >= '${dFrom}'`);
        if (dTo) whereClauses.push(`TIME_PERIOD <= '${dTo}'`);

        // Pivot values are passed as an explicit IN list: a dynamic ON makes DuckDB
        // create a temporary enum type (__pivot_enum_0_0) that intermittently fails
        // with "Catalog Error" when the query is re-run on the same connection.
        const pivotList = [...pivotValues].sort().map(v => `'${v}'`).join(',');

        const parquetUrl = new URL('./assets/data/import_prices_noneuro_data.parquet', window.location.href).href;
        await UI._db.registerFileURL('import_prices_noneuro_data.parquet', parquetUrl, duckdb.DuckDBDataProtocol.HTTP, false);

        const query = `
            PIVOT (
                SELECT TIME_PERIOD as date, ${groupDimension}, CAST(value AS FLOAT) as value
                FROM read_parquet('import_prices_noneuro_data.parquet')
                WHERE ${whereClauses.join(' AND ')}
            )
            ON ${groupDimension} IN (${pivotList})
            USING first(value)
            ORDER BY date ASC
        `;

        const result = await UI._conn.query(query);
        const rawData = result.toArray().map(r => r.toJSON());

        const mapToUse = groupDimension === 'geo' ? maps.geo : maps.cpa21;
        currentData = rawData.map(row => {
            const newRow = { 'Time Period': row.date };
            for (const key in row) {
                if (key !== 'date') {
                    const descriptiveName = mapToUse[key] || key;
                    newRow[descriptiveName] = row[key];
                }
            }
            return newRow;
        });

        renderOutput(currentData, singleTitleName, groupDimension, maps,
            groupDimension === 'geo' ? 'geo' : 'cpa21',
            UI.tbody, UI.tableHead, UI.ctx, myChartRef);
        UI.status.innerText = `Loaded ${currentData.length} periods.`;
        UI.btnExport.disabled = false;

    } catch (err) {
        console.error(err);
        UI.status.innerText = "Error: " + err.message;
    } finally {
        UI.btnQuery.disabled = false;
    }
});

UI.btnExport.addEventListener('click', () => {
    exportToExcel(currentData, "import_prices_noneuro_data.xlsx");
});

init();
