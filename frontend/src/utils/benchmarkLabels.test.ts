import { describe, expect, it } from "vitest";
import type { IAuditImage } from "../types/auditChecks";
import { stratified, targetImage, targetKey, targetNoun, tileImages, type ITileTarget } from "./benchmarkLabels";

describe("naming benchmark targets", () => {
	it("names a target in the URL by its tile or dataset, and calls them tiles or datasets", () => {
		expect(targetKey({ dataset_id: 7, tile_id: 70 })).toBe("tile-70");
		expect(targetKey({ dataset_id: 7, tile_id: null })).toBe("dataset-7");
		expect(targetNoun(true)).toBe("tiles");
		expect(targetNoun(false, 1)).toBe("dataset");
	});

});

describe("stratified order", () => {
	it("takes one target per dataset in turn", () => {
		const t = (id: number, dataset_id: number) => ({ id, dataset_id });
		expect(stratified([t(1, 5), t(2, 5), t(3, 5), t(4, 6), t(5, 7), t(6, 7)]).map((x) => x.id)).toEqual([1, 4, 5, 2, 6, 3]);
		expect(stratified([])).toEqual([]);
	});
});

describe("a tile's images", () => {
	const image = (id: number, run_id: number | null, kind: IAuditImage["kind"], prediction_label_id: number | null = null) =>
		({ id, run_id, dataset_id: 5, tile_id: 70, kind, prediction_label_id, storage_path: `audit/${id}.jpg`, width: 1, height: 1 }) satisfies IAuditImage;
	// run 1 judged prediction 41, run 2 prediction 52; run 3 cut the raw image only
	const images = [image(1, 1, "raw"), image(2, 1, "deadwood_overlay", 41), image(3, 2, "raw"), image(4, 2, "deadwood_overlay", 52), image(5, 3, "raw")];

	it("are the newest run's raw image and overlay of the layer", () => {
		expect(tileImages(images, "deadwood", null).map((i) => i.id)).toEqual([3, 4]);
	});

	it("keep the picture of the prediction the label judged", () => {
		expect(tileImages(images, "deadwood", 41).map((i) => i.id)).toEqual([1, 2]);
	});

	it("fall back to a raw image without an overlay of the layer", () => {
		expect(tileImages(images, "forest_cover", null).map((i) => i.id)).toEqual([5]);
	});

	it("prefer the crops frozen when the tile joined a benchmark", () => {
		const frozen = [image(10, null, "raw"), image(11, null, "deadwood_overlay", 52), image(12, null, "deadwood_mask", 52), image(13, null, "forest_cover_overlay", 60)];
		expect(tileImages([...images, ...frozen], "deadwood", 41).map((i) => i.id)).toEqual([10, 11]);
		expect(tileImages([...images, ...frozen], "forest_cover", null).map((i) => i.id)).toEqual([10, 13]);
	});
});

describe("a tile target's pictures", () => {
	const target = (images: IAuditImage[]): ITileTarget => ({
		id: 70,
		dataset_id: 5,
		tile_id: 70,
		pixel_x0: 1024,
		pixel_y0: 512,
		images,
		label: null,
		classifier: null,
		prediction_label_id: 41,
		context_label_id: 42,
	});

	it("are rendered on the fly for a tile without stored ones", () => {
		expect(targetImage(target([]), "raw")).toEqual({ kind: "raw", render_path: "5/1024/512/raw.jpg", width: 1024, height: 1024 });
		expect(targetImage(target([]), "deadwood_overlay")).toMatchObject({ render_path: "5/1024/512/overlay-41.jpg" });
	});

	it("are the stored ones where the tile has them", () => {
		const raw = { id: 1, run_id: null, dataset_id: 5, tile_id: 70, kind: "raw", prediction_label_id: null, storage_path: "audit/benchmark/1.jpg", width: 1024, height: 1024 } satisfies IAuditImage;
		expect(targetImage(target([raw]), "raw")).toBe(raw);
	});
});
