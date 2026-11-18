# DTE/TCD resampling comparison (DT-1571)

Bilinear / Nearest Neighbour sits below tile-size controls, with hover, focus
and click help. Bilinear remains the default at 10%. Only DTE/TCD change; each
selected evaluation supplies its mask, confusion counts and description together.
Missing alternatives never fall back to bilinear. Older exports hide the control.
Changing method closes the gallery to avoid invalid indices when coverage differs.

The export contract adds `resamplingVariants.bilinear` and `.nearest` to DTE/TCD
evaluations. Each is a complete evaluation, including availability, prediction,
counts and provenance. Base fields retain bilinear results for older viewers.
The converter uses supplied thresholded rasters and verifies original-grid counts
against the workbook. Display masks still use nearest-neighbour warping; the UI
does not interpolate binary masks. The publisher rewrites variant paths recursively.

Local tests: 27 frontend tests and 19 converter tests pass, covering selection,
unchanged other products, missing alternatives, distinct raster masks/counts and
audit rejection of inconsistent scores. Lint passes. Chrome confirms placement
and switching in a labelled control-only preview. Windows typecheck reports only
the existing AccountJourney/accountJourney case collision and Profile import.

## Remaining before release

Pylos SSH and NAS were unreachable on 18 November. Confirm the supplied v8 keys
(`dtnear10_fc_dw_comb_by`, `tcnear10_by` are expected from the naming pattern),
refresh DTE/TCD from the DIST-ANN-corrected parent into a new run, verify all
variant counts and masks, then regenerate and audit raw/WebP archives and NAS
copies. The existing release package remains unchanged. This is not yet a
data-ready release or a completed handoff.

Clemens originally described binary versus fractional-cover visualization, a
different feature; this implements Teja's explicit resampling-toggle request.
