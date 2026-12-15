import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page, type Route } from "@playwright/test";
import { installLocalSession } from "./support/localAuth";
import { fulfillReviewList } from "./support/reviewListMock";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rgbGeoTiffFixture = path.resolve(
  __dirname,
  "../test/fixtures/geotiff/upload-validation/rgb-real-crop.tif",
);

const localSupabaseUrl =
  process.env.VITE_SUPABASE_URL ||
  process.env.SUPABASE_URL ||
  "http://127.0.0.1:54321";
const auditor = {
  id: "00000000-0000-4000-8000-0000000000a1",
  email: "auditor-local-e2e@example.com",
};
const reporter = {
  id: "00000000-0000-4000-8000-0000000000b2",
  email: "reporter-local-e2e@example.com",
};

const completeDataset = {
  id: 3001,
  user_id: reporter.id,
  created_at: "2026-01-02T03:04:05Z",
  file_name: "audit-pending-local.tif",
  license: "CC BY",
  platform: "drone",
  project_id: null,
  authors: ["Audit Local Contributor"],
  aquisition_year: "2024",
  aquisition_month: "5",
  aquisition_day: "6",
  additional_information: "Audit local smoke dataset",
  data_access: "public",
  citation_doi: null,
  archived: false,
  ortho_file_name: "audit-pending-local.tif",
  ortho_file_size: 12345,
  bbox: null,
  sha256: "local-audit-sha",
  current_status: "idle",
  is_upload_done: true,
  is_odm_done: true,
  is_ortho_done: true,
  is_cog_done: true,
  is_thumbnail_done: true,
  is_deadwood_done: true,
  is_forest_cover_done: true,
  is_combined_model_done: true,
  is_metadata_done: true,
  is_audited: false,
  has_error: false,
  error_message: null,
  cog_file_name: "audit-pending-local_cog.tif",
  cog_path: "/cog/audit-pending-local.tif",
  cog_file_size: 23456,
  thumbnail_file_name: "audit-pending-local.png",
  thumbnail_path: "/thumbnails/audit-pending-local.png",
  admin_level_1: "Germany",
  admin_level_2: "Bavaria",
  admin_level_3: "Local Forest",
  biome_name: "Temperate Broadleaf and Mixed Forests",
  has_labels: true,
  has_deadwood_prediction: true,
  freidata_doi: null,
  has_ml_tiles: false,
  audit_decision: null,
};

const auditedDataset = {
  ...completeDataset,
  id: 3002,
  file_name: "audit-completed-local.tif",
  is_audited: true,
  audit_decision: "keep",
};

const incompleteDataset = {
  ...completeDataset,
  id: 3003,
  file_name: "audit-processing-local.tif",
  is_cog_done: false,
  is_thumbnail_done: false,
  is_deadwood_done: false,
  is_forest_cover_done: false,
  is_combined_model_done: false,
  is_metadata_done: false,
  current_status: "cog",
};

const datasets = [completeDataset, auditedDataset, incompleteDataset];

/** A row of audit.dataset_outcomes: nothing run, nothing to review, unless overridden. */
const datasetResult = (dataset_id: number, over: Record<string, unknown> = {}) => ({
  dataset_id,
  current_status: "idle",
  is_processing_done: true,
  evaluation_decision: null,
  evaluation_source: null,
  evaluation_score: null,
  evaluation_gate: null,
  cog_issue: false,
  thumbnail_issue: false,
  aoi_exists: false,
  aoi_created_at: null,
  aoi_source: null,
  aoi_model_version: null,
  aoi_empty: false,
  aoi_id: 1,
  aoi_selected: false,
  aoi_selected_at: null,
  georef_status: null,
  georef_offset_m: null,
  georef_source: null,
  date_replace: null,
  date_new: null,
  date_predicted: null,
  date_hdi80_days: null,
  date_model_version: null,
  date_estimated_at: null,
  phenology_probability: 0.8,
  deadwood_total: null,
  deadwood_major: null,
  deadwood_minor: null,
  deadwood_ok: null,
  forest_cover_total: null,
  forest_cover_major: null,
  forest_cover_minor: null,
  forest_cover_ok: null,
  review_required: [],
  in_benchmark: false,
  ...over,
});

// The evaluation gate scored the dataset to review at 0.62, over the threshold: a person reviews it.
const gateSquare = [[[13.4, 52.5], [13.401, 52.5], [13.401, 52.501], [13.4, 52.501], [13.4, 52.5]]];
const evaluationGate = {
  dataset_id: completeDataset.id,
  model_version: "simple_b16_nocrop_mean@2026-12-08",
  ortho_sha256: "sha-complete",
  score: 0.62,
  thresholds: { "90": 0.415 },
  empty: false,
  overview_path: `audit/evaluation_gate/${completeDataset.id}/overview.jpg`,
  views: [
    ...[1, 2].map((n) => ({ kind: "native", score: 0.7, depth: 0.9, window: [0, 0, 512, 512], footprint: { type: "Polygon", coordinates: gateSquare }, image: `audit/evaluation_gate/${completeDataset.id}/native-${n}.jpg` })),
    { kind: "patch", score: 0.4, depth: 0.5, window: [0, 0, 320, 320], footprint: { type: "Polygon", coordinates: gateSquare }, image: null },
  ],
  updated_at: "2026-12-08T10:00:00Z",
};

// The dataset to review: the gate sends it to review, there is no AOI, and the references do not
// support a reliable georeferencing offset.
const datasetResults = [
  datasetResult(completeDataset.id, {
    evaluation_score: 0.62,
    evaluation_gate: { status: "review", why: "at_or_above_threshold", score: 0.62, threshold: 0.415, target: 90, model_version: evaluationGate.model_version, scored_at: evaluationGate.updated_at },
    georef_status: "needs_review",
    georef_offset_m: null,
    georef_source: "check",
    deadwood_total: 20,
    deadwood_major: 4,
    deadwood_minor: 2,
    deadwood_ok: 14,
    review_required: ["evaluation", "aoi", "georef"],
  }),
  datasetResult(auditedDataset.id, {
    evaluation_decision: "keep",
    evaluation_source: "reviewer",
    aoi_exists: true,
    georef_status: "estimated",
    georef_offset_m: 4.1,
    georef_source: "check",
  }),
  datasetResult(incompleteDataset.id, { is_processing_done: false, current_status: "cog" }),
];

