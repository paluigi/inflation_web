"""
Download the commodity prices that the ECB compiles for the euro area from the
ECB Data Portal via SDMX API. No credentials are needed.

Two dataflows of the business cycle statistics (data structure ECB_BCS1) carry
them, both for the euro area 21 (fixed composition as of 1 January 2026):
  - NEC: non-energy commodity price index, in euro, weighted with the imports
    or with the uses of the euro area
  - AGR: farm-gate and wholesale market prices, in euro, which the ECB labels
    as experimental data
The euro area 20 versions (REF_AREA I9) are not downloaded.

The ECB publishes only the index. One Parquet file is written, with one row per
series, metric and month and four columns: series, metric, month and value. The
metric INX is the index level as delivered; the others are computed from each
index:
  - MOM: month-on-month rate of change, 100 * (I_t / I_t-1 - 1)
  - YOY: year-on-year rate of change, 100 * (I_t / I_t-12 - 1)
The names of the series and of the metrics are written as two dictionaries for
the dropdowns of the dashboard.
"""

import csv
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import sdmx
from sdmx.exceptions import HTTPError
from tenacity import retry, stop_after_attempt, wait_random_exponential

# ===========================
# CONFIGURATION
# ===========================

OUTPUT_DIR = Path("src", "assets", "data")
MAPS_DIR = Path("src", "assets", "maps")
DATA_FILE = OUTPUT_DIR / "ecb_commodities_data.parquet"
SERIES_MAP_FILE = MAPS_DIR / "ecb_commodities_series.csv"
METRIC_MAP_FILE = MAPS_DIR / "ecb_commodities_metric.csv"
UPDATE_FILE = Path("src", "assets", "ecb_commodities_last_update.txt")

FREQ = "M"
AREA_KEY = "I10"  # Euro area 21 (fixed composition) as of 1 January 2026
ADJUSTMENT_KEY = "N"  # neither seasonally nor working day adjusted
DATA_PROVIDER_KEY = "4F0"  # European Central Bank
TRANSFORMATION_KEY = "N"  # non transformed data
UNIT_KEY = "IX"  # index
TIME_DIMENSION = "TIME_PERIOD"
REQUEST_TIMEOUT = 120

SERIES_COLUMN = "series"
INDICATOR_COLUMN = "indicator"

# The eleven series, each a dataflow, a weighting concept and a commodity class
# of the ECB. The code is the one of the dashboard; the name is the short one
# shown there, as the titles of the ECB repeat the currency and the area
SERIES = {
    ("NEC", "ECPE", "CTOTNE"): ("NEC_TOT_IW", "NEC: Total, import-weighted"),
    ("NEC", "UWIE", "CTOTNE"): ("NEC_TOT_UW", "NEC: Total, use-weighted"),
    ("NEC", "ECPE", "CFOOD0"): ("NEC_FOOD_IW", "NEC: Food, import-weighted"),
    ("NEC", "UWIE", "CFOOD0"): ("NEC_FOOD_UW", "NEC: Food, use-weighted"),
    ("NEC", "ECPE", "CNFOOD"): ("NEC_NFD_IW", "NEC: Non-food, import-weighted"),
    ("NEC", "UWIE", "CNFOOD"): ("NEC_NFD_UW", "NEC: Non-food, use-weighted"),
    ("AGR", "AGRI", "X00000"): ("FGW_TOT", "Farm-gate & wholesale: Total"),
    ("AGR", "AGRI", "XMEAT0"): ("FGW_MEAT", "Farm-gate & wholesale: Meat"),
    ("AGR", "AGRI", "XCEREA"): ("FGW_CEREALS", "Farm-gate & wholesale: Cereals"),
    ("AGR", "AGRI", "XOILS0"): ("FGW_OILS", "Farm-gate & wholesale: Oils"),
    ("AGR", "AGRI", "XDAIR0"): ("FGW_DAIRY", "Farm-gate & wholesale: Dairy"),
}

# The metrics stored for each series: the index, then the rates computed from it
METRICS = {
    "INX": "Index",
    "MOM": "Month-on-month rate (m/m)",
    "YOY": "Year-on-year rate (y/y)",
}


# ===========================
# SDMX CLIENT
# ===========================

client = sdmx.Client("ECB")


# ===========================
# DATA STRUCTURE
# ===========================


def load_dsd(dataflow_id):
    """Data structure of a dataflow.

    The ECB names the data structure after the data collection (ECB_BCS1), not
    after the dataflow: it is the dataflow query with references=all that
    returns it.
    """
    print(f"Downloading data structure of {dataflow_id}...")
    try:
        dataflow = client.get(
            resource_type="dataflow",
            resource_id=dataflow_id,
            params={"references": "all"},
            timeout=REQUEST_TIMEOUT,
        ).dataflow[dataflow_id]
        dsd = dataflow.structure
        if dsd.is_external_reference:
            dsd = client.get(resource=dsd, timeout=REQUEST_TIMEOUT).structure[dsd.id]
    except Exception as e:  # noqa: BLE001 — reported as one readable error
        raise RuntimeError(f"Failed to download DSD: {e}")
    return dsd


