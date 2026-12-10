# Download the CPA 2.1 classification and the geography/unit dictionaries
# used by the import prices page (Eurostat dataflow sts_inpi_m).
#
# Import prices are classified by CPA Rev. 2.1 (concept "cpa2_1"), unlike the
# producer price indices which use NACE Rev. 2. The dataflow declares several
# hundred CPA activities, but not all of them publish observations: the codes
# are restricted to those that have data before writing the map, so the
# dropdowns and the download script stay limited to real series.

library(hicp)
library(dplyr)
library(tidyr)

fil <- datafilters("sts_inpi_m")

print(paste("Total rows:", nrow(fil)))
print(paste("Unique concepts:", paste(unique(fil$concept), collapse = ", ")))

cpa_col <- fil |> filter(grepl("cpa", concept, ignore.case = TRUE))

if (nrow(cpa_col) == 0) {
  print("Could not find the CPA concept. Available concepts:")
  print(unique(fil$concept))
  stop("No CPA concept found")
}

print(paste("CPA codes in the datastructure:", nrow(cpa_col)))

# Geographies covered by the import prices page (same as the PPI pages)
import_geo_codes <- c("EU27_2020", "EA21", "EA20", "EA19",
                      "BE", "BG", "CZ", "DK", "DE", "EE",
                      "IE", "EL", "ES", "FR", "HR", "IT",
                      "CY", "LV", "LT", "LU", "HU", "MT",
                      "NL", "AT", "PL", "PT", "RO", "SI",
                      "SK", "FI", "SE")

# Not every code declared in the dataflow has observations: query the data for
# the reference geographies and keep the codes that have values.
date_from <- format(Sys.Date() - 3 * 365, "%Y-%m")
date_to <- format(Sys.Date(), "%Y-%m")

available <- lapply(import_geo_codes, function(geo) {
  tryCatch(
    unique(suppressMessages(hicp::data(
      id = "sts_inpi_m",
      filters = list(geo = geo, unit = "I21", s_adj = "NSA", indic_bt = "PRC_IMP"),
      date.range = c(date_from, date_to)
    )$cpa2_1)),
    # Geographies without any observation in the dataflow make Eurostat answer
    # with an HTTP 400/404 error: they are skipped, like in the download scripts.
    error = function(e) character(0)
  )
}) |> unlist() |> unique()

if (length(available) == 0) {
  stop(paste("No CPA code with observations found: check the dataflow key",
             "(indic_bt, s_adj, unit) against the Eurostat datastructure."))
}

print(paste("CPA codes with observations:", length(available)))

# CPA is not a COICOP classification, so level()/parent() return NA and are
# kept only for schema compatibility with the other map files.
codes <- cpa_col |>
  filter(code %in% available) |>
  mutate(level = level(code)) |>
  mutate(parent = as.character(parent(code))) |>
  mutate(level = replace_na(level, 0))

print(paste("Unique CPA codes:", length(unique(codes$code))))

write.csv(codes, file = "src/assets/maps/cpa21.csv", row.names = FALSE)
print("Saved CPA 2.1 map to src/assets/maps/cpa21.csv")

geo_col <- fil |>
  filter(concept == "geo") |>
  filter(code %in% import_geo_codes)

print(paste("Import prices geo codes:", nrow(geo_col)))

write.csv(geo_col, file = "src/assets/maps/geo_import_prices.csv", row.names = FALSE)
print("Saved import prices geo map to src/assets/maps/geo_import_prices.csv")

import_unit_codes <- c("I21", "PCH_PRE", "PCH_SM")

unit_col <- fil |>
  filter(concept == "unit") |>
  filter(code %in% import_unit_codes)

print(paste("Import prices unit codes:", nrow(unit_col)))

write.csv(unit_col, file = "src/assets/maps/unit_import_prices.csv", row.names = FALSE)
print("Saved import prices unit map to src/assets/maps/unit_import_prices.csv")

print("Done!")