/** audit.review_list: each dataset with its outcome, processing and the segmentation benchmark
 * selection. */
const reviewList = () =>
  datasets.map(({ id, ...dataset }) => {
    const result = datasetResults.find((r) => r.dataset_id === id)!;
    const { review_required, evaluation_decision, evaluation_score, is_processing_done } = result;
    return { ...dataset, dataset_id: id, result, review_required, evaluation_decision, evaluation_score, is_processing_done, failed_stage: null, reviewers: [], reference: id === auditedDataset.id };
  });

const place = (id: number) => {
  const { dataset_id, aquisition_year, aquisition_month, aquisition_day, admin_level_1, admin_level_3 } = reviewList().find((r) => r.dataset_id === id)!;
  return { dataset_id, aquisition_year, aquisition_month, aquisition_day, admin_level_1, admin_level_3 };
};

/** audit.edits_list: the complete dataset has two suggested edits by the reporter. */
const editsList = () => [
  { ...place(completeDataset.id), edits: 2, pending_edits: 2, editors: [reporter.id], last_edited_at: "2026-01-05T03:04:05Z", in_labeling_queue: false },
];

/** audit.flags_list: one row per user report. */
const flagsList = () =>
  flags.map(({ id, dataset_id, created_by, created_at, status, is_ortho_mosaic_issue, is_prediction_issue, description }) => ({
    ...place(dataset_id),
    flag_id: id,
    created_by,
    created_at,
    status,
    is_ortho_mosaic_issue,
    is_prediction_issue,
    description,
  }));

const audits = [
  {
    dataset_id: auditedDataset.id,
    audit_date: "2026-01-03T03:04:05Z",
    is_georeferenced: true,
    has_valid_acquisition_date: true,
    acquisition_date_notes: "Date is plausible",
    has_valid_phenology: false,
    phenology_notes: "Outside expected season",
    deadwood_quality: "sentinel_ok",
    deadwood_notes: "Some model noise",
    forest_cover_quality: "great",
    forest_cover_notes: "Tree cover looks good",
    aoi_done: false,
    has_cog_issue: false,
    cog_issue_notes: null,
    has_thumbnail_issue: false,
    thumbnail_issue_notes: null,
    audited_by: auditor.id,
    notes: "Needs minor cleanup",
    has_major_issue: null,
    final_assessment: "fixable_issues",
    reviewed_at: null,
    reviewed_by: null,
    audited_by_email: auditor.email,
    uploaded_by_email: reporter.email,
    reviewed_by_email: null,
  },
];

const flags = [
  {
    id: 81,
    dataset_id: completeDataset.id,
    created_by: reporter.id,
    is_ortho_mosaic_issue: true,
    is_prediction_issue: false,
    description: "Mosaic seam is visible in the north-east corner.",
    status: "acknowledged",
    created_at: "2026-01-04T03:04:05Z",
    updated_at: "2026-01-04T03:04:05Z",
  },
];

