import { describe, expect, it } from "vitest";
import type { IPatchQualityLayer, ITileReview } from "../types/auditChecks";
import { insideAoi, layerScorings, newestTileReview, pickScoring, renderedImage, scoringCounts, tileKey } from "./patchQuality";

const scoring = (scoring_id: number, layer: IPatchQualityLayer["layer"], model: string, is_preferred: boolean): IPatchQualityLayer => ({
	scoring_id,
	dataset_id: 5,
	label_id: scoring_id * 10,
	layer,
	model,
	is_preferred,
	context_label_id: null,
	model_version: "patch_quality_v1",
	tiles: 120,
	inside: 100,
	ok: 60,
	minor: 25,
	major: 10,
	ambiguous: 5,
	completed_at: "2026-12-15T10:00:00Z",
});

// the dataset's scored predictions: two deadwood models (one preferred) and the tree cover one
const scorings = [
	scoring(3, "deadwood", "deadwood_treecover_combined_v2", false),
	scoring(4, "forest_cover", "treecover_segmentation_oam_tcd", true),
	scoring(7, "deadwood", "deadwood_segmentation_v1_moehring", true),
];

describe("a prediction step's scoring", () => {
	it("is the shown label's, the layer's preferred one without a label", () => {
		expect(layerScorings(scorings, "deadwood").map((s) => s.scoring_id)).toEqual([7, 3]);
		expect(pickScoring(scorings, "deadwood", null)?.scoring_id).toBe(7);
		expect(pickScoring(scorings, "deadwood", 30)?.scoring_id).toBe(3);
		// a label of the other layer, or one the classifier has not scored, has none here
		expect(pickScoring(scorings, "deadwood", 40)).toBeNull();
		expect(pickScoring(scorings, "deadwood", 99)).toBeNull();
		expect(pickScoring([], "forest_cover", null)).toBeNull();
	});

	it("counts the tiles inside the AOI, ambiguous ones beside the total", () => {
		expect(scoringCounts(scorings[0])).toEqual({ total: 95, major: 10, minor: 25, ok: 60, ambiguous: 5 });
	});
});

describe("a classifier tile", () => {
	it("is keyed by its window and counted from 90 % inside the AOI", () => {
		expect(tileKey({ pixel_x0: 512, pixel_y0: 1024 })).toBe("512,1024");
		expect(insideAoi({ aoi_share: 0.9 })).toBe(true);
		expect(insideAoi({ aoi_share: 0.89 })).toBe(false);
	});

	it("is rendered by the API: the raw crop, or the crop with a prediction label drawn over it", () => {
		const tile = { pixel_x0: 512, pixel_y0: 1024 };
		expect(renderedImage(5, tile, "raw", 70)).toEqual({ kind: "raw", render_path: "5/512/1024/raw.jpg", width: 1024, height: 1024 });
		expect(renderedImage(5, tile, "deadwood_overlay", 70)?.render_path).toBe("5/512/1024/overlay-70.jpg");
		expect(renderedImage(5, tile, "deadwood_overlay", null)).toBeNull();
	});

	it("has the newest review a person gave on that prediction", () => {
		const review = (id: number, tile_id: number, prediction_label_id: number, verdict: ITileReview["verdict"]): ITileReview => ({
			id,
			dataset_id: 5,
			tile_id,
			layer: "deadwood",
			prediction_label_id,
			verdict,
			problems: null,
			note: null,
			in_benchmark: false,
			reviewed_by: null,
			created_at: "2026-12-15T10:00:00Z",
		});
		// newest first, as the page reads them
		const reviews = [review(9, 41, 70, "major"), review(8, 41, 30, "ok"), review(6, 41, 70, "minor")];
		expect(newestTileReview(reviews, 41, "deadwood", 70)?.id).toBe(9);
		expect(newestTileReview(reviews, 41, "deadwood", 30)?.verdict).toBe("ok");
		expect(newestTileReview(reviews, 41, "forest_cover", 70)).toBeNull();
		// a tile no one reviewed has no audit tile yet
		expect(newestTileReview(reviews, null, "deadwood", 70)).toBeNull();
	});
});
