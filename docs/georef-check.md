# Georeferencing check (`georef_check_v2`, `georef_check_v1`)

The processor measures how far an orthophoto is placed from where satellite
imagery shows the same ground. The Audit Review shows the estimated offset in metres; the
check never calls a dataset passed or not passed. Only a reviewer does (Passed means within
15 m), and only where they choose to, or where the references match too poorly for an
estimate. Like the acquisition-date check (`docs/doy-estimation.md`), it reports and never
changes the dataset.

## Versions

Each version is a processing stage and a model asset of the same name
(`processor/src/georef_check/versions.py`); both write the dataset's one
`v2_georef_checks` row, and its `model_version` and `rules_version` say which made it.

- `georef_check_v2` (`romav2.0.1-ft1`, `georef-rules-v2`; DT-1661): new uploads run it.
  RoMa v2 fine-tuned on drone orthophotos and their reference imagery, so it finds far
  more matches where v1 found too few. Thresholds and the measurement are v1's.
- `georef_check_v1` (`romav2.0.1`, `georef-rules-v1`): the released RoMa v2 weights.
  It stays runnable, for comparison or rollback.

## What runs

1. **Drone image.** The stored COG is read through its overviews onto an
   EPSG:3857 grid of at most 1,400 px per side. Offsets are measured only on
   valid data inside the dataset's AOI (the auditor's AOI first, else the
   predicted one). When the first matching pass leaves the call uncertain, one
   retry hides everything outside the AOI from the matcher; it counts only if
   it decides. Tuned on 100 audited datasets: masking every first pass lost 6
   decisions, and the retry added 2 without new wrong calls.