// The check's grid near (8.0, 48.0): 1000 x 1000 px of 1 Mercator metre (~0.67 m on the ground).
const georefGrid = { bounds_3857: [890456, 6106755, 891456, 6107755], width: 1000, height: 1000 };
const lonLatOf = (x: number, y: number) => [(x / 6378137) * (180 / Math.PI), (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * (180 / Math.PI)];
// Esri's fit moves the image 6 px east and 4 px north (~4.8 m NE); 14 of the 40 stored matches
// agree with it, the other 26 point anywhere within ~30 m, as on repetitive canopy.
const esriPairs = Array.from({ length: 40 }, (_, i) => {
  const [x, y] = [890456 + 25 * i, 6106755 + ((37 * i) % 1000)];
  const wobble = (k: number) => Math.sin(i * 12.9898 + k * 78.233) * 43758.5453 % 1;
  const [dx, dy] = i < 14 ? [6 + wobble(1), 4 + wobble(2)] : [45 * wobble(3), 45 * wobble(4)];
  return [...lonLatOf(x, y), ...lonLatOf(x + dx, y + dy), i < 14 ? 1 : 0];
});

// The georeferencing check: Esri has plenty of matches but bunched in three grid cells, the DOP's
// are inconsistent, so no reference supports an offset estimate.
const georefCheck = {
  dataset_id: completeDataset.id,
  model_version: "romav2.0.1",
  rules_version: "georef-rules-v1",
  decision: "uncertain",
  evidence_level: "insufficient",
  reason: "no_qualified_reference",
  p90_m: null,
  evidence_groups: 0,
  support: 0,
  edge_support: 0,
  used_aoi: true,
  reference_evidence: [
    { provider: "esri", group: "esri", matches: 2400, inliers: 2300, inlier_fraction: 0.95, cells: 3, support: 0, edge_support: 0, p50_m: null, p90_m: null, holdout_p90_m: [], vote: null, qualified: false, decides: false, reason: "clustered_matches", matrix: [[1, 0, 6], [0, 1, -4]], sample_pairs: esriPairs },
    { provider: "de-bw-dop20", group: "de-bw-dop20", matches: 1800, inliers: 800, inlier_fraction: 0.44, cells: 15, support: 0, edge_support: 0, p50_m: null, p90_m: null, holdout_p90_m: [], vote: null, qualified: false, decides: false, reason: "inconsistent_matches", matrix: null, sample_pairs: [] },
    { provider: "wayback-12457", group: "esri", matches: 4, inliers: 0, inlier_fraction: 0, cells: 0, support: 0, edge_support: 0, p50_m: null, p90_m: null, holdout_p90_m: [], vote: null, qualified: false, decides: false, reason: "no_fit", matrix: null, sample_pairs: [] },
  ],
  reference_errors: { maptiler: "blank imagery" },
  metadata: {
    seconds: 9.4,
    grid: georefGrid,
    references: {
      esri: { group: "esri", zoom: 18, capture_date: null, viewer: { kind: "xyz", url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", max_zoom: 18, attribution: "Esri" } },
      "de-bw-dop20": { group: "de-bw-dop20", zoom: null, capture_date: null, viewer: { kind: "wms", url: "https://owsproxy.lgl-bw.de/owsproxy/ows/WMS_LGL-BW_ATKIS_DOP_20_C", layers: "IMAGES_DOP_20_RGB", version: "1.3.0", format: "image/jpeg", attribution: "LGL BW" } },
      "wayback-12457": { group: "esri", zoom: 18, capture_date: "2019-06-02", viewer: { kind: "xyz", url: "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/12457/{z}/{y}/{x}", max_zoom: 19, attribution: "Esri" } },
    },
  },
  updated_at: "2026-10-02T06:00:00Z",
};

// the patch classifier's scorings of the dataset to review: the preferred deadwood model and a
// second one, over the same two grid tiles (the major one first, the other with its audit tile)
const square = (x: number) => ({ type: "Polygon", coordinates: [[[13.4 + x, 52.5], [13.401 + x, 52.5], [13.401 + x, 52.501], [13.4 + x, 52.501], [13.4 + x, 52.5]]] });
const scoring = (scoring_id: number, label_id: number, model: string, is_preferred: boolean, major: number) => ({
  scoring_id, dataset_id: completeDataset.id, label_id, layer: "deadwood", model, is_preferred, context_label_id: 7101, model_version: "patch_quality_v1",
  tiles: 2, inside: 2, ok: 2 - major, minor: 0, major, ambiguous: 0, completed_at: "2026-12-15T10:00:00Z",
});
const auditRows: Record<string, Array<Record<string, unknown>>> = {
  patch_quality_layers: [scoring(55, 7001, "deadwood_segmentation_v1_moehring", true, 1), scoring(56, 7002, "deadwood_treecover_combined_v2", false, 0)],
};
const patchQualityTiles = [
  { pixel_x0: 512, pixel_y0: 0, geometry: square(0.001), aoi_share: 1, verdict: "major", p_ok: 0.05, p_minor: 0.1, p_major: 0.8, p_ambiguous: 0.05, tile_id: null },
  { pixel_x0: 0, pixel_y0: 0, geometry: square(0), aoi_share: 0.95, verdict: "ok", p_ok: 0.9, p_minor: 0.05, p_major: 0.03, p_ambiguous: 0.02, tile_id: 41 },
];

let savedAnswerPayloads: Array<Record<string, unknown>> = [];
let savedTileReviews: Array<Record<string, unknown>> = [];
let ensuredTiles: Array<Record<string, unknown>> = [];
let legacyAuditWrites = 0;
let auditLeaseCalls: Array<{ rpc: string; body: Record<string, unknown> }> = [];
let auditWriteLeaseHeaders: Array<string | undefined> = [];
let savedAoiPayloads: Array<Record<string, unknown>> = [];

const installAuthenticatedUser = async (
  page: Page,
  options: {
    canAudit: boolean;
    canOperate?: boolean;
    auditDatasetRequestFails?: boolean;
  },
) => {
  await installLocalSession(page, {
    user: auditor,
    supabaseUrl: localSupabaseUrl,
    refreshToken: "local-auditor-e2e-refresh-token",
  });

  await page.route(`${localSupabaseUrl}/rest/v1/**`, async (route) => {
    await fulfillSupabaseRequest(route, options);
  });

  await page.route("**/cogs/v1/**", async (route) => {
    const buffer = fs.readFileSync(rgbGeoTiffFixture);
    const range = route.request().headers().range;

    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        const requestedEnd = match[2] ? Number(match[2]) : buffer.length - 1;
        const end = Math.min(requestedEnd, buffer.length - 1);
        const chunk = buffer.subarray(start, end + 1);

        await route.fulfill({
          status: 206,
          headers: {
            "accept-ranges": "bytes",
            "content-length": String(chunk.length),
            "content-range": `bytes ${start}-${end}/${buffer.length}`,
            "content-type": "image/tiff",
          },
          body: chunk,
        });
        return;
      }
    }

    await route.fulfill({
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(buffer.length),
        "content-type": "image/tiff",
      },
      body: buffer,
    });
  });
};

