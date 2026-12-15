import { describe, expect, it } from "vitest";
import {
	NO_BENCHMARK_FILTERS,
	columnOptions,
	columnValues,
	filterParams,
	filterTargets,
	filtersFromParams,
	isFiltered,
	parseIds,
	withoutFilters,
} from "./benchmarkFilters";
import type { IDatasetTarget, ITileTarget } from "./benchmarkLabels";
import type { ProblemTag } from "../types/auditChecks";

const tile = (tile_id: number, dataset_id: number, verdict: "ok" | "major", extra: { note?: string; email?: string; at?: string; problems?: Record<string, ProblemTag> } = {}): ITileTarget => ({
	id: tile_id,
	tile_id,
	dataset_id,
	pixel_x0: 0,
	pixel_y0: 0,
	images: [],
	classifier: null,
	prediction_label_id: null,
	context_label_id: null,
	label: {
		id: tile_id,
		dataset_id,
		tile_id,
		layer: "deadwood",
		prediction_label_id: null,
		verdict,
		problems: extra.problems ?? null,
		note: extra.note ?? null,
		in_benchmark: true,
		reviewed_by: null,
		created_at: extra.at ?? "2026-11-10T12:00:00",
		reviewer_email: extra.email ?? "anna@example.org",
	},
});

const dataset = (dataset_id: number, decision: "keep" | "exclude"): IDatasetTarget => ({
	id: dataset_id,
	dataset_id,
	tile_id: null,
	gate: null,
	call: null,
	label: {
		id: dataset_id,
		dataset_id,
		check_key: "dataset_evaluation",
		decision,
		exclude_reason: null,
		cog_issue: false,
		thumbnail_issue: false,
		georef_status: null,
		date_replace: null,
		note: null,
		in_benchmark: true,
		reviewed_by: null,
		created_at: "2026-11-10T12:00:00",
	} as IDatasetTarget["label"],
});

const tiles = [
	tile(11, 1, "ok", { note: "Shadows on the left", at: "2026-11-01T12:00:00" }),
	tile(12, 1, "major", { email: "ben@example.org", problems: { missed: true } }),
	tile(21, 2, "major", { at: "2026-12-01T12:00:00" }),
];

describe("benchmark filters", () => {
	it("read a typed id list", () => {
		expect(parseIds("12, 21;7  x 3.5,,")).toEqual([12, 21, 7]);
		expect(parseIds("")).toEqual([]);
	});

	it("keep tiles by tile id on a tile benchmark and datasets by dataset id", () => {
		expect(filterTargets(tiles, { ids: "12,21", columns: {} }).map((t) => t.id)).toEqual([12, 21]);
		// a dataset id does not match a tile
		expect(filterTargets(tiles, { ids: "1", columns: {} })).toEqual([]);
		expect(filterTargets([dataset(5, "keep"), dataset(6, "exclude")], { ids: "6", columns: {} }).map((t) => t.id)).toEqual([6]);
	});

	it("keep a target with any of a column's values, across columns all of them", () => {
		expect(filterTargets(tiles, { ids: "", columns: { label: ["Major"] } }).map((t) => t.id)).toEqual([12, 21]);
		expect(filterTargets(tiles, { ids: "", columns: { label: ["Major"], dataset: ["1"] } }).map((t) => t.id)).toEqual([12]);
		expect(filterTargets(tiles, { ids: "", columns: { by: ["anna", "ben"] } })).toHaveLength(3);
		expect(filterTargets(tiles, { ids: "", columns: { note: ["shadows"] } }).map((t) => t.id)).toEqual([11]);
		expect(filterTargets(tiles, { ids: "", columns: { at: ["2026-11-05", ""] } }).map((t) => t.id)).toEqual([12, 21]);
		expect(filterTargets(tiles, { ids: "", columns: { at: ["", "2026-11-10"] } }).map((t) => t.id)).toEqual([11, 12]);
	});

	it("offer the values the labels have", () => {
		expect(columnValues(tiles[1], "label")[0]).toBe("Major");
		expect(columnValues(tiles[1], "label")).toHaveLength(2);
		expect(columnOptions(tiles, "tile")).toEqual(["11", "12", "21"]);
		expect(columnOptions(tiles, "by")).toEqual(["anna", "ben"]);
		expect(columnValues(dataset(5, "exclude"), "label")).toEqual(["Exclude"]);
		expect(columnValues(dataset(5, "exclude"), "tile")).toEqual([]);
	});

	it("round-trip through the labeling page's URL", () => {
		const filters = { ids: "12, 21", columns: { label: ["OK (COG issue, thumbnail issue)", "Major"], at: ["", "2026-12-01"] } };
		const params = filterParams(filters);
		expect(params.get("ids")).toBe("12,21");
		expect(filtersFromParams(params)).toEqual({ ids: "12,21", columns: filters.columns });
		params.set("mode", "review");
		expect(withoutFilters(params).toString()).toBe("mode=review");
		expect(isFiltered(NO_BENCHMARK_FILTERS)).toBe(false);
		expect(isFiltered({ ids: "x", columns: { note: [""] } })).toBe(false);
		expect(isFiltered(filters)).toBe(true);
	});
});
