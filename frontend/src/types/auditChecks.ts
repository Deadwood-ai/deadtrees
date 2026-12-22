/** Rows of the automated audit (audit schema, docs/audit-checks.md), with the columns the pages read.
 * People's answers are stored, and the evaluation gate's scores and the patch classifier's verdicts;
 * every result is a view. */

/** not_assessable: a person's "can't tell what the tile shows";
 * ambiguous: no one can reliably tell (shrub or tree, an unusual dieback), a person's answer or the classifier's */
export type AuditVerdict = "ok" | "minor" | "major" | "ambiguous" | "not_assessable";
export type AuditCheckKey = "dataset_evaluation" | "georef" | "acquisition_date" | "prediction_quality";
/** The checks a person answers about a whole dataset (audit.dataset_human_reviews.check_key). */
export type DatasetReviewCheck = "dataset_evaluation" | "georef" | "acquisition_date";
export type PredictionLayer = "deadwood" | "forest_cover";
/** The dataset evaluation's decision: a person's, the check's, and the one that counts
 * (audit.evaluation_decisions, and audit_decision on the public side). */
export type EvaluationDecision = "keep" | "exclude";

/** A square of the ortho a step shows on the map: an evaluation gate's native view. */
export interface IAuditTile {
  id: number;
  dataset_id: number;
  geometry: GeoJSON.Polygon;
}

/** raw, the overlays and the masks: a tile's crop and its predictions; raw and overview: the
 * evaluation gate's views and overview. */
export type AuditImageKind = "raw" | "deadwood_overlay" | "forest_cover_overlay" | "deadwood_mask" | "forest_cover_mask" | "overview";

/** A stored picture a step shows: a tile's (audit.images) or one of the evaluation gate's. */
export interface ICheckImage {
  kind: AuditImageKind;
  /** below the data directory, starting with audit/ */
  storage_path: string;
  /** the crop it shows; null for the dataset overview */
  tile_id: number | null;
  /** the prediction an overlay shows; null for a raw image */
  prediction_label_id: number | null;
  width?: number;
  height?: number;
}

/** One row of audit.images: a stored picture of a tile a person reviewed. */
export interface IAuditImage extends ICheckImage {
  id: number;
  /** the old LLM audit run that rendered it; null for a crop frozen when its tile joined a benchmark */
  run_id: number | null;
  dataset_id: number;
  width: number;
  height: number;
}

/** A picture of a grid tile the API renders on the fly (nothing is stored): its path below the
 * image grant's render link. */
export interface IRenderedImage {
  kind: AuditImageKind;
  render_path: string;
  width: number;
  height: number;
}

/** A picture the audit shows: a stored one or one the API renders. */
export type IShownImage = ICheckImage | IRenderedImage;

/** A view the evaluation gate scored (public.v2_evaluation_gates.views). */
export interface IGateView {
  /** a 24 m patch on the footprint grid, or a window at native resolution */
  kind: "patch" | "native";
  /** the view's review score, 0 to 1 */
  score: number;
  /** 0 at the footprint's edge, 1 in its centre */
  depth: number;
  /** the COG window: col, row, width, height */
  window: [number, number, number, number];
  footprint: GeoJSON.Polygon;
  /** the stored image of a native view; null for a patch */
  image: string | null;
}

/** One row of public.v2_evaluation_gates: the evaluation gate's score of a dataset. */
export interface IEvaluationGate {
  dataset_id: number;
  model_version: string;
  /** the ortho the gate scored */
  ortho_sha256: string;
  /** the mean of the view scores; null when the COG is empty or no view could be read */
  score: number | null;
  /** the score from which a dataset is reviewed, per target (share of the benchmark's exclusions sent to review) */
  thresholds: Record<string, number>;
  empty: boolean;
  overview_path: string;
  views: IGateView[];
  updated_at: string;
}

/** Why the gate keeps or sends to review (audit.evaluation_gate_output_v1). */
export type GateWhy = "below_threshold" | "at_or_above_threshold" | "empty" | "unscored" | "other_ortho" | "no_threshold";

/** The gate's call under its rules (audit.dataset_outcomes.evaluation_gate): keep below the
 * threshold of the target on the present ortho, else review. The gate never excludes. */