const fulfillSupabaseRequest = async (
  route: Route,
  options: {
    canAudit: boolean;
    canOperate?: boolean;
    auditDatasetRequestFails?: boolean;
  },
) => {
  const request = route.request();
  const url = new URL(request.url());
  const segments = url.pathname.split("/").filter(Boolean);
  const resource = segments.at(-1);
  const method = request.method();
  const wantsObject =
    request.headers()["accept"]?.includes("vnd.pgrst.object") ?? false;

  if (segments.at(-2) === "rpc") {
    await fulfillRpc(route, resource);
    return;
  }

  if (resource === "privileged_users") {
    await fulfillJson(route, {
      id: 1,
      user_id: auditor.id,
      can_upload_private: false,
      can_audit: options.canAudit,
      can_view_all_private: false,
      can_operate: options.canOperate ?? false,
      created_at: "2026-01-01T00:00:00Z",
    });
    return;
  }

  if (resource === "v2_full_dataset_view") {
    const idFilter = url.searchParams.get("id");
    if (idFilter?.startsWith("eq.")) {
      const dataset = datasets.find(
        (row) => row.id === Number(idFilter.slice(3)),
      );
      await fulfillJson(
        route,
        wantsObject ? (dataset ?? null) : dataset ? [dataset] : [],
      );
      return;
    }

    await fulfillJson(route, datasets);
    return;
  }

  if (resource === "review_list") {
    const timeout = { code: "57014", message: "canceling statement due to statement timeout" };
    await (options.auditDatasetRequestFails ? route.fulfill({ status: 500, json: timeout }) : fulfillReviewList(route, reviewList()));
    return;
  }

  if (resource === "edits_list") {
    await fulfillJson(route, editsList());
    return;
  }

  if (resource === "flags_list") {
    await fulfillJson(route, flagsList());
    return;
  }

  if (resource === "v2_logs") {
    await fulfillJson(route, [
      {
        id: 101,
        created_at: "2026-01-05T03:04:05Z",
        level: "ERROR",
        category: "processing",
        message: "COG conversion failed in local smoke fixture",
        origin: "processor",
        origin_line: 42,
      },
    ]);
    return;
  }

  if (resource === "v2_metadata") {
    await fulfillJson(route, []);
    return;
  }

  if (resource === "v2_georef_checks") {
    const forDataset = url.searchParams.get("dataset_id") === `eq.${completeDataset.id}`;
    await fulfillJson(route, wantsObject ? (forDataset ? georefCheck : null) : forDataset ? [georefCheck] : []);
    return;
  }

  if (resource === "v2_evaluation_gates") {
    const forDataset = url.searchParams.get("dataset_id") === `eq.${completeDataset.id}`;
    await fulfillJson(route, forDataset ? [evaluationGate] : []);
    return;
  }

  if (resource === "dataset_outcomes") {
    // only the columns the page selects, as PostgREST answers: a column it forgets stays unset
    const columns = (url.searchParams.get("select") ?? "*").split(",").map((c) => c.trim());
    const selected = (r: Record<string, unknown>) => (columns.includes("*") ? r : Object.fromEntries(columns.map((c) => [c, r[c]])));
    const idFilter = url.searchParams.get("dataset_id");
    const row = datasetResults.find((r) => idFilter === `eq.${r.dataset_id}`);
    await fulfillJson(route, idFilter ? (wantsObject ? (row ? selected(row) : null) : row ? [selected(row)] : []) : datasetResults.map(selected));
    return;
  }

  // the Audit Review stores answers as people's dataset reviews
  if (resource === "dataset_human_reviews" && method === "POST") {
    const rows = request.postDataJSON() as Array<Record<string, unknown>>;
    savedAnswerPayloads.push(...rows);
    await fulfillJson(
      route,
      rows.map((row, i) => ({ id: 900 + savedAnswerPayloads.length + i, in_benchmark: false, reviewed_by: auditor.id, created_at: "2026-01-06T00:00:00Z", ...row })),
    );
    return;
  }

  if (resource && resource in auditRows) {
    await fulfillJson(route, auditRows[resource]);
    return;
  }
  if (resource === "tile_human_reviews") {
    const review = method === "POST" ? { ...(request.postDataJSON() as Record<string, unknown>) } : null;
    if (review) savedTileReviews.push({ id: 700 + savedTileReviews.length, created_at: "2026-01-06T00:00:00Z", ...review });
    await fulfillJson(route, review ? savedTileReviews.at(-1) : savedTileReviews);
    return;
  }

  if (resource === "v2_statuses") {
    await fulfillJson(route, wantsObject ? { is_in_audit: false } : []);
    return;
  }

  if (resource === "v2_aois" || resource === "v2_orthos") {
    if (resource === "v2_aois" && method === "POST") {
      auditWriteLeaseHeaders.push(request.headers()["x-audit-lease"]);
      const payload = request.postDataJSON();
      const rows = Array.isArray(payload) ? payload : [payload];
      savedAoiPayloads.push(...(rows as Array<Record<string, unknown>>));
      await fulfillJson(route, rows);
      return;
    }

    if (resource === "v2_aois" && savedAoiPayloads.length > 0) {
      const latestAoi = savedAoiPayloads.at(-1);
      await fulfillJson(route, wantsObject ? latestAoi : [latestAoi]);
      return;
    }

    await fulfillJson(route, wantsObject ? null : []);
    return;
  }

  // the legacy audit is read-only history: nothing may write it
  if (resource === "dataset_audit" && method !== "GET" && method !== "HEAD") {
    legacyAuditWrites += 1;
  }

  await fulfillJson(route, wantsObject ? null : []);
};

const fulfillRpc = async (route: Route, rpcName: string | undefined) => {
  if (rpcName === "patch_quality_tiles") return fulfillJson(route, patchQualityTiles);
  // the audit tile of a grid tile, made on first use
  if (rpcName === "ensure_tile") {
    ensuredTiles.push(route.request().postDataJSON() as Record<string, unknown>);
    return fulfillJson(route, 42);
  }

  if (rpcName === "review_list_options") {
    await fulfillJson(route, {
      countries: ["Germany"],
      stages: ["cog"],
      reviewers: [{ id: reporter.id, email: reporter.email }],
    });
    return;
  }

  if (rpcName === "factory_overview") {
    await fulfillJson(route, {
      as_of: "2026-01-06T00:00:00Z",
      since: "2025-12-30T00:00:00Z",
      counts: {},
      workers: [],
      cohorts: [],
      coverage: [],
    });
    return;
  }

  if (
    rpcName === "claim_dataset_audit_lock" ||
    rpcName === "release_dataset_audit_lock"
  ) {
    auditLeaseCalls.push({
      rpc: rpcName,
      body: route.request().postDataJSON() as Record<string, unknown>,
    });
    await fulfillJson(
      route,
      rpcName === "claim_dataset_audit_lock"
        ? { acquired: true, expires_at: "2026-01-06T00:10:00Z" }
        : null,
    );
    return;
  }

  if (rpcName === "get_dataset_audits_with_emails") {
    await fulfillJson(route, audits);
    return;
  }

  if (rpcName === "get_dataset_audit_with_emails") {
    const body = route.request().postDataJSON() as
      | { p_dataset_id?: number }
      | undefined;
    await fulfillJson(
      route,
      audits.filter((audit) => audit.dataset_id === body?.p_dataset_id),
    );
    return;
  }

  if (rpcName === "get_dataset_contributors_with_emails") {
    await fulfillJson(route, [
      {
        dataset_id: completeDataset.id,
        contributor_email: reporter.email,
      },
      {
        dataset_id: auditedDataset.id,
        contributor_email: reporter.email,
      },
    ]);
    return;
  }

  if (rpcName === "get_user_emails") {
    await fulfillJson(route, [{ user_id: reporter.id, email: reporter.email }]);
    return;
  }

  if (
    rpcName === "get_correction_contributors" ||
    rpcName === "get_pending_correction_locations" ||
    rpcName === "update_flag_status"
  ) {
    await fulfillJson(route, []);
    return;
  }

  await fulfillJson(route, []);
};

