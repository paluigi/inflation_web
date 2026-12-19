"""
Download the working-day and seasonally adjusted HICP of the euro area from the
ECB Data Portal via SDMX API. No credentials are needed.

The ECB dataflow HICP (data structure ECB_ICP3, index 2025 = 100) carries, next
to the official HICP published by Eurostat, the working-day and seasonally
adjusted indices compiled by the ECB (ADJUSTMENT Y, DATA_PROVIDER 4F0). Fifteen
of them are published for the euro area, from the total to its aggregates.

One Parquet file is written, with one row per series, metric and month: four
columns, the series, the metric, the month and the value (the other dimensions
of the key are the same in every row and are not stored). The metric INX is the
index level as delivered; the others are computed from each index (a port of
Produce_Indicators.m):
  - ANN_1M, ANN_3M, ANN_6M, ANN_12M: annualised rate of change of the index over
    1, 3 and 6 months, and its 12-month rate
  - MOM_3M, MOM_6M: annualised rate of change of the trailing 3- and 6-month
    average of the index, against 3 and 6 months earlier
  - KERN_A0 .. KERN_A4: 12-month rate with kernel weights 12 * i^a / sum(k^a)
    that increase towards the most recent month (i = 12); KERN_A0 is the
    12-month rate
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
DATA_FILE = OUTPUT_DIR / "hicp_sa_data.parquet"
ITEM_MAP_FILE = MAPS_DIR / "hicp_sa_item.csv"
INDICATOR_MAP_FILE = MAPS_DIR / "hicp_sa_indicator.csv"
UPDATE_FILE = Path("src", "assets", "hicp_sa_last_update.txt")

DATAFLOW_ID = "HICP"
FREQ = "M"
AREA_KEY = "U2"  # Euro area (changing composition)
ADJUSTMENT_KEY = "Y"  # working-day and seasonally adjusted
DATA_PROVIDER_KEY = "4F0"  # the adjusted indices are compiled by the ECB
ICP_SUFFIX_KEY = "INX"
TIME_DIMENSION = "TIME_PERIOD"
REQUEST_TIMEOUT = 120

# The fifteen working-day and seasonally adjusted series that the ECB publishes
# for the euro area, in its own codes and with its own names
ITEMS = {
    "000000": "Total",
    "X02300": "Total excluding tobacco",
    "XE0000": "Total excluding energy",
    "XEF000": "Total excluding energy, food, alcohol and tobacco",
    "XEFUN0": "Total excluding energy and unprocessed food",
    "NRGY00": "Energy",
    "FOOD00": "Food including alcohol and tobacco",
    "FOODPR": "Processed food including alcohol and tobacco",
    "FOODUN": "Unprocessed food",
    "011600": "Fruits and nuts (ND)",
    "011700": "Vegetables, tubers, plantains, cooking bananas and pulses (ND)",
    "GOODS0": "Goods (overall index excluding services)",
    "IGOODS": "Industrial goods",
    "IGXE00": "Non-energy industrial goods",
    "SERV00": "Services (overall index excluding goods)",
}

# The metrics stored for each series: the index, then the indicators
INDICATORS = {
    "INX": "Index",
    "ANN_1M": "Annualised 1-month rate",
    "ANN_3M": "Annualised 3-month rate",
    "ANN_6M": "Annualised 6-month rate",
    "ANN_12M": "12-month rate (y/y)",
    "MOM_3M": "Momentum, 3-month average",
    "MOM_6M": "Momentum, 6-month average",
    "KERN_A0": "Kernel a = 0 (12-month rate)",
    "KERN_A1": "Kernel a = 1",
    "KERN_A2": "Kernel a = 2",
    "KERN_A3": "Kernel a = 3",
    "KERN_A4": "Kernel a = 4",
}

KERNEL_EXPONENTS = (0, 1, 2, 3, 4)


# ===========================
# SDMX CLIENT
# ===========================

client = sdmx.Client("ECB")


# ===========================
# DATA STRUCTURE
# ===========================


def load_dsd():
    """Data structure of the HICP dataflow.

    The ECB names the data structure after the data collection (ECB_ICP3), not
    after the dataflow: it is the dataflow query with references=all that
    returns it.
    """
    print("Downloading data structure...")
    try:
        dataflow = client.get(
            resource_type="dataflow",
            resource_id=DATAFLOW_ID,
            params={"references": "all"},
            timeout=REQUEST_TIMEOUT,
        ).dataflow[DATAFLOW_ID]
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
        "item": next(d.id for d in dimensions if "item" in d.id.lower()),
        "provider": next(d.id for d in dimensions if "provider" in d.id.lower()),
        "suffix": next(d.id for d in dimensions if "suffix" in d.id.lower()),
    }


def series_key(dims):
    """Column that identifies a series. The area, the adjustment, the data
    provider and the suffix are the same in every row and are not stored."""
    return [dims["item"]]


# ===========================
# DOWNLOAD FUNCTION
# ===========================


@retry(
    stop=stop_after_attempt(7),
    wait=wait_random_exponential(multiplier=1, max=60),
    reraise=True,
)
def download_data(dsd, dims):
    """Download the fifteen series and return a DataFrame."""

    key = {
        dims["freq"]: FREQ,
        dims["area"]: AREA_KEY,
        dims["adjustment"]: ADJUSTMENT_KEY,
        dims["item"]: "+".join(ITEMS),
        dims["provider"]: DATA_PROVIDER_KEY,
        dims["suffix"]: ICP_SUFFIX_KEY,
    }

    response = client.get(
        resource_type="data",
        resource_id=DATAFLOW_ID,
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
    # The ECB sends an observation, without a value, for the months a series
    # declares but does not have (e.g. adjusted NEIGs before 1996).
    df = df.dropna(subset=["value"])
    if df.empty:
        print("No observation with a value.")
        return None

    print(f"Downloaded {len(df)} observations")
    time.sleep(0.3)
    return df


# ===========================
# INDICATORS
# ===========================


def annualised_rates(level):
    """Annualised rate of change of the index over 1, 3 and 6 months, and its
    12-month rate (MakeAnnualized)."""
    return {
        "ANN_1M": 100 * ((level / level.shift(1)) ** 12 - 1),
        "ANN_3M": 100 * ((level / level.shift(3)) ** 4 - 1),
        "ANN_6M": 100 * ((level / level.shift(6)) ** 2 - 1),
        "ANN_12M": 100 * (level / level.shift(12) - 1),
    }


def momentum_rates(level):
    """Annualised rate of change of the trailing 3- and 6-month average of the
    index, against 3 and 6 months earlier (MakeMomentum)."""
    ma3 = level.rolling(3).mean()
    ma6 = level.rolling(6).mean()
    return {
        "MOM_3M": 100 * ((ma3 / ma3.shift(3)) ** 4 - 1),
        "MOM_6M": 100 * ((ma6 / ma6.shift(6)) ** 2 - 1),
    }


def kernel_rate(level, exponent):
    """12-month rate of the monthly changes, weighted with
    12 * i^a / sum(k^a), i = 1 (oldest) .. 12 (MakeKernels12m)."""
    growth = level / level.shift(1)
    denominator = sum(k**exponent for k in range(1, 13))
    total = pd.Series(1.0, index=level.index)
    for i in range(1, 13):
        total *= growth.shift(12 - i) ** (12 * i**exponent / denominator)
    return 100 * (total - 1)


def compute_indicators(levels, dims):
    """Indicators of every series of the levels, in long format
    (a port of Produce_Indicators.m)."""
    key = series_key(dims)
    columns = key + ["indicator", TIME_DIMENSION, "value"]
    frames = []

    for keys, group in levels.groupby(key, sort=True):
        keys = keys if isinstance(keys, tuple) else (keys,)
        # One value per month on a complete calendar, so that a month without a
        # value breaks the rates, as it does in the Matlab timetables.
        period = pd.PeriodIndex(group[TIME_DIMENSION], freq="M")
        level = pd.Series(group["value"].to_numpy(), index=period)
        level = level.reindex(pd.period_range(period.min(), period.max(), freq="M"))

        rates = annualised_rates(level)
        rates.update(momentum_rates(level))
        for exponent in KERNEL_EXPONENTS:
            rates[f"KERN_A{exponent}"] = kernel_rate(level, exponent)

        frame = pd.DataFrame(rates)
        frame.index.name = TIME_DIMENSION
        frame = frame.reset_index()
        frame[TIME_DIMENSION] = frame[TIME_DIMENSION].astype(str)
        frame = frame.melt(
            id_vars=TIME_DIMENSION, var_name="indicator", value_name="value"
        )
        frame = frame.dropna(subset=["value"])
        for column, value in zip(key, keys):
            frame.insert(0, column, value)
        frames.append(frame[columns])

    indicators = pd.concat(frames, ignore_index=True)
    return indicators.sort_values(key + ["indicator", TIME_DIMENSION]).reset_index(
        drop=True
    )


# ===========================
# REPORT
# ===========================


def print_coverage(data, dims):
    """What the ECB returned: period and observations of each series."""
    missing = []
    print("\n=== Series ===")
    for item_code, item_name in ITEMS.items():
        series = data[(data[dims["item"]] == item_code) & (data["indicator"] == "INX")]
        if series.empty:
            missing.append(item_code)
            print(f"  {item_code} {item_name}: not returned by the ECB")
            continue
        periods = series[TIME_DIMENSION]
        print(
            f"  {item_code} {item_name}: {len(series)} obs, "
            f"{periods.min()} to {periods.max()}"
        )
    if missing:
        print(
            f"\nWARNING: {len(missing)} of the {len(ITEMS)} series not returned: "
            f"{', '.join(missing)}"
        )


def print_headline(data, dims):
    """Last three months of the total, and of its rates."""
    headline = data[data[dims["item"]] == "000000"]
    index = headline[headline["indicator"] == "INX"]
    table = index.set_index(TIME_DIMENSION)["value"].tail(3)
    print("\n=== Total (000000): index, last 3 months ===")
    print(table.to_string(float_format=lambda value: f"{value:.2f}"))

    rates = headline[headline["indicator"].isin(["ANN_1M", "ANN_3M", "ANN_12M"])]
    table = rates.pivot(index=TIME_DIMENSION, columns="indicator", values="value").tail(
        3
    )
    print("\n=== Total (000000): annualised rates, last 3 months ===")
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

    dsd = load_dsd()
    dims = find_dimensions(dsd)
    key = series_key(dims)
    print(f"  Dimensions: {[d.id for d in dsd.dimensions.components]}")

    print(f"\nDownloading {len(ITEMS)} series of {DATAFLOW_ID}...")
    try:
        df = download_data(dsd, dims)
    except HTTPError as e:
        status = getattr(e.response, "status_code", None)
        raise RuntimeError(f"Failed to download {DATAFLOW_ID}: HTTP {status}") from e
    except OSError as e:  # connection, SSL, timeout
        raise RuntimeError(f"Cannot reach the ECB: {e}") from e

    if df is None:
        raise RuntimeError("No data downloaded: check the dataflow and its key values.")

    # The index levels are the metric INX of the same table as the indicators.
    # Only the series, the month and the value are kept: the other dimensions of
    # the key are the same in every row.
    levels = df[[dims["item"], TIME_DIMENSION, "value"]]
    levels = levels.drop_duplicates(keep="last")
    levels = levels.sort_values(key + [TIME_DIMENSION]).reset_index(drop=True)
    levels.insert(len(key), "indicator", "INX")

    print_coverage(levels, dims)

    data = pd.concat(
        [levels, compute_indicators(levels.drop(columns="indicator"), dims)],
        ignore_index=True,
    )
    data = data.sort_values(key + ["indicator", TIME_DIMENSION]).reset_index(drop=True)

    save_parquet(data, DATA_FILE)
    print(
        f"\nSaved {len(data)} rows to {DATA_FILE}: {len(levels)} index levels "
        f"and {len(data) - len(levels)} indicators, {data['indicator'].nunique()} metrics"
    )
    save_map(ITEMS, ITEM_MAP_FILE)
    save_map(INDICATORS, INDICATOR_MAP_FILE)

    now = datetime.now(ZoneInfo("Europe/Rome"))
    UPDATE_FILE.write_text(now.strftime("%Y-%m-%d %H:%M %Z"))
    print(f"Saved last update date to {UPDATE_FILE}")

    print_headline(data, dims)
    print("\nAll processing complete.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nInterrupted: nothing written.")
        raise SystemExit(130)
