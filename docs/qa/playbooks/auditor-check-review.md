# Auditor Check Review

```yaml
id: auditor-check-review
persona: auditor
fixture_packs:
  - qa-auditor
browser: browser
parallel_safe: false
mutation_level: local-write
routes:
  - /dataset-audit?tab=pending
  - /dataset-audit/91090
```

## Purpose

Verify the Audit Review page (DT-1486, data model DT-1606): the seven steps in order, each
check's map mode, answers stored as reviews in `audit.dataset_human_reviews` and
`audit.tile_human_reviews`, the stored images the checks looked at, the evaluation decision
(OK or Exclude) and the list tabs.

## Preconditions

- The isolated stack is up, reset and validated; `.local/supabase/current.env` is sourced.
- Seed dataset 91090 with check results (the QA reset removes it again):
  `python3 scripts/qa/seed-audit-checks.py` (needs `assets/test_data/test-data.tif`
  or a GeoTIFF path as the argument).
- Sign in as `qa-auditor-local@example.com`.

## Steps

1. Open `/dataset-audit?tab=pending`; the seeded dataset is listed with "Review required"
   for the dataset evaluation and georeferencing (not for the prediction layers).
2. Open `/dataset-audit/91090?section=georef`. The map shows the reference under the
   drone image with match lines; the panel switches reference and opacity. The step says
   the references do not support a reliable offset estimate. Answer Passed, Not passed or
   No reference imagery.
3. Open `1. Dataset evaluation`: the evaluation gate's score against its threshold with
   "Review" and why, the gate's overview and native views with their scores, and the
   decision OK or Exclude (no Fix) with the COG and thumbnail issues to note.
4. Open `5. Phenology`: the probability and, where the site has a curve, the phenology
   indicator bar with the acquisition date.
5. Open `7. Deadwood prediction`: the counts show 3 major of 11 (27%), the drop-down offers
   the preferred moehring prediction and the combined_v2 one (the layer panel's deadwood
   drop-down follows, and picking there changes the step), the map colours the 16 tiles by
   verdict (the right column, outside the AOI, faint) and the list starts with the majors.
   Click the top tile: the map zooms to it and the panel shows its verdict, probabilities and
   the rendered images; answer it with 4 (Ambiguous) and save.
6. Pick OK, add a note and save.

## Expected Observations

- Steps read: 1 Dataset evaluation, 2 Area of interest, 3 Georeferencing, 4 Acquisition
  date ("Not run yet" without an estimate), 5 Phenology, 6 Tree cover prediction,
  7 Deadwood prediction.
- Save adds one `audit.dataset_human_reviews` row per answered step (`check_key`
  `dataset_evaluation` with `decision` `keep` or `exclude`, `georef` with
  `georef_status`); `reviewed_by` is the auditor and `evidence_key` was filled by the
  database.
- A tile answer is a new `audit.tile_human_reviews` row, stored at once, with the tile
  (made by `audit.ensure_tile`), the layer and the `prediction_label_id` of the shown
  prediction; Ambiguous is verdict `ambiguous`. The step's counts do not change.
- Gate images load through `/api/v1/audit/images/files/<ticket>/...`, tile images through
  `/api/v1/audit/images/render/<ticket>/...`.
- `audit.dataset_outcomes` for the dataset reflects the answers: the evaluation decision
  `keep` and its source `reviewer`, and the answered checks leave `review_required`.

## Failure Signals

- A section's map mode leaves layers behind after closing it, or the drone opacity
  stays changed.
- A tile answer is stored on the wrong layer, tile or prediction, or changes the counts.
- Images are requested from a static path or fail for an auditor.

## Evidence To Capture

- URL of the section opened.
- Screenshots of the georef, evaluation and prediction map modes.
- Focused DB rows from `audit.dataset_human_reviews`, `audit.tile_human_reviews` and
  `audit.dataset_outcomes` for the dataset.
