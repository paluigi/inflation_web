# Download the CPA 2.1 classification and the geography/unit dictionaries
# used by the import prices pages (Eurostat dataflow sts_inpi_m).
#
# Import prices are classified by CPA Rev. 2.1 (concept "cpa2_1"), unlike the
# producer price indices which use NACE Rev. 2. The dataflow declares several
# hundred CPA activities, but not all of them publish observations: the codes
# are restricted to those that have data before writing the map, so the
# dropdowns and the download script stay limited to real series.
#
# The flow publishes three import price indicators (concept "indic_bt") and
# each of them covers its own geographies and CPA activities, so a CPA and a
# geography map are written for every indicator.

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

# Import price indicators of the dataflow: the indic_bt code queried and the
# suffix of the map files written for it (none for the total)
import_indicators <- list(
  total = c(indic_bt = "PRC_IMP", suffix = ""),
  euro = c(indic_bt = "PRC_IMP_EU", suffix = "_euro"),
  noneuro = c(indic_bt = "PRC_IMP_NEU", suffix = "_noneuro")
)

# Geographies covered by the import prices pages (same as the PPI pages)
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

#' CPA activities with observations for one import price indicator
#'
#' Queries the data of each reference geography over `date_range` and keeps
#' the CPA codes that have values. The query also returns a row, with a
#' missing value, for the activities a geography declares without publishing
#' them, so only the rows with a value count. The geographies of the indicator
#' are those where at least one of these codes has data.
#'
#' @param indic_bt Code of the business trend indicator (e.g. `"PRC_IMP"`).
#' @param geo_codes Codes of the geographies to query.
#' @param date_range Start and end of the query window, as `"yyyy-mm"`.
#' @return A list with `cpa`, the CPA codes that have observations in at least
#'   one geography, and `geo`, the geographies with at least one of them.
available_cpa <- function(indic_bt, geo_codes, date_range) {
  by_geo <- lapply(geo_codes, function(geo) {
    tryCatch(
      {
        obs <- suppressMessages(hicp::data(
          id = "sts_inpi_m",
          filters = list(geo = geo, unit = "I21", s_adj = "NSA", indic_bt = indic_bt),
          date.range = date_range
        ))
        unique(obs$cpa2_1[!is.na(obs$values)])
      },
      # Geographies without any observation in the dataflow make Eurostat answer
      # with an HTTP 400/404 error: they are skipped, like in the download scripts.
      error = function(e) character(0)
    )
  })

  list(cpa = unique(unlist(by_geo)), geo = geo_codes[lengths(by_geo) > 0])
}

#' Write the CPA and geography maps of one import price indicator
#'
#' The maps keep the codes that have data for the indicator, in the order and
#' with the columns of the dataflow filters. CPA is not a COICOP classification,
#' so `level()` and `parent()` return NA and are kept only for schema
#' compatibility with the other map files.
#'
#' @param available Result of [available_cpa()].
#' @param cpa_col Rows of the dataflow filters for the CPA concept.
#' @param fil Data frame of the dataflow filters, as returned by
#'   `datafilters()`.
#' @param suffix Suffix of the map files, empty for the total.
#' @return The paths of the two files written, invisibly.
write_import_maps <- function(available, cpa_col, fil, suffix) {
  if (length(available$cpa) == 0) {
    stop(paste("No CPA code with observations found: check the dataflow key",
               "(indic_bt, s_adj, unit) against the Eurostat datastructure."))
  }

  print(paste("CPA codes with observations:", length(available$cpa)))

  codes <- cpa_col |>
    filter(code %in% available$cpa) |>
    mutate(level = level(code)) |>
    mutate(parent = as.character(parent(code))) |>
    mutate(level = replace_na(level, 0))

  print(paste("Unique CPA codes:", length(unique(codes$code))))

  geo <- fil |>
    filter(concept == "geo") |>
    filter(code %in% available$geo)

  print(paste("Import prices geo codes:", nrow(geo)))
  print(paste("Geographies without observations:",
              paste(setdiff(import_geo_codes, available$geo), collapse = ", ")))

  paths <- c(cpa = paste0("src/assets/maps/cpa21", suffix, ".csv"),
             geo = paste0("src/assets/maps/geo_import_prices", suffix, ".csv"))

  write.csv(codes, file = paths[["cpa"]], row.names = FALSE)
  print(paste("Saved CPA 2.1 map to", paths[["cpa"]]))
  write.csv(geo, file = paths[["geo"]], row.names = FALSE)
  print(paste("Saved import prices geo map to", paths[["geo"]]))

  invisible(unname(paths))
}

invisible(lapply(import_indicators, function(indicator) {
  available <- available_cpa(
    indic_bt = indicator[["indic_bt"]], geo_codes = import_geo_codes,
    date_range = c(date_from, date_to)
  )
  write_import_maps(available, cpa_col, fil, indicator[["suffix"]])
}))

import_unit_codes <- c("I21", "PCH_PRE", "PCH_SM")

unit_col <- fil |>
  filter(concept == "unit") |>
  filter(code %in% import_unit_codes)

print(paste("Import prices unit codes:", nrow(unit_col)))

write.csv(unit_col, file = "src/assets/maps/unit_import_prices.csv", row.names = FALSE)
print("Saved import prices unit map to src/assets/maps/unit_import_prices.csv")

print("Done!")
