/** The patch classifier's verdicts as the audit pages read them (docs/patch-quality.md): every 51.2 m
 * grid tile of a dataset gets a verdict per scored prediction label, and the preferred model's label
 * of each layer counts for the dataset. */

import type { IPatchQualityLayer, IRenderedImage, ITileReview, PredictionLayer } from "../types/auditChecks";
import type { CropImageKind } from "./auditChecks";
import type { ILayerCounts } from "./auditReview";

/** The audit counts a tile from this share inside the AOI. */
export const INSIDE_AOI = 0.9;

/** The size of the API's tile pictures: the 51.2 m tile at 5 cm. */
const RENDER_PX = 1024;

/** A tile's key on the page: its window in the embedding grid, the same in every scoring of the dataset. */
export const tileKey = (tile: { pixel_x0: number; pixel_y0: number }) => `${tile.pixel_x0},${tile.pixel_y0}`;

/** Whether the counts take the tile: at least 90 % of it inside the AOI. */
export const insideAoi = (tile: { aoi_share: number }) => tile.aoi_share >= INSIDE_AOI;

/** A layer's scorings, the preferred model's first. */
export const layerScorings = (scorings: IPatchQualityLayer[], layer: PredictionLayer) =>
	scorings.filter((s) => s.layer === layer).sort((a, b) => Number(b.is_preferred) - Number(a.is_preferred) || a.model.localeCompare(b.model));

/** The scoring of the prediction label a step shows (without one, the layer's preferred scoring or
 * its first); null when the classifier has not scored that label. */
export function pickScoring(scorings: IPatchQualityLayer[], layer: PredictionLayer, labelId: number | null): IPatchQualityLayer | null {
	const own = layerScorings(scorings, layer);
	return labelId === null ? (own[0] ?? null) : (own.find((s) => s.label_id === labelId) ?? null);
}

/** A scoring's tile counts over the tiles inside the AOI; ambiguous tiles are not in the total. */
export const scoringCounts = (s: IPatchQualityLayer): ILayerCounts => ({ total: s.ok + s.minor + s.major, major: s.major, minor: s.minor, ok: s.ok, ambiguous: s.ambiguous });

/** The newest review of a tile on a layer's prediction (the reviews newest first), or null. */
export const newestTileReview = (reviews: ITileReview[], tileId: number | null, layer: PredictionLayer, labelId: number | null) =>
	tileId === null ? null : (reviews.find((r) => r.tile_id === tileId && r.layer === layer && r.prediction_label_id === labelId) ?? null);

/** A picture of a grid tile the API renders on the fly: the raw crop, darkened outside the AOI, or
 * the crop with a prediction label drawn over it; null for an overlay without a label. */
export function renderedImage(datasetId: number, tile: { pixel_x0: number; pixel_y0: number }, kind: CropImageKind, labelId: number | null): IRenderedImage | null {
	if (kind !== "raw" && labelId === null) return null;
	const file = kind === "raw" ? "raw.jpg" : `overlay-${labelId}.jpg`;
	return { kind, render_path: `${datasetId}/${tile.pixel_x0}/${tile.pixel_y0}/${file}`, width: RENDER_PX, height: RENDER_PX };
}

/** A probability as two decimals: "0.65". */
export const probability = (p: number) => p.toFixed(2);