def find_dimensions(dsd):
    """Id of each dimension, by role, found case-insensitively."""
    dimensions = list(dsd.dimensions.components)
    return {
        "freq": next(d.id for d in dimensions if d.id.lower() == "freq"),
        "area": next(d.id for d in dimensions if d.id.lower() == "ref_area"),
        "adjustment": next(d.id for d in dimensions if d.id.lower() == "adjustment"),
        "concept": next(d.id for d in dimensions if "concept" in d.id.lower()),
        "class": next(d.id for d in dimensions if "class" in d.id.lower()),
        "provider": next(d.id for d in dimensions if "provider" in d.id.lower()),
        "transformation": next(
            d.id for d in dimensions if "transformation" in d.id.lower()
        ),
        "unit": next(d.id for d in dimensions if "unit" in d.id.lower()),
    }


# ===========================
# DOWNLOAD FUNCTION
# ===========================


@retry(
    stop=stop_after_attempt(7),
    wait=wait_random_exponential(multiplier=1, max=60),
    reraise=True,
)
def download_data(dataflow_id, dsd, dims):
    """Download the series of a dataflow, all in one request, and return a
    DataFrame."""

    keys = [key for key in SERIES if key[0] == dataflow_id]
    # The request is the product of the concepts and of the classes of the
    # series: exactly the series listed, for both dataflows
    key = {
        dims["freq"]: FREQ,
        dims["area"]: AREA_KEY,
        dims["adjustment"]: ADJUSTMENT_KEY,
        dims["concept"]: "+".join(dict.fromkeys(k[1] for k in keys)),
        dims["class"]: "+".join(dict.fromkeys(k[2] for k in keys)),
        dims["provider"]: DATA_PROVIDER_KEY,
        dims["transformation"]: TRANSFORMATION_KEY,
        dims["unit"]: UNIT_KEY,
    }

    response = client.get(
        resource_type="data",
        resource_id=dataflow_id,
        key=key,
        dsd=dsd,
        params={"dimensionAtObservation": TIME_DIMENSION},
        timeout=REQUEST_TIMEOUT,
    )

    data = response.data

    if data is None:
        print("No data found.")
        return None

    df = sdmx.to_pandas(data)

    if df is None or df.empty:
        print("Empty dataset.")
        return None

    df = df.reset_index()
    # A month without a value arrives as an observation without one
    df = df.dropna(subset=["value"])
    if df.empty:
        print("No observation with a value.")
        return None

    print(f"Downloaded {len(df)} observations")
    time.sleep(0.3)
    return df


def label_series(df, dataflow_id, dims):
    """Series, month and value of the rows of a dataflow: the series is the
    code of the dashboard, in place of the two codes of the ECB."""

    codes = {
        (concept, item): code
        for (dataflow, concept, item), (code, _) in SERIES.items()
        if dataflow == dataflow_id
    }
    keys = list(zip(df[dims["concept"]], df[dims["class"]], strict=True))
    unknown = sorted(set(keys) - set(codes))
    if unknown:
        print(
            f"WARNING: {len(unknown)} series of {dataflow_id} are not in the "
            f"list and are skipped: {unknown}"
        )

    levels = df[[TIME_DIMENSION, "value"]].copy()
    levels.insert(0, SERIES_COLUMN, [codes.get(key) for key in keys])
    return levels.dropna(subset=[SERIES_COLUMN])


# ===========================
# RATES
# ===========================


def rate_of_change(level):
    """Month-on-month and year-on-year rate of change of an index, in per
    cent."""

    return {
        "MOM": 100 * (level / level.shift(1) - 1),
        "YOY": 100 * (level / level.shift(12) - 1),
    }


def compute_rates(levels):
    """Rates of every series, in long format."""
    columns = [SERIES_COLUMN, INDICATOR_COLUMN, TIME_DIMENSION, "value"]
    frames = []

    for code, group in levels.groupby(SERIES_COLUMN, sort=True):
        # One value per month on a complete calendar, so that a month without a
        # value breaks the rates
        period = pd.PeriodIndex(group[TIME_DIMENSION], freq="M")
        level = pd.Series(group["value"].to_numpy(), index=period)
        level = level.reindex(pd.period_range(period.min(), period.max(), freq="M"))

        frame = pd.DataFrame(rate_of_change(level))
        frame.index.name = TIME_DIMENSION
        frame = frame.reset_index()
        frame[TIME_DIMENSION] = frame[TIME_DIMENSION].astype(str)
        frame = frame.melt(
            id_vars=TIME_DIMENSION, var_name=INDICATOR_COLUMN, value_name="value"
        )
        frame = frame.dropna(subset=["value"])
        frame.insert(0, SERIES_COLUMN, code)
        frames.append(frame[columns])

    rates = pd.concat(frames, ignore_index=True)
    return rates.sort_values(columns[:2] + [TIME_DIMENSION]).reset_index(drop=True)