const fulfillJson = async (route: Route, json: unknown) => {
  await route.fulfill({
    contentType: "application/json",
    headers: { "content-range": "0-0/1" },
    json,
  });
};

test.describe("auditor local e2e", () => {
  test.beforeEach(() => {
    savedAnswerPayloads = [];
    savedTileReviews = [];
    ensuredTiles = [];
    legacyAuditWrites = 0;
    savedAoiPayloads = [];
    auditLeaseCalls = [];
    auditWriteLeaseHeaders = [];
  });

  test("non-auditor cannot open the audit workspace", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: false });

    await page.goto("/dataset-audit");
    await dismissCookieBanner(page);

    await expect(page.getByTestId("status-page-locked")).toBeVisible();
    await expect(page.getByText("Auditor access needed")).toBeVisible();
  });

  for (const canAudit of [true, false]) {
    test(`${canAudit ? "auditor" : "non-auditor"} sees the visual search on the dataset archive`, async ({
      page,
    }) => {
      await installAuthenticatedUser(page, { canAudit });

      await page.goto("/dataset");
      await dismissCookieBanner(page);

      // Visual search is public: the mode switch is offered to
      // every visitor next to the plain location/author search.
      await expect(page.getByTestId("dataset-search-input")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Search mode" }),
      ).toBeVisible();
    });
  }

  test("auditor moves through the Audit Review tabs, each the same table with a fixed chip", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true });

    await page.goto("/dataset-audit");
    await dismissCookieBanner(page);

    await expect(page.getByRole("heading", { name: "Audit Review", exact: true })).toBeVisible();
    const table = page.getByTestId("audit-review-table");
    await expect(table.getByText("Local Forest").first()).toBeVisible();
    // the list opens on finished datasets: the incomplete one is left out
    await expect(page.getByTestId("audit-list-count")).toHaveText("2 of 3 datasets");
    const count = page.getByTestId("audit-list-count");

    await page.getByText("Pending audit reviews").click();
    // a subset tab: n of N, with its chip fixed
    await expect(count.locator(".ant-tag")).toHaveText("Review required");
    await expect(count).toContainText("1 of 3 datasets");
    await expect(table.getByText("Needs review", { exact: true })).toBeVisible();
    await expect(table.locator(".ant-tag").filter({ hasText: "Georeferencing" })).toBeVisible();
    // the gate sent it to review and nobody decided yet: Review with the gate's score
    await expect(table.locator(".ant-tag").filter({ hasText: /^Review \(0\.62\)$/ })).toBeVisible();

    await page.getByText("All audits").click();
    await page.getByText("Filters").click();
    await page.getByPlaceholder("ID").fill(String(auditedDataset.id));
    await expect(count).toHaveText("1 of 3 datasets");
    await expect(table.locator(".ant-tag").filter({ hasText: /^OK$/ })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    // the gate's score: only the dataset it scored 0.62
    await page.getByLabel("Evaluation score from").fill("0.5");
    await expect(count).toHaveText("1 of 3 datasets");
    await expect(table.locator(".ant-tag").filter({ hasText: /^Review \(0\.62\)$/ })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();

    // the lists apart from the audit, under Other
    const other = page.getByTestId("audit-list-group-1");
    await expect(other.getByRole("heading", { name: "Other" })).toBeVisible();

    // Edits and Flags: their own tables, without the audit results
    await other.getByText("Edits", { exact: true }).click();
    const edits = page.getByTestId("edits-list-table");
    await expect(edits.getByText(reporter.email.split("@")[0])).toBeVisible();
    await expect(edits.getByText("2 to decide")).toBeVisible();
    await expect(edits.getByText("Evaluation")).toHaveCount(0);

    await other.getByText("Flags", { exact: true }).click();
    const flagRows = page.getByTestId("flags-list-table");
    await expect(flagRows.getByText("Mosaic seam is visible in the north-east corner.")).toBeVisible();
    await expect(flagRows.getByText("Acknowledged")).toBeVisible();
    await expect(flagRows.getByText(reporter.email.split("@")[0])).toBeVisible();
    await other.getByText("Segmentation Benchmark").click();
    await expect(page.getByRole("button", { name: "Generate patches" })).toBeVisible();

    await other.getByText("Legacy Manual Audits").click();
    await expect(page).toHaveURL(/view=legacy/);
    await expect(page.getByTestId("legacy-audit-list").getByText("Fixable issues")).toBeVisible();
    await expect(page.getByTestId("legacy-audit-list").getByText(auditor.email)).toBeVisible();

    await expect(page.getByText("⚙️ Processing")).toHaveCount(0);
  });

  test("the processing stages show behind a switch, and failed datasets have their own filter", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });

    // every stage, not just the finished datasets the list opens on
    await page.goto("/dataset-audit?stage=any");
    await dismissCookieBanner(page);
    const table = page.getByTestId("audit-review-table");
    await expect(table.getByText("Local Forest").first()).toBeVisible();
    const combined = table.getByRole("columnheader", { name: "Combined model" });
    await expect(combined).toHaveCount(0);

    await page.getByRole("switch", { name: "Processing stages" }).click();
    await expect(combined).toBeVisible();
    await expect(table.getByTestId("stage-cog_processing-succeeded")).toHaveCount(2);
    await expect(table.getByTestId("stage-cog_processing-not_run")).toHaveCount(1);
    // the switch stays as the auditor left it
    await page.reload();
    await expect(combined).toBeVisible();

    const failedRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.get("has_error") === "is.true");
    await page.getByRole("combobox", { name: "Processing Any stage" }).click();
    await page.getByTitle("Failed", { exact: true }).click();
    await failedRequest;
    await expect(page).toHaveURL(/stage=failed/);
    await expect(page.getByTestId("audit-list-count")).toHaveText("0 of 3 datasets");
  });

  test("the list asks the server for one page of its rows", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    const pageRequest = page.waitForRequest((request) => request.url().includes("/review_list?") && request.method() === "GET");
    await page.goto("/dataset-audit");
    await dismissCookieBanner(page);
    const url = new URL((await pageRequest).url());

    expect(url.searchParams.get("select")?.split(",")).toEqual(expect.arrayContaining(["dataset_id", "admin_level_1", "result:outcome", "has_error"]));
    expect(url.searchParams.get("order")).toBe("dataset_id.desc");
    expect([url.searchParams.get("offset"), url.searchParams.get("limit")]).toEqual(["0", "50"]);
    await expect(page.getByText("Local Forest").first()).toBeVisible();
  });

  test("the list reports dataset load failures instead of showing zero", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, {
      canAudit: true,
      auditDatasetRequestFails: true,
    });

    await page.goto("/dataset-audit");
    await dismissCookieBanner(page);

    await expect(
      page.getByText("The Audit Review list couldn’t load", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("DeadTrees didn’t respond. Check your connection and try again in a moment."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByText("All audits")).toHaveCount(0);
  });

  test("old processing deep link redirects operators to the Factory workspace", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true, canOperate: true });

    await page.goto("/dataset-audit?tab=processing");
    await dismissCookieBanner(page);

    await expect(page).toHaveURL(/\/factory$/);
    await expect(page.getByTestId("factory-page")).toBeVisible();
  });

  test("old processing deep link tells auditors without operator access where processing moved", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true, canOperate: false });

    await page.goto("/dataset-audit?tab=processing");
    await dismissCookieBanner(page);

    await expect(page.getByTestId("audit-processing-moved")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Audit Review", exact: true })).toBeVisible();
    await expect(page.getByText("Local Forest").first()).toBeVisible();
    await expect(page).toHaveURL(/tab=all/);
    await expect(page.getByRole("menuitem", { name: "Factory" })).toHaveCount(0);
  });

  test("auditor opens a dataset from the list and claims the review lease", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true });

    // a filtered list: leaving the review returns to it
    await page.goto(`/dataset-audit?tab=pending&id=${completeDataset.id}`);
    await dismissCookieBanner(page);
    // Save & Next asks for the next older row of that list, with its tab and filters
    const nextRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.getAll("dataset_id").includes(`lt.${completeDataset.id}`));
    await page.getByRole("button", { name: "Open" }).click();
    const next = new URL((await nextRequest).url()).searchParams;
    expect(next.get("review_required")).toBe("neq.{}");
    expect(next.getAll("dataset_id")).toEqual([`eq.${completeDataset.id}`, `lt.${completeDataset.id}`]);
    expect([next.get("order"), next.get("limit")]).toEqual(["dataset_id.desc", "1"]);

    await expect(page).toHaveURL(
      new RegExp(`/dataset-audit/${completeDataset.id}(?:\\?.*)?$`),
    );
    await expect(
      page.getByRole("heading", {
        name: new RegExp(`Audit Review: ${completeDataset.id}`),
      }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(reporter.email, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^3\. Georeferencing/ })).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^save Save$/i }),
    ).toBeVisible();
    expect(auditLeaseCalls[0]).toMatchObject({
      rpc: "claim_dataset_audit_lock",
      body: { p_dataset_id: completeDataset.id },
    });

    // Leaving through Cancel releases the same page lease; nothing changed, so it does not ask.
    const leaseId = auditLeaseCalls[0].body.p_lease_id;
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Leave Audit" })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/dataset-audit\\?tab=pending&id=${completeDataset.id}$`));
    await expect
      .poll(() =>
        auditLeaseCalls.some(
          (call) =>
            call.rpc === "release_dataset_audit_lock" &&
            call.body.p_lease_id === leaseId,
        ),
      )
      .toBe(true);
  });

  test("auditor sees the georeferencing output, its references and the matching viewer", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    // keep the reference basemap offline: an empty tile for every request
    await page.route(/arcgisonline\.com|wayback\.maptiles\.arcgis\.com|lgl-bw\.de/, (route) => route.fulfill({ status: 204 }));

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    const georef = await section(page, "Georeferencing");
    await expect(georef.getByText("The references do not support a reliable offset estimate: their matches are inconsistent or bunched in part of the image. Compare the drone image with them on the map.")).toBeVisible({ timeout: 20_000 });
    await expect(georef.getByText("3 of 16 cells")).toBeVisible();
    await expect(georef.getByText("800 of 1800 (44%)")).toBeVisible();
    for (const answer of ["Passed (≤ 15 m)", "Not passed (> 15 m)", "No reference imagery"]) await expect(georef.getByText(answer)).toBeVisible();

    // opening the section puts the map into georeferencing mode: reference picker, what to draw on
    // the drone image, the shift plot with the fit in words, opacity
    const panel = page.getByText("Map mode: Georeferencing").locator("..");
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Esri World Imagery (current) · 2300 matches")).toBeVisible();
    await expect(panel.getByTestId("audit-georef-fit")).toContainText("Fit: 4.8 m NE, scale 1.000, rotation 0.0°. 40 of 2400 matches drawn.");
    const plot = panel.getByTestId("audit-georef-offset-plot");
    await expect(plot.locator("circle[r='2.5']")).toHaveCount(14);
    await expect(plot.locator("circle[r='2']")).toHaveCount(26);
    await panel.getByRole("checkbox", { name: "Rejected matches (grey)" }).uncheck();
    await expect(plot.locator("circle[r='2']")).toHaveCount(0);
    for (const toggle of ["Fitted shift (blue +)", "Matches that agree", "Match lines"]) await expect(panel.getByRole("checkbox", { name: toggle })).toBeVisible();
    await expect(panel.getByText("Unavailable: maptiler (blank imagery)")).toBeVisible();
    await expect(panel.getByRole("slider")).toBeVisible();
    await panel.locator(".ant-select").click();
    await expect(page.getByText(/Esri Wayback, captured 2019-06-02 · 0 matches/).first()).toBeVisible();
  });

  test("the audit map has a scale and a ruler that measures between two clicks", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    await page.route(/arcgisonline\.com|wayback\.maptiles\.arcgis\.com|lgl-bw\.de/, (route) => route.fulfill({ status: 204 }));

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    const measure = page.locator(".dt-map-measure");
    await expect(measure.locator(".dt-map-scale-control-inner")).toHaveText(/^\d+ (mm|m|km)$/, { timeout: 20_000 });
    const ruler = page.getByRole("button", { name: "Measure a distance" });
    await expect(ruler).toHaveAttribute("aria-pressed", "false");
    await ruler.click();
    await expect(ruler).toHaveAttribute("aria-pressed", "true");

    // two clicks draw the line and its length; Escape ends measuring
    const map = page.getByTestId("dataset-audit-map");
    const box = (await map.boundingBox())!;
    await map.click({ position: { x: box.width / 2 - 120, y: box.height / 2 } });
    await map.click({ position: { x: box.width / 2 + 120, y: box.height / 2 + 40 } });
    await page.keyboard.press("Escape");
    await expect(ruler).toHaveAttribute("aria-pressed", "false");
  });

  test("the review line follows the answers on the page", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    await page.route(/arcgisonline\.com|wayback\.maptiles\.arcgis\.com|lgl-bw\.de/, (route) => route.fulfill({ status: 204 }));

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    const line = page.getByTestId("audit-review-required");
    await expect(line).toHaveText("Review required for Dataset evaluation, Area of interest, Georeferencing", { timeout: 20_000 });
    await (await section(page, "Georeferencing")).getByText("Passed (≤ 15 m)").click();
    await expect(line).toHaveText("Review required for Dataset evaluation, Area of interest");
    await expect(page.getByRole("button", { name: /^3\. Georeferencing/ })).not.toContainText("Review required");
  });

  test("the evaluation step shows the gate's call and what it saw", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    await page.route(/arcgisonline\.com|wayback\.maptiles\.arcgis\.com|lgl-bw\.de/, (route) => route.fulfill({ status: 204 }));
    await page.route("**/audit/images/access", (route) => fulfillJson(route, { files_url: "/audit-files", render_url: "/audit-render", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
    await page.route("**/audit-files/**", (route) => route.fulfill({ status: 404 }));

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    const evaluation = await section(page, "Dataset evaluation");
    await expect(evaluation.getByTestId("audit-evaluation-gate")).toContainText("Review: score 0.62, threshold 0.41 (90 % target)", { timeout: 20_000 });
    // the overview and the two native views, numbered as the crops on the map, with their scores
    await expect(evaluation.getByTestId("gate-images").getByRole("img")).toHaveCount(3);
    await expect(evaluation.getByTestId("gate-images")).toContainText("2 · 0.70");
  });

  test("an exclusion is not saved without its reason", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    await page.route(/arcgisonline\.com|wayback\.maptiles\.arcgis\.com|lgl-bw\.de/, (route) => route.fulfill({ status: 204 }));

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    const evaluation = await section(page, "Dataset evaluation");
    await evaluation.getByTestId("audit-evaluation-decision").getByText("Exclude", { exact: true }).click();
    await page.getByRole("button", { name: /^save Save$/i }).click();
    await expect(page.getByText("Pick why the dataset is excluded.")).toBeVisible();
    expect(savedAnswerPayloads).toHaveLength(0);
  });

  test("direct review links retain the list's navigation context", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true });

    await page.goto(`/dataset-audit/${completeDataset.id}`);
    await dismissCookieBanner(page);

    await expect(
      page.getByRole("heading", {
        name: new RegExp(`Audit Review: ${completeDataset.id}`),
      }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByRole("button", { name: /^right Save & Next$/i }),
    ).toBeVisible();
  });

  test("a prediction step ranks the classifier's tiles and stores a tile verdict as a review of the scored prediction", async ({ page }) => {
    await installAuthenticatedUser(page, { canAudit: true });
    await page.route("**/audit/images/access", (route) => fulfillJson(route, { files_url: "/audit-files", render_url: "/audit-render", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
    await page.route("**/audit-render/**", (route) => route.fulfill({ status: 404 }));

    await page.goto(`/dataset-audit/${completeDataset.id}?section=deadwood`);
    await dismissCookieBanner(page);
    // the preferred model's prediction first (the other one is in the drop-down), with its counts over the tiles inside the AOI
    const step = page.getByTestId("audit-prediction-step-deadwood");
    await expect(step.getByTestId("audit-prediction-model")).toContainText("deadwood_segmentation_v1_moehring (preferred)", { timeout: 20_000 });
    await expect(step.getByTestId("audit-layer-counts")).toContainText("Major 1 (50%)");
    // the tiles, the highest p major first; a click opens the tile's panel over the map
    const rows = step.getByTestId("audit-tile-list").locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await rows.first().click();
    const panel = page.getByTestId("tile-panel");
    await expect(panel.getByTestId("tile-position")).toHaveText("Tile 1 of 2");
    await expect(panel.getByTestId("classifier-verdict")).toContainText("p major 0.80");
    await expect(panel.getByAltText("The tile's raw image")).toHaveAttribute("src", new RegExp(`/audit-render/${completeDataset.id}/512/0/raw\\.jpg$`));
    await expect(panel.getByAltText("The tile's deadwood overlay image")).toHaveAttribute("src", /\/overlay-7001\.jpg$/);
    // the verdict starts from the classifier's major, which needs a failure mode: A dead trees missed, Enter saves
    await page.keyboard.press("Enter");
    expect(savedTileReviews).toHaveLength(0);
    await page.keyboard.press("a");
    await page.keyboard.press("Enter");
    await expect.poll(() => savedTileReviews.length).toBe(1);
    // the tile had no audit tile yet: it gets one first
    expect(ensuredTiles).toEqual([{ p_dataset_id: completeDataset.id, p_pixel_x0: 512, p_pixel_y0: 0 }]);
    // the database adds who reviewed (the mock adds the id and time)
    const review = { dataset_id: completeDataset.id, tile_id: 42, layer: "deadwood", prediction_label_id: 7001, verdict: "major", problems: { m1_dead_missed: true } };
    expect(savedTileReviews[0]).toEqual({ id: expect.any(Number), created_at: expect.any(String), ...review, note: null, in_benchmark: false });
    // on to the next tile by p major; the counts stay the classifier's, and Save stores nothing more
    await expect(panel.getByTestId("tile-position")).toHaveText("Tile 2 of 2");
    await expect(step.getByTestId("audit-layer-counts")).toContainText("Major 1 (50%)");
    expect(savedAnswerPayloads).toHaveLength(0);
  });

  test("auditor answers the review, draws the AOI, and Save stores only dataset reviews", async ({
    page,
  }) => {
    await installAuthenticatedUser(page, { canAudit: true });

    await page.goto("/dataset-audit?tab=pending");
    await dismissCookieBanner(page);
    await page.getByRole("button", { name: "Open" }).click();

    await expect(page).toHaveURL(
      new RegExp(`/dataset-audit/${completeDataset.id}(?:\\?.*)?$`),
    );
    await expect(
      page.locator('[data-testid="dataset-audit-map"] .ol-viewport'),
    ).toBeVisible({ timeout: 20_000 });

    const evaluation = await section(page, "Dataset evaluation");
    await evaluation.getByTestId("audit-evaluation-decision").getByText("OK", { exact: true }).click();
    await evaluation.getByLabel("Note on the decision").fill("Sharp orthophoto, usable.");
    await (await section(page, "Georeferencing")).getByText("Passed (≤ 15 m)").click();

    await drawAuditAoi(page);
    await expect(page.getByText(/AOI defined/)).toBeVisible();
    await page.getByRole("button", { name: /^save Save AOI$/i }).click();
    await expect.poll(() => savedAoiPayloads.length, { timeout: 10_000 }).toBe(1);
    await expect(page.getByText("Unsaved AOI edits")).toBeHidden();
    await expect(page.getByTestId("audit-review-required")).toHaveText("No review required");

    await page.getByRole("button", { name: /^save Save$/i }).click();
    await expect.poll(() => savedAnswerPayloads.length, { timeout: 10_000 }).toBe(2);
    await expect(page).toHaveURL(/\/dataset-audit\?tab=pending/);

    expect(savedAoiPayloads[0]).toMatchObject({ dataset_id: completeDataset.id, user_id: auditor.id, is_whole_image: false });
    // the AOI save is bound to the lease this page claimed
    const claimedLease = auditLeaseCalls.find((call) => call.rpc === "claim_dataset_audit_lock")?.body.p_lease_id;
    expect(claimedLease).toBeTruthy();
    expect(auditWriteLeaseHeaders[0]).toBe(claimedLease);
    // the database adds who reviewed and on what evidence
    expect(savedAnswerPayloads).toEqual([
      {
        dataset_id: completeDataset.id,
        check_key: "dataset_evaluation",
        decision: "keep",
        exclude_reason: null,
        cog_issue: false,
        thumbnail_issue: false,
        note: "Sharp orthophoto, usable.",
      },
      { dataset_id: completeDataset.id, check_key: "georef", georef_status: "passed", note: null },
    ]);
    expect(legacyAuditWrites).toBe(0);
  });
});

/** Opens an audit section (one is open at a time) and returns it. */
const section = async (page: Page, title: string) => {
  const header = page.getByRole("button", { name: new RegExp(`^\\d\\. ${title}`) });
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
  return page.locator("section").filter({ has: header });
};

const dismissCookieBanner = async (page: Page) => {
  await page
    .getByRole("button", { name: "Accept" })
    .click({ timeout: 2_000 })
    .catch(() => undefined);
};

const drawAuditAoi = async (page: Page) => {
  await (await section(page, "Area of interest"))
    .getByRole("button", { name: "Draw AOI Polygon" })
    .click();

  const map = page.getByTestId("dataset-audit-map");
  await expect(
    (await section(page, "Area of interest")).getByRole("button", {
      name: "Cancel Drawing",
    }),
  ).toBeVisible();

  const box = await map.boundingBox();
  if (!box) {
    throw new Error("Audit map is not visible for AOI drawing.");
  }

  const points = [
    { x: box.x + box.width * 0.45, y: box.y + box.height * 0.45 },
    { x: box.x + box.width * 0.56, y: box.y + box.height * 0.45 },
    { x: box.x + box.width * 0.56, y: box.y + box.height * 0.56 },
    { x: box.x + box.width * 0.45, y: box.y + box.height * 0.56 },
  ];

  await page.mouse.click(points[0].x, points[0].y);
  await page.mouse.click(points[1].x, points[1].y);
  await page.mouse.click(points[2].x, points[2].y);
  await page.mouse.dblclick(points[3].x, points[3].y);
};