export interface IGateOutput {
  status: "keep" | "review";
  why: GateWhy;
  score: number | null;
  threshold: number | null;
  /** the share of the benchmark's exclusions the threshold sends to review, in percent */
  target: number;
  model_version: string;
  scored_at: string;
}

/** The patch classifier's verdict on a tile (docs/patch-quality.md); it never says "can't tell". */
export type PatchQualityVerdict = Exclude<AuditVerdict, "not_assessable">;

/** One row of audit.patch_quality_layers: a prediction label the patch classifier scored on every
 * 51.2 m tile of the dataset, with its verdict counts over the tiles at least 90 % inside the AOI.
 * The preferred model's label of each layer counts for the dataset (audit.dataset_outcomes). */
export interface IPatchQualityLayer {
  scoring_id: number;
  dataset_id: number;
  label_id: number;
  layer: PredictionLayer;
  /** the segmentation model, e.g. deadwood_segmentation_v1_moehring */
  model: string;
  is_preferred: boolean;
  /** the other layer's label the classifier saw with it */
  context_label_id: number | null;
  model_version: string;
  /** every grid tile, and the ones at least 90 % inside the AOI, which the verdict counts are of */
  tiles: number;
  inside: number;
  ok: number;
  minor: number;
  major: number;
  ambiguous: number;
  completed_at: string;
}

/** The classifier's verdict on a tile and its probabilities; p_major ranks tiles for review and is not calibrated. */
export interface ITileVerdict {
  verdict: PatchQualityVerdict;
  p_ok: number;
  p_minor: number;
  p_major: number;
  p_ambiguous: number;
  /** the share of the tile inside the AOI, 0 to 1: the counts take tiles from 0.9 */
  aoi_share: number;
}

/** A tile of a scoring (audit.patch_quality_tiles): its window in the embedding grid, footprint and verdict. */
export interface IPatchQualityTile extends ITileVerdict {
  /** the tile on the page: its window, "x0,y0" (the same in every scoring of the dataset) */
  id: string;
  pixel_x0: number;
  pixel_y0: number;
  geometry: GeoJSON.Polygon;
  /** its audit tile (audit.tiles) once someone reviewed or drew it; audit.ensure_tile makes one */
  tile_id: number | null;
}

/** A person's answer on an error type: seen (true) or not sure. */
export type ProblemTag = true | "unsure";

/** A person's answer about a whole dataset on one check (audit.dataset_human_reviews, and the
 * newest per check in audit.current_dataset_human_reviews). */
export interface IDatasetReview {
  id: number;
  dataset_id: number;
  check_key: DatasetReviewCheck;
  decision: EvaluationDecision | null;
  exclude_reason: string | null;
  cog_issue: boolean | null;
  thumbnail_issue: boolean | null;
  georef_status: GeorefAnswer | null;
  date_replace: boolean | null;
  note: string | null;
  in_benchmark: boolean;
  reviewed_by: string | null;
  created_at: string;
  /** the ortho (or the date advice) changed since: it no longer counts */
  stale?: boolean;
  /** the reviewer's email, added by the page for auditors */
  reviewer_email?: string | null;
}

/** A person's answer about a tile and layer (audit.tile_human_reviews). */
export interface ITileReview {
  id: number;
  dataset_id: number;
  tile_id: number;
  layer: PredictionLayer;
  /** the prediction the person judged */
  prediction_label_id: number | null;
  verdict: AuditVerdict;
  problems: Record<string, ProblemTag> | null;
  note: string | null;
  in_benchmark: boolean;
  reviewed_by: string | null;
  created_at: string;
  reviewer_email?: string | null;
}

/** What a page inserts: the database fills id, reviewed_by, created_at and the evidence key. */
export type DatasetReviewInput = Pick<IDatasetReview, "dataset_id" | "check_key"> &
  Partial<Pick<IDatasetReview, "decision" | "exclude_reason" | "cog_issue" | "thumbnail_issue" | "georef_status" | "date_replace" | "note" | "in_benchmark">>;
export type TileReviewInput = Pick<ITileReview, "dataset_id" | "tile_id" | "layer" | "prediction_label_id" | "verdict" | "problems"> &
  Partial<Pick<ITileReview, "note" | "in_benchmark">>;

/** What a check looked at on a dataset: the crops it shows on the map and their images (the
 * evaluation gate's native views). */
