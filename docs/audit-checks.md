# Automated audit checks

The audit is oversight of automated checks (DT-1470), on the **Audit Review** page. The
checks are processing stages that store their outputs in v2 tables; the `audit` schema stores
what people said, about a whole dataset or about one tile, and works every result (keep or
exclude, a layer's verdict counts, what still needs a person) out in one view when it is read,
so it is never out of date. The model is built by
`supabase/migrations/20261126120000_audit_answers.sql` to
`20261126120400_detach_legacy_audit_writes.sql` (DT-1606) on top of the base
`20261029103000_audit_checks_base.sql`; the segmentation audit reads the patch classifier
since `20261215160400_patch_quality_readers.sql` (DT-1677). Checks built on it:
[evaluation gate](evaluation-gate.md), [patch quality](patch-quality.md) (the
segmentation's prediction quality), [georeferencing](georef-check.md),
[acquisition date](doy-estimation.md).

The LLM prediction quality audit (runs, versions, rules, the models' tile and dataset answers
and their images) is history in the `audit_legacy` schema since
`20261215160500_detach_llm_audit.sql`: analysts read it, nothing writes it.
For the whole loop in plain words (review, benchmarks, how a change goes live), start with
[the audit and benchmarks playbook](playbooks/audit-and-benchmarks.md).

## Tables

| Table | One row per | Written by |
|---|---|---|
| `checks` | check: `dataset_evaluation`, `prediction_quality`, `georef`, `acquisition_date` | migrations |
| `tiles` | square patch of the dataset's ortho on the 10 cm CLIP grid (`pixel_x0..y1`) with its footprint, or a footprint alone off the grid (the DT-1272 gold crops). Made on first use: when a person reviews a grid tile or a benchmark draws it. Identified by window and footprint, no ortho fingerprint: an ortho that did not move keeps its tiles (and their reviews); a rewrite that moves the image gives new tiles | `audit.ensure_tile`, `audit.draw_target` |
| `images` | pictures of tiles people reviewed, stored on the storage server under `audit/`: the LLM audit's renders of them (`run_id` names the legacy run; it pairs a raw picture with its overlays) and the crops frozen when a tile is ticked into a benchmark (`run_id` null: `raw`, and per prediction label `deadwood_overlay`/`forest_cover_overlay` and the lossless `deadwood_mask`/`forest_cover_mask`) | `POST /api/v1/audit/tiles/freeze` |
| `dataset_human_reviews` | a person's answer about a dataset for one check: `decision` and `exclude_reason`, `cog_issue`, `thumbnail_issue` (dataset evaluation); `georef_status` `passed`/`not_passed`/`no_reference` (georef); `date_replace` (acquisition date); `note`; `in_benchmark` | auditors, insert only |
| `tile_human_reviews` | a person's answer about one tile and layer, on the prediction it showed (`prediction_label_id`): `verdict`, `problems` (`{"m1_dead_missed": true, "m2_dw_on_live_vegetation": "unsure"}`), `note`, `in_benchmark` | auditors, insert only |

The patch classifier's verdicts are in `public.v2_patch_quality` (a prediction label scored by
a classifier version, with its counts) and `public.v2_patch_quality_tiles` (docs/patch-quality.md).

`verdict` is one vocabulary: `ok`, `minor`, `major`, `ambiguous` (no one can reliably tell
what is right, a tile answer only) and `not_assessable` (a person cannot tell what the tile
shows). A new answer is a new row; the newest counts.

`dataset_human_reviews.evidence_key` is set on insert, never by the client: the ortho's
sha256 for the dataset evaluation, the constant `dataset` for the georeferencing (a geotiff
rerun keeps where the dataset lies, so the answer stays), the date estimate's advice
(`replace` or `keep`) for the acquisition date (`internal.audit_evidence_key`). A review
whose key differs from the dataset's current one is stale and no longer counts. A tile
review is about the prediction label it showed; a rerun of the segmentation model is a new label.

## Views

| View | Per | What |
|---|---|---|
| `patch_quality_layers` | prediction label scored by the classifier version in use (`internal.patch_quality_version()`) | its layer, model, `is_preferred` (the layer's preferred model, `v2_model_preferences`) and verdict counts over the tiles at least 90% inside the AOI; `audit.patch_quality_tiles(scoring_id)` gives its tiles with footprints for the map |
| `current_dataset_human_reviews` | dataset and check | the newest review and whether it is `stale` |
| `evaluation_decisions` | dataset | the keep or exclude that counts, first that exists: a non-stale review, the evaluation gate's keep (`audit.evaluation_gate_output_v1`); decision null where the gate asks for review and no person decided. Columns `decision`, `source` (`reviewer`, `check`), `output` (a review's issues and reason, or the gate's output), `decided_at` |
| `dataset_outcomes` | dataset (any processing stage) | what the Audit Review and the dataset page show: the decision and its source, the evaluation gate's score, COG and thumbnail issues (a reviewer's), the AOI, the georeferencing status (the check's `estimated`, `needs_review` or `no_reference`; a non-stale review's `passed`, `not_passed` or `no_reference` replaces it) and offset, the date (`date_replace`, `date_new`, a non-stale reviewer's answer included), phenology (read at `date_new` where the date is replaced, else at the reported date), Major/Minor/OK tile counts per layer (the patch classifier's on the preferred label, tiles at least 90% inside the AOI; ambiguous tiles are not in the total, and a person's tile review does not change them), `in_benchmark`, and `review_required` |
| `review_list` | dataset that is not archived | the Audit Review list: `outcome` (the dataset's `dataset_outcomes` row), the columns its tabs and filters use, the processing stages (`failed_stage` named as the factory does), user reports, pending edits, the segmentation benchmark selection and the reviewers |

`review_required`, in step order: `evaluation` (the evaluation gate asks for review and
no review counts), `aoi` (the AOI step failed or left no AOI; not while it has not run. A model that finds no usable area stores an empty AOI, which is a result and needs no review), `georef` (`needs_review`: the references matched too poorly for an offset estimate, and no review counts),
`date` (the date review is stale: the estimate's advice flipped since; a new estimate
with the same advice keeps it). The prediction layers never need review, and an excluded
dataset needs none at all: once the evaluation excludes it, its other checks do not matter.

`audit.evaluation_gate_output_v1(v2_evaluation_gates, ortho_sha256)`,
`audit.georef_output_v1(v2_georef_checks)` and
`audit.acquisition_date_output_v1(v2_acquisition_date_estimates)` turn the processing
stages' rows into outputs; every check keeps its v2 tables. The georeferencing output is
stored with its check (`v2_georef_checks.audit_output`, set by a trigger). Nothing in the audit changes
`v2_datasets`.

### Exclusion

A dataset leaves the public surface only when its evaluation decision is `exclude`.
`audit.is_dataset_excluded(dataset_id)` and `audit.excluded_dataset_ids()` (owner-run)
are the one source. Row policies ask them on every read, so they read people's current
reviews alone and not the gate, which never excludes; a new source of exclusions must be
added to both. `internal.is_dataset_excluded_from_public_surface`,
`internal.public_surface_excluded_dataset_ids` and `internal.search_visible_dataset_ids`
call them, so the public dataset view, the archive, search, labels and AOIs, the
correction RPCs and PRIWA flights follow. Predictions are never hidden because of the
audit. The dataset views expose `audit_decision` (`keep`, `exclude`) and `is_audited`
through `internal.audit_decisions()`: audit readers see every decision, owners their
own, the public none. The export view, the factory and the north star read the decision;
"audited ok" is `keep`. `public.get_dataset_audit_summary(dataset_id)` gives anyone who
can see the dataset its outcome and the layers' verdict counts; for an excluded dataset (which only its owner and privileged readers can see) also
the exclusion's reason code (`evaluation_reason`, the fixed codes only, else `other`).

## Versions and reruns

Each check is a processing stage with its own task type, so a new model is a new task type
(`patch_quality_v2`, `evaluation_gate_v2`, ...) and a migration that switches what the audit
reads (for the patch classifier, `internal.patch_quality_version()`). A new ortho or prediction
is a rerun of the stage; dataset reviews stop counting with a new ortho, tile reviews belong to
the prediction label they showed.

## Access

Auditors, operators, the processor (`internal.is_audit_worker()`) and the analyst role read
everything; dataset owners and the public see nothing. Auditors insert their own reviews
(`reviewed_by` = themselves); a review with `in_benchmark` is an operator's. Nobody updates or
deletes a review. Tiles are made only through `audit.ensure_tile` and `audit.draw_target`, and
images only by the API's freeze. A policy that applies to reads calls its access function in a
scalar subquery, `using ((select internal.can_read_audit_checks()))`, so it runs once per
statement (DT-1532); a test keeps every policy of the schema in that form.

## Benchmarks

A benchmark is the `in_benchmark` tick on a person's review. The dataset evaluation
benchmark is the dataset evaluation reviews with the tick; the deadwood and tree cover
benchmarks are the tile reviews with the tick on that layer. There are no benchmark
tables, versions or split. The label shown is the newest review of the target, whoever gave it.

- `audit.draw_target(benchmark, skipped)` (operators; `dataset_evaluation`, `deadwood` or
  `forest_cover`) draws the next random target not yet ticked and not in `skipped`: a
  dataset the evaluation gate scored, or a random dataset first (not excluded, with a
  classifier scoring of the layer's preferred model) and then a random tile of that scoring at
  least 90% inside the AOI, which gets its audit tile. No row when nothing is left.
- Labeling is a plain insert into `dataset_human_reviews` or `tile_human_reviews` with
  `in_benchmark = true`. An operator's dataset label is also that dataset's review.
- `audit.remove_benchmark_target(benchmark, dataset_id, tile_id)` (operators) clears the
  tick on the target's reviews; the reviews stay. It returns how many lost the tick.
- The dataset evaluation benchmark shows the images the evaluation gate stored (its
  overview and native views). A tile is shown rendered on request from the COG
  (`/api/v1/audit/images/render/...`) until it is ticked: the tick freezes its crop, overlays
  and lossless masks into `audit.images` (`POST /api/v1/audit/tiles/freeze`), so the benchmark
  keeps the pictures it was labelled on. Tiles ticked before DT-1677 keep the LLM audit's
  renders.

The rewrite ticked the newest review of every labeled member of the open benchmark
versions (the DT-1272 gold labels included); members without a label, such as the 250
picked datasets of `dataset-evaluation-gold`, were dropped.

## The LLM audit (history)

Until DT-1677 the prediction quality check was an LLM audit: an audit worker on the
processing server sampled tiles, rendered them and asked Claude and OpenAI models for a
verdict, and `audit.finish_run` stored the runs. Its runs, check versions and rules, the
models' tile and dataset answers and every image row are in `audit_legacy` (read-only,
analysts and the service role); the image files stay under `audit/prediction_quality/`. The
pictures of tiles people reviewed are still in `audit.images`.

## API exposure

The app reaches these tables through PostgREST, which serves only the schemas it is
configured for. Locally and in CI, `supabase/config.toml` lists `audit` under
`api.schemas`. Clients name the schema, e.g. `client.schema('audit').table('tiles')`
(supabase-py and supabase-js).

Production (self-hosted Supabase on data2) still needs `audit` added to the PostgREST
setting before the review page goes live. That is a production
config change and needs explicit approval. On data2, in the Supabase Docker
directory:

```bash
cp .env .env.bak-$(date -u +%Y%m%dT%H%M%SZ)
grep '^PGRST_DB_SCHEMAS=' .env   # expected: public,storage,graphql_public
sed -i '/^PGRST_DB_SCHEMAS=/ s/$/,audit/' .env
docker compose up -d rest
```

To check it, request `/rest/v1/checks` with the header `Accept-Profile: audit` as an
auditor; it lists the four checks. To roll back, restore the backup and run the same
`docker compose up -d rest`.

The review page's images need one change to the host nginx on data2
(`/apps/deadtrees/nginx/conf/storage-server.conf`, not this repository; see
`docs/playbooks/dataset-access-rollout.md`): add `audit/images/(files|render)/` to the
ticket location `^/api/v1/(datasets/[0-9]+/files/|exports/|disturbance-benchmark/files/)` so
signed image links stay out of the access log, then `nginx -t` and reload. The images
work without it through `/api/v1/`; only the log hygiene is missing.

## Audit Review page

The list (`/dataset-audit`) reads `audit.review_list`, one row per dataset that is not
archived: the server pages, filters and sorts it, and each tab's count is a count request.
Its `outcome` column is the dataset's `dataset_outcomes` row, worked out only for the rows of
the page; the columns the filters use (`review_required`, `major_share`, the processing
stages, user reports, edits, reviewers) cost only when a filter uses them.
`audit.review_list_options()` gives the filters' choices. Save & Next asks the same list,
with the tab, filters and sort it was opened from, for the row after the current dataset. The detail page
(`/dataset-audit/<id>`, `frontend/src/components/DatasetAudit/`) reads the checks' outputs,
`patch_quality_layers` and the tiles of the shown scoring, and `current_dataset_human_reviews`,
and saves reviews into the two human review tables. A prediction step shows a layer's tiles on
the dataset map, coloured by verdict and ranked by p(major), with a drop-down for the layer's
other model predictions, in sync with the map's layer panel (the dataset page's drop-down); it
never asks for review. Images come from
`POST /api/v1/audit/images/access`, a signed link prefix for auditors (`can_audit`):
stored files are served from the data directory's `audit/` folder through nginx and never
statically, and tiles are rendered on request (`render_url`). **Edits & flags** (user reports and suggested prediction edits) are not part
of the audit and not guarded by the review lease; the lease (`dataset_audit_locks`)
guards the page's map edits (the AOI) and the AOI pick.

### Which AOI counts

Every AOI is kept: each model version's prediction (`aoi_segmentation_v1`, `_v2`, ...),
people's corrections and drawn AOIs. A rerun of a model version updates its own AOI in place.
`public.v2_dataset_aoi` gives each dataset one effective AOI, which the maps, downloads, tile
search, the later checks and `dataset_outcomes` (`aoi_id`, `aoi_selected`, `aoi_fallback`) use:

1. the AOI an audit reviewer chose in the AOI step, shown as "frozen" (`public.v2_aoi_selections`);
2. else a manual AOI: a correction, then a drawn AOI;
3. else the newest model version's prediction;
4. else a fallback AOI;
5. else a prediction without a model version (restored or lidar-derived);
6. newest first within each.

A fallback AOI (`public.v2_aoi_fallbacks`, with its reason) is a manual AOI that counts only
while the dataset has no model AOI: one a person drew with no model AOI to start from
(`no_model_shown`: before the AOI model existed or ran on the dataset), or an unchanged copy
of a model AOI that the audit page stored before it saved only edits
(`unchanged_model_copy`). Migrations mark them (DT-1682).

A frozen AOI stays when a new model version arrives; Unfreeze, or deleting the AOI, returns the
dataset to the default. Saving an edit of the frozen AOI freezes the edited AOI. The Audit
Review list's AOI column tags frozen, manual and fallback AOIs. Its Frozen AOI filter
(`audit.review_list.aoi_selected`) lists the frozen ones, and its AOI in use filter
(`audit.review_list.aoi_version`: `manual`, a model version, `fallback`, `prediction` for a
prediction without a version, or no AOI) lists datasets by the AOI that counts.

Apart from the audit, the list's Other group has:

- **Labeling queue** (`audit.labeling_queue`, read through `audit.labeling_queue_list`):
  datasets auditors are to label by hand, with status (to do, in progress, done) and
  assignee, and from the dataset's prediction edits the first and last edit, the editors
  and the number of edits. Auditors add and remove datasets by ID; the queue changes
  nothing on them.
- **Edits** (`audit.edits_list`): every dataset with prediction edits, who made them,
  the suggested ones still to decide and whether the dataset is on the labeling queue.
- **Flags** (`audit.flags_list`): every user report with its reporter and status.

Edits and Flags open the dataset's Edits & flags page (`/dataset-audit/<id>/edits-flags`).

Local QA: `scripts/qa/seed-audit-checks.py` seeds datasets with the checks
(`docs/qa/playbooks/auditor-check-review.md`).

## The saved audits

The saved manual audits live in `dataset_audit_legacy`; `dataset_audit` is a view over
it. They are read-only history: no role but the database owner writes them, no trigger
runs on them, and only the legacy list page's RPCs (`get_dataset_audits_with_emails`,
`get_dataset_audit_with_emails`) and the analyst role read them. Their keep or exclude no
longer counts (`20261210120000_old_manual_audit_no_longer_decides.sql`): a dataset nobody
reviewed in the Audit Review takes the evaluation gate's call. The old date decisions
(`acquisition_date_decisions`) are history too; `dataset_audit_suggestions` and
`public.audit_review_queue` are gone.
