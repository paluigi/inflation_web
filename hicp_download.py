import sdmx
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import time
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
from tenacity import retry, stop_after_attempt, wait_random_exponential

# ===========================
# DOWNLOAD FUNCTION
# ===========================

@retry(stop=stop_after_attempt(7),wait= wait_random_exponential(multiplier=1, max=60), reraise=True)
def download_data(item_id, dimensions, FREQ, START_PERIOD, DATAFLOW_ID):
    """Download data for a specific ECOICOPv2 item and return DataFrame."""
    
    geo_key = "EU+EA+BE+BG+CZ+DK+DE+EE+IE+EL+ES+FR+HR+IT+CY+LV+LT+LU+HU+MT+NL+AT+PL+PT+RO+SI+SK+FI+SE"
    unit_key = "I25+RCH_A+RCH_M"
    # Detect dimensions
    freq_dim = next(d for d in dimensions if d.id.lower() == "freq")
    geo_dim = next(d for d in dimensions if d.id.lower() == "geo")
    item_dim = next(d for d in dimensions if "coicop" in d.id.lower())
    unit_dim = next((d for d in dimensions if "unit" in d.id.lower()), None)  # Optional

    key = {
        freq_dim.id: FREQ,
        item_dim.id: item_id,
        geo_dim.id: geo_key,
        unit_dim.id: unit_key
    }

    response = client.get(
        resource_type="data",
        resource_id=DATAFLOW_ID,
        key=key,
        params={
            "startPeriod": START_PERIOD
        }
    )

    data = response.data

    if data is None:
        print("No data found.")
        return None

    df = sdmx.to_pandas(data)

    if df.empty:
        print("Empty dataset.")
        return None

    df = df.reset_index()
    print(f"Downloaded data for {item_id}")

    time.sleep(0.3)
    return df


# ===========================
# CONFIGURATION
# ===========================

DATAFLOW_ID = "PRC_HICP_MINR"
OUTPUT_DIR = Path("src", "assets", "data")
MAPS_DIR = Path("src", "assets", "maps")
OUTPUT_DIR.mkdir(exist_ok=True)

FREQ = "M"
START_PERIOD = "2000-01"

# ===========================
# SDMX CLIENT
# ===========================

client = sdmx.Client("ESTAT")

# ===========================
# LOAD DATA MAPS
# ===========================

code_map = pd.read_csv(MAPS_DIR / "coicop18.csv")

# ===========================
# FLASH ESTIMATE RELEASE WINDOW FILTER
# ===========================
# Eurostat publishes the HICP flash estimate at the end of each month
# (typically around the last working day), while the full detailed release
# with all sub-items follows a few weeks later (usually mid-month).
#
# During this interim window — roughly the 28th of the current month through
# the 8th of the following month — only a limited subset of indices is
# updated in the PRC_HICP_MINR dataflow: the headline total (level 1) plus
# the main analytical aggregates (level 0, e.g. energy, food, services,
# core inflation measures). The detailed sub-items (levels 2–6) are not yet
# refreshed, so polling them wastes API calls for data that has not changed.
#
# To avoid this, when the script runs on day >= 28 or day <= 8 we restrict
# the download to items whose COICOP "level" column is 0 or 1, which
# correspond to the indices covered by the flash estimate.

check_date = datetime.now(ZoneInfo("Europe/Rome"))
current_day = check_date.day
flash_window = current_day >= 28 or current_day <= 8

if flash_window:
    print(f"Current day {current_day} is within the flash-estimate release "
          f"window (28th–8th). Restricting download to flash-estimate items "
          f"(COICOP level 0 or 1).")
    code_map = code_map[code_map["level"].isin([0, 1])].reset_index(drop=True)
    print(f"Filtered to {len(code_map)} items for flash-estimate download.")
else:
    print(f"Current day {current_day} is outside the flash-estimate window. "
          f"Downloading all {len(code_map)} items.")

# ===========================
# GET STRUCTURE
# ===========================

print("Downloading data structure...")

try:
    dsd_response = client.get(
        resource_type="datastructure",
        resource_id=DATAFLOW_ID
    )
