# Benchmark viewer data for the 112-site release

The site list follows the 112 named ZIP archives Claudia prepared in
`10-Paper_forest_disturbances/zenodo`. Archive stems are the stable viewer
site IDs. The three Brazil sites retain their Dieback archive IDs even though
the acquisition sheet now lists their disturbance as Other.

## Reference downloads

The download link uses the same signed file service as the benchmark imagery.
The export contains `downloads/reference-polygons.gpkg` and
`downloads/sites/<site_id>.zip`. The viewer links only the GeoPackage; the
per-site archives stay in the export but are not linked. Set
`referenceDownloads: true` in the catalogue when the combined file has been
staged. The standard WebP publisher copies these files with the build.

The GeoPackage preserves the attributes and features of the four source
layers, reprojected to EPSG:4326. Each feature has the archive's `site_id`
and a numeric drone `dataset_id`. The layers are tree-cover loss (`tcl`),
standing dead trees (`sdt`), their union (`all`), and the survey extent
(`ext`). Source area fields are site totals. The ZIP files preserve the
original local UTM coordinates.

## Resampling

The shared selection above tile zoom applies to DTE and TCD and persists across
site changes. Bilinear is the default. DTE uses a 15% threshold for both
tree-cover loss and standing deadwood increase, and TCD uses 10%. The methods
are documented in Claudia's [current manuscript](https://www.overleaf.com/project/681b69e6806d4c3efbb88e33).

Bilinear interpolation precedes thresholding. In nearest-neighbour mode,
thresholding at native resolution precedes grid transfer. Each variant carries
its own mask, availability, confusion counts and description. The viewer keeps
the existing b+y evaluation window and all-disturbance reference. Paper figures
can use different site-specific reference or time-window rules.

The catalogue provides eight products. Legacy catalogues may also contain
`lam` (LA WVSC), which the viewer excludes from the counter, cards and methods.
Legacy sites without resampling variants display their supplied evaluation.

## Maintainer handoff

The prepared NAS run is
`11-Webviewer_visuals/runs/pylos-2026-12-03-112` below the disturbances project.
Publish this run through the existing
[internal release workflow](releases/disturbance-benchmark-internal.md).
The downloads become available under the current benchmark's existing access
controls when the updated run is served.
