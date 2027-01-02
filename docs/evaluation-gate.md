# Evaluation gate (`evaluation_gate_v1`)

The first step of the automated audit (DT-1659; the check began as DT-1483, parent
DT-1470): per upload, keep it or have a person review it. The gate never excludes; a
person makes every exclusion. Like the georeferencing check
([georef-check.md](georef-check.md)) it is a processing stage that stores one row per
dataset, and the audit reads its call from that row when it is read
([audit-checks.md](audit-checks.md)).

Code: `processor/src/evaluation_gate_v1/` and `processor/src/process_evaluation_gate.py`.
Until December 2026 the dataset evaluation was an audit worker check in which vision models
(Haiku, Luna) judged an overview and four tiles; its runs stay in `audit.runs` as history
and nothing reads them.

## What it looks at

The orthophoto alone, read from the stored COG (streamed with range requests, so private
datasets work, `utils/stored_inputs.read_stored_cog`):

| Image | What |
|---|---|
| Overview | at most 2048 px, no-data black (footprint padding without a mask counts as no-data, as in `utils/nodata.py`), JPEG at quality 90; the views are placed on it |
| Patches | up to 48 squares of 24 m read at 7.5 cm (native when coarser) on a regular grid over the footprint, at least 0.8 half-patch from its edge |
| Native views | 8 windows of 512 px at native resolution, spread over the deeper half of the footprint (farthest-point sampling) |

A view with less than 70 % valid pixels is dropped. Each view gets:

- a CLIP ViT-B/16 embedding (64 PCA components) and contrastive prompt scores (smear,
  blur, dark, bright, non-RGB, harmless look-alikes, each against the good prompts), from
  the view as shortest side to 256 px, centre crop, then 224 px;
- hand statistics: for patches structure-tensor coherence, Laplacian ratio, gradient
  energy, orientation entropy, exposure and colour; for native views the detail lost when
  shrunk 2, 4 and 8 times, 8 px block edges, clipping and vegetation brightness;
- its depth: distance to the footprint edge over the largest such distance.

A gradient-boosting classifier (three seeds, averaged) scores each view; the upload's score
is the mean of its view scores. An empty COG (under 0.5 % of the overview is valid data) or
one without a readable view has no score.

CLIP runs in fp16 on a GPU, as the training features were made, else in fp32 on the CPU.
On 24 benchmark uploads both were within 0.0007 of the training features. An upload takes
about 11 s on 6 CPU threads (most of it CLIP), less on a GPU; memory stays near 2 GB
whatever the size of the ortho, because only small windows are read.

On 20 benchmark uploads the stage scored as the training code did: identical (within
1e-6) on the same overview, and within 0.04 (median 0.0025, no call changed) with the
overview read again from the COG, whose pixels differ slightly between GDAL and JPEG
library versions.

## The model

`models/evaluation_gate_v1` (`make download-gate-model`, part of
`make download-processor-assets`), built by `scripts/package_evaluation_gate_model.py` from
the trained gate (`gate_model.joblib`, dataset evaluation benchmark, report section 4.6):

- `gate.npz`: per seed the PCA mean and components and the node tables of the
  gradient-boosting trees. The processor never unpickles model files, so the scikit-learn
  model is exported to arrays and `evaluation_gate_v1/classifier.py` walks the trees as
  scikit-learn does; the script checks the export against scikit-learn's predictions.
- `clip/`: `openai/clip-vit-base-patch16` as safetensors.
- `manifest.json`: the version stored with every row (now `simple_b16_nocrop_mean@2026-12-08`)
  and the thresholds per target, the share of the benchmark's exclusions sent to review
  (median over the repeats of the nested cross-validation).

Cross-validated on 693 benchmark uploads at the 90 % target: 19 % go to review, 3.2 of 81
exclusions get through. At 95 %: 23.5 % review. A new model is a new manifest version; the
stage reruns where the stored `model_version` differs (`scripts/requeue_evaluation_gate.py`).

## What it stores

`public.store_evaluation_gate(p_gate)` (the processor only) writes `v2_evaluation_gates`,
one row per dataset, replaced on rerun:

- `model_version`, `ortho_sha256` (the ortho it scored), `score`, `thresholds`, `empty`;
- `views`: per view its kind, score, depth, COG window and EPSG:4326 footprint (kept for a
  heatmap of the view scores over the footprint, not built yet), and the image of each
  native view;
- `overview_path` and the native views' images: JPEGs on the storage server in a folder of
  their own per scoring, `audit/evaluation_gate/<dataset>/<key>/` (`overview.jpg`,
  `native-<n>.jpg`), served to auditors through the Audit Review's signed image links. The
  images go up first, then the row; the replaced row's folder is removed after;
- `metadata`: device, resolutions, valid share, view counts, seconds.

## Keep or review

`audit.evaluation_gate_call_v1` gives the call (evaluation-gate-rules-v1: target 90 %; the
threshold is the model's for that target, 0.415 for the current model):

- `keep` when the row scored the dataset's present ortho and its score is under the
  threshold (`below_threshold`);
- `review` otherwise: `at_or_above_threshold`, `empty`, `unscored`, `other_ortho` (an
  earlier ortho was scored and the stage has not run on the new one) or `no_threshold`.

`audit.evaluation_gate_output_v1(row, ortho_sha256)` is the call with the score, model version
and time as JSON. Passing the row loads its `views`, so where only the call matters read
`evaluation_gate_call_v1`.

The evaluation decision (`audit.evaluation_decisions`) is a person's review of the present
ortho, else the gate's keep. A gate review
puts the dataset in the review list (`review_required` `evaluation`) until a person
answers. Exclude is the only reason a dataset leaves the public surface, and only a person
gives it. COG and thumbnail issues are a reviewer's answers.

## Benchmark

The dataset evaluation benchmark is the reviews with the benchmark tick; new targets are
drawn from the datasets the gate scored (`audit.draw_target`), and the labeler shows the
gate's overview and native views.

## Rerun and rollout

New uploads run the stage last (`UPLOAD_TASK_TYPES`). A new ortho needs the stage again:
until it runs, the row is of another ortho and the dataset goes to review. Reruns in bulk:
`scripts/requeue_evaluation_gate.py` (datasets without a row, of another model or another
ortho).

Going live:

1. Upload the model archive (`evaluation_gate_v1.tar.gz`) to `<ASSETS_BASE_URL>/models/`
   and stage it on every processor host (`make download-gate-model`).
2. Merge: the migrations switch the decision to the gate. The models' old calls (keep,
   exclude, unsure) stop counting at once; datasets the gate has not scored keep a person's
   or the old manual audit's decision, or have none and ask nobody until they are scored.
   A dataset the models kept stays public but is no longer "audited ok" (owner's panel,
   export, factory) until the gate keeps it, so import before the next export sync.
3. Import the offline backfill of the existing datasets, on a processor host:
   `scripts/import_evaluation_gates.py <rows.jsonl> --images <folder> --manifest
   assets/models/evaluation_gate_v1/manifest.json` (`--dry-run` first). It takes a row
   only where the dataset's COG is still the one scored, and never replaces a row the stage
   wrote unless `--force`.
4. Queue the stage for what the backfill left out: `scripts/requeue_evaluation_gate.py`.

## Limits

- A map screenshot with a watermark (dataset 15484) scores low and is kept.
- The thresholds come from a benchmark rich in exclusions; on the whole archive about 1 %
  go to review at 90 %, and recall there is not measured.