except Exception as e:
    raise RuntimeError(f"Failed to download DSD: {e}")

dsd = dsd_response.structure[DATAFLOW_ID]

dimensions = list(dsd.dimensions.components)

# ===========================
# DOWNLOAD LOOP
# ===========================

all_data = []
for i, item_id in enumerate(code_map["code"]):
    print(f"\nProcessing item {i+1}/{len(code_map['code'])}: {item_id}")

    try:
        df = download_data(item_id, dimensions, FREQ, START_PERIOD, DATAFLOW_ID)
        if df is not None:
            all_data.append(df)

    except Exception as e:
        print(f"Error for item {item_id}: {e}")
        continue

# ===========================
# SAVE TO PARQUET
# ===========================

output_file = OUTPUT_DIR / "hicp_data.parquet"

if all_data:
    combined_df = pd.concat(all_data, ignore_index=True)
    combined_df = combined_df.drop(columns=['freq'], errors='ignore')

    # Detect the COICOP item column name (the dimension ID varies by dataflow)
    coicop_col = next(col for col in combined_df.columns if "coicop" in col.lower())

    # ------------------------------------------------------------------
    # FLASH-ESTIMATE MERGE LOGIC
    # ------------------------------------------------------------------
    # During the flash-estimate window only a subset of items (COICOP level
    # 0 and 1) was downloaded. Overwriting the parquet outright would
    # destroy the detailed sub-items (levels 2–6) saved by the last full
    # run. Instead, we read the existing parquet, remove only the series
    # we just re-downloaded, and append the fresh data — so every other
    # item is preserved in its previous state.
    # ------------------------------------------------------------------
    if flash_window and output_file.exists():
        print("Flash-estimate window: merging with existing parquet...")
        existing_df = pd.read_parquet(output_file)

        # Drop the item codes we just refreshed from the old data
        updated_codes = list(combined_df[coicop_col].unique())
        existing_df = existing_df[~existing_df[coicop_col].isin(updated_codes)]

        # Combine preserved data with freshly downloaded data
        combined_df = pd.concat([existing_df, combined_df], ignore_index=True)
        print(f"Preserved {len(existing_df)} rows from previous download, "
              f"updated {len(updated_codes)} item codes.")

    combined_df = combined_df.drop_duplicates(keep="last")
    combined_df.to_parquet(output_file, index=False)
    print(f"\nSaved {output_file}")

    # ------------------------------------------------------------------
    # GEO-SORTED COPY FOR THE CONTRIBUTIONS PAGE
    # ------------------------------------------------------------------
    # The main parquet is written one COICOP item at a time, so every row
    # group mixes all geographies and units: a query for a single country
    # still has to scan most of the file. The contributions page always
    # works on one geography, so it reads this second copy instead, sorted
    # by geography and written as one row group per (geo, unit) block.
    # DuckDB can then skip every other block.
    # ------------------------------------------------------------------

    geo_file = OUTPUT_DIR / "hicp_data_by_geo.parquet"
    geo_df = combined_df.sort_values(["geo", "unit", coicop_col, "TIME_PERIOD"])
    geo_table = pa.Table.from_pandas(geo_df, preserve_index=False)

    with pq.ParquetWriter(geo_file, geo_table.schema) as writer:
        for _, block in geo_df.groupby(["geo", "unit"], sort=True):
            writer.write_table(
                pa.Table.from_pandas(
                    block, preserve_index=False, schema=geo_table.schema
                ),
                row_group_size=len(block),
            )

    print(f"Saved {geo_file}")
else:
    print("No data to process.")

# ===========================
# SAVE LAST UPDATE DATE
# ===========================
update_file = Path("src", "assets", "last_update.txt")
# use Rome timezone to get CET/CEST depending on date
now = datetime.now(ZoneInfo("Europe/Rome"))
# include timezone abbreviation in string
update_file.write_text(now.strftime("%Y-%m-%d %H:%M %Z"))
print(f"Saved last update date to {update_file}")

print("\nAll processing complete.")
