/** One row of v2_georef_checks: the georeferencing check of a dataset. The decision, evidence
 * level and each reference's vote and flags are the processor's own call, kept as evidence; the
 * audit's output (audit.georef_output_v1) reads only each reference's matches and offset. */
export interface IGeorefCheck {
  dataset_id: number;
  model_version: string;
  rules_version: string;
  decision: "good" | "poor" | "uncertain";
  /** strong / qualified / gross decide; insufficient / conflict leave it uncertain */
  evidence_level: "strong" | "qualified" | "gross" | "insufficient" | "conflict";
  reason: string;
  /** median p90 offset (m) over the deciding references */
  p90_m: number | null;
  evidence_groups: number;
  support: number;
  edge_support: number;
  used_aoi: boolean;
  reference_evidence: IGeorefReferenceEvidence[];
  reference_errors: Record<string, string>;
  metadata: {
    seconds?: number;
    references?: Record<string, IGeorefReferenceInfo>;
    /** the shared EPSG:3857 pixel grid the matches and transforms are in */
    grid?: IGeorefGrid;
    [key: string]: unknown;
  };
  updated_at: string;
}

export interface IGeorefReferenceEvidence {
  provider: string;
  group: string;
  matches: number;
  inliers: number;
  inlier_fraction: number;
  cells: number;
  support: number;
  edge_support: number;
  p50_m: number | null;
  p90_m: number | null;
  holdout_p90_m: number[];
  vote: "good" | "poor" | "unstable" | null;
  qualified: boolean;
  decides: boolean;
  reason: string | null;
  /** the fitted similarity transform, drone grid pixel to reference grid pixel (2 x 3); null without a fit */
  matrix: number[][] | null;
  /** confident matches [lon_drone, lat_drone, lon_reference, lat_reference, inlier (1/0)]: a random
   * sample since DT-1684; before, inliers first (so rejected matches are under-represented), and
   * checks before 2 Nov 2026 hold inliers of deciding references only, without the flag */
  sample_pairs: ([number, number, number, number] | [number, number, number, number, number])[];
}

export interface IGeorefGrid {
  /** left, bottom, right, top in EPSG:3857 metres */
  bounds_3857: [number, number, number, number];
  width: number;
  height: number;
}

/** How the check fetched a reference, and how the viewer can show it (keyless only). */
export interface IGeorefReferenceInfo {
  group: string;
  zoom: number | null;
  capture_date: string | null;
  viewer: IGeorefReferenceViewer | null;
}

export type IGeorefReferenceViewer =
  | { kind: "xyz"; url: string; max_zoom: number; attribution: string }
  | { kind: "wms"; url: string; layers: string; version: string; format: string; attribution: string };