export interface IAuditCheckEvidence {
  /** in the order the page numbers them */
  tiles: IAuditTile[];
  images: ICheckImage[];
}

/** The dataset's automated checks: what each looked at and what it said. */
export interface IAuditChecks {
  /** false while the audit schema cannot be read (not exposed on this server) */
  available: boolean;
  checks: Partial<Record<AuditCheckKey, IAuditCheckEvidence>>;
  /** the evaluation gate's row, when the stage has run */
  gate: IEvaluationGate | null;
  /** the prediction labels the patch classifier scored, each layer's preferred one first */
  scorings: IPatchQualityLayer[];
}

/** People's answers on a dataset: the dataset reviews as they count now, and the tile reviews. */
export interface IAuditReviews {
  /** the newest review per check (stale ones marked) */
  datasetReviews: IDatasetReview[];
  /** every tile review of the dataset, newest first: the newest per tile, layer and prediction counts */
  tileReviews: ITileReview[];
}

/** What a person still has to look at on a dataset (audit.dataset_outcomes.review_required), in page order. */
export type ReviewItem = "evaluation" | "aoi" | "georef" | "date";
/** A person's georeferencing answer: within 15 m, more than 15 m off, or nothing to compare with. */
export type GeorefAnswer = "passed" | "not_passed" | "no_reference";
/** The georeferencing status: the check's estimated offset, needs_review (the references do not
 * support a reliable estimate), no_reference or unavailable (reference providers did not answer
 * through every retry), unless a person's answer replaces it. */
export type GeorefStatus = "estimated" | "needs_review" | "unavailable" | GeorefAnswer;

/** One row of audit.dataset_outcomes: every dataset with each check's output (a person's
 * correction included), whether a person still has to review it and where the values come from. */
export interface IAuditDatasetResult {
  dataset_id: number;
  current_status: string | null;
  is_processing_done: boolean;
  evaluation_decision: EvaluationDecision | null;
  evaluation_source: "reviewer" | "check" | null;
  /** the evaluation gate's score of the dataset */
  evaluation_score: number | null;
  /** the evaluation gate's call; null before the stage ran */
  evaluation_gate: IGateOutput | null;
  cog_issue: boolean | null;
  thumbnail_issue: boolean | null;
  aoi_exists: boolean;
  aoi_created_at: string | null;
  aoi_source: string | null;
  aoi_model_version: string | null;
  /** the AOI is empty: the model found no usable area */
  aoi_empty: boolean;
  /** the effective AOI (public.v2_dataset_aoi) */
  aoi_id: number | null;
  /** a reviewer picked the effective AOI; otherwise it is the default (a manual AOI, else the newest model's, else a fallback) */
  aoi_selected: boolean;
  aoi_selected_at: string | null;
  /** the effective AOI is a fallback: a manual AOI that counts only without a model AOI */
  aoi_fallback: boolean;
  georef_status: GeorefStatus | null;
  georef_offset_m: number | null;
  georef_source: "reviewer" | "check" | null;
  date_replace: boolean | null;
  date_new: string | null;
  date_predicted: string | null;
  date_hdi80_days: number | null;
  date_model_version: string | null;
  date_estimated_at: string | null;
  phenology_probability: number | null;
  deadwood_total: number | null;
  deadwood_major: number | null;
  deadwood_minor: number | null;
  deadwood_ok: number | null;
  forest_cover_total: number | null;
  forest_cover_major: number | null;
  forest_cover_minor: number | null;
  forest_cover_ok: number | null;
  review_required: ReviewItem[];
  in_benchmark: boolean;
}

/** The audit rows of the dataset page (public.get_dataset_audit_summary): the findings data users
 * judge a dataset by, the suggested date (a reviewer's correction included) and, for an excluded
 * dataset, the exclusion's reason code. */
export type IDatasetAuditSummary = {
  /** why an excluded dataset was excluded: a code of the exclude reasons, null otherwise */
  evaluation_reason?: string | null;
} & Pick<
  IAuditDatasetResult,
  | "review_required"
  | "evaluation_decision"
  | "georef_status"
  | "georef_offset_m"
  | "date_replace"
  | "date_new"
  | "deadwood_total"
  | "deadwood_major"
  | "deadwood_minor"
  | "forest_cover_total"
  | "forest_cover_major"
  | "forest_cover_minor"
>;
