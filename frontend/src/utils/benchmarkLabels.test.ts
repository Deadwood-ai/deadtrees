import { describe, expect, it } from "vitest";
import type { IAuditImage } from "../types/auditChecks";
import { datasetImages, stratified, targetKey, targetNoun, tileImages } from "./benchmarkLabels";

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
	const image = (id: number, run_id: number, kind: IAuditImage["kind"], prediction_label_id: number | null = null) =>
		({ id, run_id, dataset_id: 5, tile_id: 70, kind, prediction_label_id, storage_path: `audit/${id}.jpg`, width: 1, height: 1 }) satisfies IAuditImage;
	// run 1 judged prediction 41, run 2 prediction 52; run 3 is the dataset evaluation, raw only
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
});

describe("a dataset's images", () => {
	const image = (id: number, run_id: number, kind: IAuditImage["kind"] = "raw") =>
		({ id, run_id, dataset_id: 5, tile_id: kind === "raw" ? 70 + id : null, kind, prediction_label_id: null, storage_path: `audit/${id}.jpg`, width: 1, height: 1 }) satisfies IAuditImage;
	// run 9 is a full run, run 12 a newer prepare run (images, no answers), run 11 stored nothing
	const images = [image(1, 9, "overview"), image(2, 9), image(3, 12, "overview"), image(4, 12), image(5, 12, "thumbnail")];

	it("are the current run's", () => {
		expect(datasetImages(images, 9, [12, 11, 9]).map((i) => i.id)).toEqual([1, 2]);
	});

	it("fall back to the newest finished run that stored images, such as a benchmark tick's prepare run", () => {
		expect(datasetImages(images, undefined, [12, 11, 9]).map((i) => i.id)).toEqual([3, 4, 5]);
		expect(datasetImages(images, 11, [11, 9]).map((i) => i.id)).toEqual([1, 2]);
	});

	it("are none when no run stored any", () => {
		expect(datasetImages(images, undefined, [])).toEqual([]);
		expect(datasetImages([], 9, [9])).toEqual([]);
	});
});
