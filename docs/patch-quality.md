# Patch quality

The `patch_quality_v1` processing stage gives every tile of an ortho an audit verdict for each
prediction layer. It replaced the LLM audit's sampled judging of prediction quality (DT-1677):
the LLM runs, verdicts and images are history in the `audit_legacy` schema.

Code: `processor/src/process_patch_quality.py`, `processor/src/patch_quality_v1/` and
`shared/tile_crops.py`. Tables: `v2_patch_quality` and `v2_patch_quality_tiles`
(`supabase/migrations/20261215160200_patch_quality.sql`); readers in
`20261215160400_patch_quality_readers.sql`.

## What it scores

The tiles are the embedding stage's grid (`v2_tile_embeddings`): 512 px windows of the
standardized ortho reprojected to 10 cm (`embedding_search.open_grid`), so 51.2 m, with at most
1% nodata. The stage reads the same local file the embedding stage tiled, so the geotiff stage
runs in the same queue entry, as for every stage that reads the ortho. Each tile's square is its
window in that grid, exactly the square CLIP embedded. Partial edge tiles are not in the grid, so
they are not scored, and a narrow or ragged ortho can have no tile at all: the stage then
finishes without a scoring. A dataset the embedding stage never tiled is backfilled with
`geotiff,embeddings_v1,patch_quality_v1`. A run of the geotiff stage with audit stages and the
embedding stage only (such as these) sends the owner no email. The AOI does not limit which tiles are scored: each tile stores its share
inside the AOI, and readers count only tiles at least 90% inside it.

Every active prediction label of the dataset is scored, not only the preferred model's: a
scoring is one label and one classifier version. A queued stage scores the labels that have no
scoring of its version yet and skips the others, so a new segmentation model's labels are scored
the next time the stage runs (queue it after the segmentation stage) without a new audit
version. A rerun of a segmentation model publishes a new label and deletes the old one, whose
scorings go with it. Only a new classifier is a new version (`patch_quality_v2`).

The classifier also sees the other layer's prediction, as in training. That context is the
preferred model's label of the other layer, since training used those almost exclusively; without
one, the same model's label of the other layer; else none. Each scoring records it.

Each tile is rendered as the classifier saw its tiles in fine-tuning (`shared/tile_crops.py`):
warped from the local ortho to 1024 px at 5 cm in the grid's UTM zone and darkened outside the
AOI, with every label involved rasterised from its polygons. The backbone runs once per tile for
all its scorings; the polygons are read once per block of 4 x 4 tiles.

For each tile and scored label the stage stores the verdict a reviewer would give and its four
probabilities:

- **ok:** no visible error.
- **minor:** under 20% of the tile is incorrect.
- **major:** over 20% of the tile is incorrect.
- **ambiguous:** no one can reliably tell what is right.

The incorrect area is the area marked wrongly plus the area missed. Tree cover includes every
standing tree, live or dead. The verdict is the argmax of log p plus per-layer offsets tuned for
agreement with human reviewers (deadwood 0 / 0 / -0.75 / 0, tree cover 0 / 0 / +0.25 / -4 for
ok / minor / major / ambiguous); with them tree cover is never ambiguous. p(major) is the major
score that ranks tiles for review. It is not calibrated: training weighted the verdicts
inversely to their frequency.

## The model

A frozen DINOv2 ViT-B/14 with 4 registers (`vit_base_patch14_reg4_dinov2.lvd142m`, 518 px input,
37 x 37 patch tokens) and a small trained head. The head also sees both prediction masks: the
scored layer as the four 2 x 2 sub-patch shares of each token, the other layer's share per token
and a layer flag, so one head serves both layers. The probabilities are the softmax of each head's
four verdict logits, averaged over four views (the tile rotated by 0, 90, 180 and 270 degrees) and
over three heads trained with different seeds. In the research CV, these four views matched all 8
dihedral views (rotations and flips) on every measure at half the cost; one or two views lost
about 0.01 deadwood major AUC and gave more false tree cover majors.

The head was trained in the research project (release v2, recipe `soft_bal`): pretraining on
simulated ok, minor and major errors from 1,059 other orthos, then fine-tuning on all 1,002
labelled benchmark tile layers. The release has no held-out estimate because it saw every label.
The same recipe in 5-fold cross-validation by site reached Cohen's kappa 0.36 for deadwood and
0.22 for tree cover against the human verdicts (the production Haiku judge: 0.28 and 0.17), and
a major AUC of 0.93 for both. Tree cover majors are over-called about twofold.

The asset `models/patch_quality_v1` holds `manifest.json`, the backbone
(`dinov2_vitb14_reg4.safetensors`) and the heads (`head_s0..2.safetensors`).
`scripts/package_patch_quality_model.py` builds it from the research release and checks it
against the release's reference probabilities (within 1e-4, every verdict equal, fp32 on the CPU)
before it can be uploaded; `make
download-patch-quality-model` fetches it.

## What it stores

`v2_patch_quality` holds one scoring per label and classifier version: the label, its layer and
model, the context label, the ortho, the grid's UTM zone, timings, and the verdict counts over
the tiles at least 90% inside the AOI. `v2_patch_quality_tiles` holds a scoring's tiles: the
window (the same as `v2_tile_embeddings` and `audit.tiles`), the AOI share, the verdict and the
four probabilities. Footprints come from `v2_tile_embeddings`.

The stage opens a scoring (`start_patch_quality`), stores its tiles in parts, then completes it
(`complete_patch_quality`), which refuses unless every tile is there and replaces the label's
earlier scoring of the same version. Readers take complete scorings only, so they never see a
half-stored one. Only the processor writes; auditors and analysts read.

## How the audit reads it

- `audit.patch_quality_layers`: a dataset's scored labels of the version in use
  (`internal.patch_quality_version()`), with counts; `is_preferred` marks the preferred models'.
- `audit.dataset_outcomes` and so `audit.review_list` and the dataset summary: per layer the
  counts of the preferred label. The major share is major / (ok + minor + major) over tiles at
  least 90% inside the AOI. The segmentation audit never asks for review, and a person's tile
  review does not change the counts.
- Audit Review shows a layer's tiles on the dataset map (`audit.patch_quality_tiles`), ranked by
  p(major), with a drop-down for the layer's other model predictions, the same pick as the map's
  layer panel and the dataset page's (a label not scored yet says so). Tile images are rendered on
  request from the COG (`/audit/images/render/...`, `api/src/routers/audit_tiles.py`).
- Benchmark tiles are drawn from the preferred labels' tiles inside the AOI
  (`audit.draw_target`). A tile ticked into a benchmark is frozen (`POST /audit/tiles/freeze`):
  its raw crop and an overlay and lossless mask per prediction go to `audit.images`, so the
  benchmark keeps what it was labelled on.

## Limits

- Tiles with more than 2% nodata, crossing the AOI edge or coarser than 20 cm were never seen in
  training; their verdicts are untested. The grid already leaves out tiles over 1% nodata.
- The classifier saw almost only the preferred models' masks in training; verdicts on other
  models' labels (combined_v2) are untested.
- Combining tile verdicts into one number per dataset was never tested.
- The API renders a tile's square from its stored footprint, a few cm off the stage's exact
  square.