2. **References.** Every provider in the registry
   (`processor/src/georef_check/providers.json`) whose coverage contains the
   site is rendered onto the same grid, as XYZ/WMTS tiles or a single WMS or
   ArcGIS export of the extent:
   - Esri World Imagery (current), worldwide
   - up to two older dated Esri Wayback captures: the one closest to the
     flight date, then the oldest (the newest is what World Imagery shows)
   - 56 keyless official or open services in 26 countries: every German
     state's DOP, SWISSIMAGE, basemap.at, IGN, PNOA, PDOK, ČÚZK, Geoportal PL,
     Flanders, Wallonia, Luxembourg, Estonia, Slovakia, Slovenia, Croatia,
     Portugal, five Italian regions plus the national 2012 ortho, USGS NAIP,
     NOAA, MassGIS, NYS, Ontario, Calgary, Queensland, NSW, ACT, Western
     Australia, GSI (JP), NLSC (TW), Brasília, INEGI (MX), Uruguay, IGN (AR),
     NGI (ZA) and Cape Town
   - 13 more keyless services marked `restricted`: they need no sign-up, but
     their terms are unclear or restrict automated use (each entry's
     `licence` says how). Used by decision of 2026-10-02; set
     `GEOREF_SKIP_RESTRICTED_PROVIDERS=true` to leave them out. Sweden,
     Greece, Lithuania, Moldova, Tasmania (non-commercial), Victoria (licence
     fee), King County, Santa Clara, Quebec, British Columbia (1995–2004),
     Georgia, Bing aerial and Yandex (EPSG:3395 tiles) worldwide; plus Esri
     Clarity (in the Esri group) and Portugal 2018, both unrestricted
   - MapTiler, Mapbox, Azure Maps and LINZ (NZ) when their keys are set
     (`MAPTILER_API_KEY`, `MAPBOX_ACCESS_TOKEN`, `AZURE_MAPS_KEY`,
     `LINZ_API_KEY`)

   A provider with no tiles at the chosen zoom (HTTP 404, common above z18
   outside cities for Yandex, Esri Clarity and older Wayback releases) is
   rendered up to two zoom levels lower. The Wayback capture dates come from
   the release's metadata layer of that zoom, which answers nothing where the
   release has no imagery at it; the lookup then also goes up to two zoom
   levels lower, so an older capture is not lost (before, every release without
   z19 imagery was dropped for small datasets).

   Each provider is its own evidence group unless it serves the same imagery as
   another (Wayback and Clarity with Esri). Only services with an open licence for
   automated use are listed unmarked; Google's satellite tiles are refused to EEA
   accounts (Map Tiles API EEA terms) and its terms forbid analysing the
   imagery, so Google is not used. `scripts/check_georef_providers.py` renders
   every provider at its check site; run it when adding one and now and then,
   because public services move (several URLs carry a year).
   A 200 answer that only says there is no imagery (Esri's grey "Map data not
   yet available" tile, Bing's `X-VE-Tile-Info: no-tile`) is a missing tile too.
   A request that times out, loses its connection or meets a gateway error is
   tried once more; a WMS service exception keeps its code in the error (e.g.
   `LayerNotDefined`). A Wayback year whose date lookup fails leaves the other
   years usable; the failures are noted in `reference_errors.wayback`.
3. **Matching.** RoMa v2 (vendored in `processor/src/georef_check/romav2`)
   with the version's weights matches the drone image with each reference.
4. **Evidence per reference.** A similarity transform is fitted with RANSAC to
   the confident matches. The geodesic move of each footprint pixel is the
   offset; p90 over the supported area is the reference's measurement. The
   reference *qualifies* when it has:
   - at least 100 inliers
   - at least 50% of the matches agreeing with the fit
   - inliers in at least 4 of 16 grid cells
   - at least two quadrant holdouts

   It *decides* when it also supports at least 30% of the AOI. A p90 that
   crosses 15 m under a holdout makes it unstable.
5. **Processor call**, stored as evidence; the audit does not read it. The
   deciding references agree, so the dataset is Good or Poor, or they disagree
   or are unstable, so it is uncertain. The call is `strong` when
   all of these hold:
   - at least 2 independent reference groups decide (Esri and its Wayback
     captures count as one group)
   - at least 80% of the AOI is supported, and of its edges for a Good call
   - every p90 is at least 3 m away from 15 m

   Otherwise it is `qualified`. When references were fetched, nothing matches
   at all, and the footprint centre lies within ~110 m of the equator or the
   prime meridian, a coordinate was lost: Poor (`gross`).

## What it stores

The stage writes one row through `store_georef_check(p_check)`: `v2_georef_checks`, one
row per dataset, replaced on rerun. It is the record; the stage writes no audit run.

- the decision and evidence level, with the median p90
- for each reference: inliers, coverage, p90 and holdout p90s, its vote, and up to 200
  matched point pairs in lon/lat
- the keyless tile URL of each reference, for the audit viewer
- provider errors

## How it reaches auditors

`audit.georef_output_v1(v2_georef_checks)` turns the stored check into the Audit Review's
output (`audit.dataset_outcomes`, `docs/audit-checks.md`), computed when it is read, so a
rerun of the stage or a new rule shows at once. It reads only each reference's raw numbers,
not the processor's call, flags or votes (those hold the coverage, holdout and 15 m tests).
A reference counts when it has at least 100 inliers, at least 50% of its matches agree with
the fit, its inliers lie in at least 4 of 16 grid cells, and it measured a p90. The
thresholds sit in one `rules` row at the top of the function (DT-1616).

- `estimated`: the median p90 of the references that count.
- `needs_review`: none counts, but one has at least 100 inliers (plenty of matches, but
  inconsistent or bunched). This puts the dataset in the review list.
- `no_reference`: no reference matched ("No reference matched" in the UI; reference imagery
  existed for almost every such dataset, it just did not match).

A reviewer may answer Passed (within 15 m), Not passed or No reference imagery (an
`audit.dataset_human_reviews` row, check `georef`), which replaces the status. The answer
keeps counting while the dataset is the same: a rerun of the stage or of the geotiff does not
move it. The georeferencing step shows the offset and each reference's numbers; opening it
puts the audit map into georeferencing mode: the chosen reference under the drone image, a
drone opacity slider, and the matched points coloured by offset.

## Operations

- Provider check: `python3 scripts/check_georef_providers.py` (all keyless
  providers render real imagery as of 2026-10-02).
- New uploads queue the stage last (`UPLOAD_TASK_TYPES` and the upload modal's
  step list), so every processor host needs the model asset staged.

- Bulk (re)runs: `scripts/requeue_georef_check.py` queues `georef_check_v2`. It selects
  datasets without a check or with other rules or another matcher, in this order: uncertain
  calls, missing checks, Poor, qualified Good; strong Good calls only with `--strong-good`.
  `--audited` restricts it to datasets with an audit evaluation decision. A reviewer's
  answer survives every rerun.
- Model assets: `make download-georef-model` (`models/georef_check_v1` and
  `models/georef_check_v2`, built by `scripts/package_georef_check_model.py`; v2 with
  `--version georef_check_v2 --weights <fine-tuned safetensors>`). Stage both on every
  processor host before a release needs them.
- MapTiler's free plan has a monthly tile quota; a bulk rerun can use it up, and the
  provider then answers 403 (`tile HTTP 403`) until the quota resets.
- Runtime: about 10 s per dataset on a GPU with 2–4 references. Peak VRAM is
  several GB, because RoMa's local correlation runs without the fused CUDA
  kernel.
- Limits:
  - Closed canopy, tundra and dark images often give no confident matches, so
    there is no estimate.
  - Land placed in the ocean is only caught when it sits on the equator or
    prime meridian.
  - Basemaps are references, not surveyed ground truth.
