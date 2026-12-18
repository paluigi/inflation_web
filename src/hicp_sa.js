import {
    registerServiceWorker, initDuckDB, fetchCSV, initSelect,
    parseDateBoundary, renderOutput, initThemeToggle, initNavDropdown,
    setActiveNavLink, exportToExcel, queryDataFile
} from './common.js';

const DATA_FILE = 'hicp_sa_data.parquet';

const myChartRef = { value: null };
let currentData = [];
const maps = { item: {}, indicator: {} };

const UI = {
    btnQuery: document.getElementById('btn-query'),
    btnExport: document.getElementById('btn-export'),
    status: document.getElementById('status'),
    tbody: document.querySelector('#data-table tbody'),
    tableHead: document.querySelector('#data-table thead'),
    ctx: document.getElementById('myChart').getContext('2d'),
    item: null, indicator: null
};

async function init() {
    try {
        registerServiceWorker();
        initThemeToggle(myChartRef);
        initNavDropdown();
        setActiveNavLink('hicp-sa');

        const { db, conn } = await initDuckDB();
        UI._db = db;
        UI._conn = conn;

        fetch('./assets/hicp_sa_last_update.txt', { cache: 'no-store' })
            .then(res => res.ok ? res.text() : "Unknown")
            .then(text => document.getElementById('last-update').innerText = `Last Update: ${text}`)
            .catch(() => {});

        UI.status.innerText = "Loading dictionaries...";
        const [itemData, indicatorData] = await Promise.all([
            fetchCSV('./assets/maps/hicp_sa_item.csv'),
            fetchCSV('./assets/maps/hicp_sa_indicator.csv')
        ]);

        UI.item = initSelect('#sa-item', itemData, 'item', true, maps);
        UI.indicator = initSelect('#sa-indicator', indicatorData, 'indicator', false, maps);

        if (itemData.length > 0) UI.item.setValue('000000');
        if (indicatorData.length > 0) UI.indicator.setValue('ANN_12M');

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
        const items = UI.item.getValue();
        const indicator = UI.indicator.getValue();
        if (items.length === 0 || !indicator) throw new Error("Please select at least one aggregate and a metric.");

        const dFrom = parseDateBoundary(document.getElementById('date-from').value, false);
        const dTo = parseDateBoundary(document.getElementById('date-to').value, true);

        // Pivot values are passed as an explicit IN list: a dynamic ON makes DuckDB
        // create a temporary enum type (__pivot_enum_0_0) that intermittently fails
        // with "Catalog Error" when the query is re-run on the same connection.
        const pivotList = [...items].sort().map(v => `'${v}'`).join(',');

        // One metric for several aggregates: one series per aggregate.
        const whereClauses = [`indicator = '${indicator}'`, `ICP_ITEM IN (${pivotList})`];
        if (dFrom) whereClauses.push(`TIME_PERIOD >= '${dFrom}'`);
        if (dTo) whereClauses.push(`TIME_PERIOD <= '${dTo}'`);

        const query = `
            PIVOT (
                SELECT TIME_PERIOD as date, ICP_ITEM, CAST(value AS FLOAT) as value
                FROM read_parquet('${DATA_FILE}')
                WHERE ${whereClauses.join(' AND ')}
            )
            ON ICP_ITEM IN (${pivotList})
            USING first(value)
            ORDER BY date ASC
        `;

        const result = await queryDataFile(UI._db, UI._conn, DATA_FILE, query);
        const rawData = result.toArray().map(r => r.toJSON());

        currentData = rawData.map(row => {
            const newRow = { 'Time Period': row.date };
            for (const key in row) {
                if (key !== 'date') {
                    newRow[maps.item[key] || key] = row[key];
                }
            }
            return newRow;
        });

        renderOutput(currentData, `${maps.indicator[indicator]} — Euro area (seasonally adjusted HICP)`,
            'ICP_ITEM', maps, 'item', UI.tbody, UI.tableHead, UI.ctx, myChartRef);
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
    exportToExcel(currentData, "hicp_sa_data.xlsx");
});

init();