# ===========================
# REPORT
# ===========================


def print_coverage(levels):
    """What the ECB returned: period and observations of each series."""
    missing = []
    print("\n=== Series ===")
    for code, name in SERIES.values():
        series = levels[levels[SERIES_COLUMN] == code]
        if series.empty:
            missing.append(code)
            print(f"  {code} {name}: not returned by the ECB")
            continue
        periods = series[TIME_DIMENSION]
        print(
            f"  {code} {name}: {len(series)} obs, "
            f"{periods.min()} to {periods.max()}"
        )
    if missing:
        print(
            f"\nWARNING: {len(missing)} of the {len(SERIES)} series not returned: "
            f"{', '.join(missing)}"
        )


def print_headline(data):
    """Last three months of the two totals: index and rates."""
    names = dict(SERIES.values())
    for code in ("NEC_TOT_IW", "FGW_TOT"):
        table = (
            data[data[SERIES_COLUMN] == code]
            .pivot(index=TIME_DIMENSION, columns=INDICATOR_COLUMN, values="value")
            .tail(3)
        )
        print(f"\n=== {names[code]} ({code}): last 3 months ===")
        print(table.to_string(float_format=lambda value: f"{value:.2f}"))


# ===========================
# MAIN
# ===========================


def save_parquet(df, path):
    """Replace a file only once the new one is completely written."""
    tmp = path.with_name(path.name + ".tmp")
    df.to_parquet(tmp, index=False, engine="pyarrow")
    tmp.replace(path)


def save_map(entries, path):
    """Write a code,name dictionary for the dropdowns of the dashboard."""
    df = pd.DataFrame(entries.items(), columns=["code", "name"])
    df.to_csv(path, index=False, quoting=csv.QUOTE_ALL)
    print(f"Saved {len(df)} entries to {path}")


def main():
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    MAPS_DIR.mkdir(parents=True, exist_ok=True)

    frames = []
    for dataflow_id in dict.fromkeys(key[0] for key in SERIES):
        dsd = load_dsd(dataflow_id)
        dims = find_dimensions(dsd)
        print(f"  Dimensions: {[d.id for d in dsd.dimensions.components]}")

        print(f"\nDownloading the series of {dataflow_id}...")
        try:
            df = download_data(dataflow_id, dsd, dims)
        except HTTPError as e:
            status = getattr(e.response, "status_code", None)
            raise RuntimeError(
                f"Failed to download {dataflow_id}: HTTP {status}"
            ) from e
        except OSError as e:  # connection, SSL, timeout
            raise RuntimeError(f"Cannot reach the ECB: {e}") from e

        if df is None:
            raise RuntimeError(
                f"No data downloaded from {dataflow_id}: check the dataflow "
                "and its key values."
            )

        frames.append(label_series(df, dataflow_id, dims))

    # The index levels are the metric INX of the same table as the rates
    levels = pd.concat(frames, ignore_index=True)
    levels = levels.drop_duplicates(keep="last")
    levels = levels.sort_values([SERIES_COLUMN, TIME_DIMENSION]).reset_index(drop=True)
    levels.insert(1, INDICATOR_COLUMN, "INX")

    print_coverage(levels)

    data = pd.concat(
        [levels, compute_rates(levels.drop(columns=INDICATOR_COLUMN))],
        ignore_index=True,
    )
    data = data.sort_values(
        [SERIES_COLUMN, INDICATOR_COLUMN, TIME_DIMENSION]
    ).reset_index(drop=True)

    save_parquet(data, DATA_FILE)
    print(
        f"\nSaved {len(data)} rows to {DATA_FILE}: {len(levels)} index levels "
        f"and {len(data) - len(levels)} rates, {data[INDICATOR_COLUMN].nunique()} metrics"
    )
    save_map(dict(SERIES.values()), SERIES_MAP_FILE)
    save_map(METRICS, METRIC_MAP_FILE)

    now = datetime.now(ZoneInfo("Europe/Rome"))
    UPDATE_FILE.write_text(now.strftime("%Y-%m-%d %H:%M %Z"))
    print(f"Saved last update date to {UPDATE_FILE}")

    print_headline(data)
    print("\nAll processing complete.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nInterrupted: nothing written.")
        raise SystemExit(130)
