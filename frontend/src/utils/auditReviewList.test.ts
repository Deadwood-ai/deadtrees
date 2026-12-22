import { describe, expect, it } from "vitest";
import {
	COUNTED_TABS,
	DEFAULT_FILTERS,
	NEWEST_FIRST,
	NO_FILTERS,
	PROCESSING_STAGES,
	TABS,
	activeFilterCount,
	filtersFromParams,
	listConditions,
	listOfPath,
	listOrder,
	listParams,
	rowsAfter,
	sortFromParams,
	stageState,
	tabOf,
	type IAuditListRow,
} from "./auditReviewList";

describe("tabs", () => {
	it("are the whole list with one fixed condition each", () => {
		expect(listConditions("all", NO_FILTERS)).toEqual([]);
		expect(listConditions("pending", NO_FILTERS)).toEqual([["review_required", "neq", "{}"]]);
		expect(listConditions("reference", NO_FILTERS)).toEqual([["reference", "is", "true"]]);
		// the benchmark and the lists with their own views have no query here, no count
		for (const tab of ["benchmark", "labeling-queue", "edits", "flags"] as const) expect(listConditions(tab, NO_FILTERS)).toBeNull();
		expect(COUNTED_TABS).toEqual(["all", "pending", "reference"]);
		expect(tabOf("edits-flags")).toBe("edits");
		expect(TABS.slice(0, 3).map((t) => [t.label, t.chip])).toEqual([
			["All audits", null],
			["Pending audit reviews", "Review required"],
			["Benchmark", null],
		]);
	});

	it("falls back to All audits for an unknown tab", () => {
		expect(tabOf("re-review")).toBe("all");
		expect(tabOf("pending")).toBe("pending");
	});
});

describe("filters", () => {
	const only = (patch: Partial<typeof NO_FILTERS>) => listConditions("all", { ...NO_FILTERS, ...patch });

	it("filter by each check's output", () => {
		expect(only({ decision: "exclude" })).toEqual([["evaluation_decision", "eq", "exclude"]]);
		expect(only({ decision: "none" })).toEqual([["evaluation_decision", "is", "null"]]);
		expect(only({ georef: "needs_review" })).toEqual([["georef_status", "eq", "needs_review"]]);
		expect(only({ georef: "none" })).toEqual([["georef_status", "is", "null"]]);
		expect(only({ dateReplaced: "yes" })).toEqual([["date_replace", "is", "true"]]);
		expect(only({ dateReplaced: "no" })).toEqual([["date_replace", "is", "false"]]);
		expect(only({ majorShare: 25 })).toEqual([["major_share", "gte", "25"]]);
		expect(only({ scoreMin: 0.415, scoreMax: 0.8 })).toEqual([
			["evaluation_score", "gte", "0.415"],
			["evaluation_score", "lte", "0.8"],
		]);
	});

	it("filter by the review, the dataset and its processing", () => {
		expect(only({ review: "any" })).toEqual([["review_required", "neq", "{}"]]);
		expect(only({ review: "georef" })).toEqual([["review_required", "cs", "{georef}"]]);
		expect(only({ inBenchmark: "yes" })).toEqual([["in_benchmark", "is", "true"]]);
		// a dataset without an outcome (null) is not in the benchmark either
		expect(only({ inBenchmark: "no" })).toEqual([["in_benchmark", "not.is", "true"]]);
		expect(only({ aoiFrozen: "yes" })).toEqual([["aoi_selected", "is", "true"]]);
		expect(only({ aoiFrozen: "no" })).toEqual([["aoi_selected", "is", "false"]]);
		expect(only({ aoiVersion: "manual" })).toEqual([["aoi_version", "eq", "manual"]]);
		expect(only({ aoiVersion: "aoi_segmentation_v1" })).toEqual([["aoi_version", "eq", "aoi_segmentation_v1"]]);
		expect(only({ aoiVersion: "none" })).toEqual([["aoi_version", "is", "null"]]);
		expect(only({ aoiVersion: "fallback" })).toEqual([["aoi_version", "eq", "fallback"]]);
		expect(only({ reviewedBy: "u-1" })).toEqual([["reviewers", "cs", "{u-1}"]]);
		expect(only({ id: " 3 " })).toEqual([["dataset_id", "eq", "3"]]);
		// not a number: no dataset, not a failed request
		expect(only({ id: "abc" })).toEqual([["dataset_id", "eq", "0"]]);
		expect(only({ country: "Spain" })).toEqual([["admin_level_1", "eq", "Spain"]]);
		expect(only({ stage: "finished" })).toEqual([["is_processing_done", "is", "true"]]);
		// not finished leaves the failed datasets to their own choice
		expect(only({ stage: "unfinished" })).toEqual([
			["is_processing_done", "is", "false"],
			["has_error", "is", "false"],
		]);
		expect(only({ stage: "failed" })).toEqual([["has_error", "is", "true"]]);
		expect(only({ stage: "cog_processing" })).toEqual([["current_status", "eq", "cog_processing"]]);
		// a tab's condition and the filters together
		expect(listConditions("pending", { ...NO_FILTERS, country: "Spain" })).toEqual([
			["review_required", "neq", "{}"],
			["admin_level_1", "eq", "Spain"],
		]);
	});

	it("round-trip through the URL and count what is set", () => {
		const filters = { ...DEFAULT_FILTERS, decision: "exclude" as const, majorShare: 10, review: "georef" as const, inBenchmark: "no" as const, reviewedBy: "u-1" };
		const params = listParams("pending", filters);
		expect(params.toString()).toBe("tab=pending&decision=exclude&major=10&review=georef&benchmark=no&reviewer=u-1");
		expect(filtersFromParams(params)).toEqual(filters);
		expect(listOfPath(`/dataset-audit?${params}`)).toEqual({ tab: "pending", filters, sort: NEWEST_FIRST });
		expect(listOfPath("/dataset-audit")).toEqual({ tab: "all", filters: DEFAULT_FILTERS, sort: NEWEST_FIRST });
		expect(activeFilterCount(filters)).toBe(5);
		expect(activeFilterCount(DEFAULT_FILTERS)).toBe(0);
		// an unknown reason in an old link is no filter, not an empty list
		expect(filtersFromParams(new URLSearchParams("review=1")).review).toBeNull();
		expect(filtersFromParams(new URLSearchParams("benchmark=1")).inBenchmark).toBeNull();
		// the gate's score: a range from 0 to 1, anything else is no filter
		const scored = { ...DEFAULT_FILTERS, scoreMin: 0.4, scoreMax: 1 };
		expect(listParams("all", scored).toString()).toBe("tab=all&score_min=0.4&score_max=1");
		expect(filtersFromParams(listParams("all", scored))).toEqual(scored);
		expect(filtersFromParams(new URLSearchParams("score_min=2&score_max=x"))).toMatchObject({ scoreMin: null, scoreMax: null });
	});

	it("opens on finished datasets and says stage=any for every stage", () => {
		expect(filtersFromParams(new URLSearchParams()).stage).toBe("finished");
		expect(listParams("all", NO_FILTERS).toString()).toBe("tab=all&stage=any");
		expect(filtersFromParams(listParams("all", NO_FILTERS))).toEqual(NO_FILTERS);
		expect(activeFilterCount(NO_FILTERS)).toBe(1);
		const failed = { ...DEFAULT_FILTERS, stage: "failed" };
		expect(filtersFromParams(listParams("all", failed))).toEqual(failed);
	});
});

describe("sort", () => {
	it("is newest first by default; a missing value is the smallest and ties go newest first", () => {
		expect(listOrder(NEWEST_FIRST)).toEqual([{ column: "dataset_id", ascending: false }]);
		expect(listOrder({ key: "id", ascending: true })).toEqual([{ column: "dataset_id", ascending: true }]);
		expect(listOrder({ key: "phenology", ascending: true })).toEqual([
			{ column: "phenology_probability", ascending: true, nullsFirst: true },
			{ column: "dataset_id", ascending: false },
		]);
		expect(listOrder({ key: "evaluation", ascending: false })).toEqual([
			{ column: "evaluation_score", ascending: false, nullsFirst: false },
			{ column: "dataset_id", ascending: false },
		]);
		expect(listOrder({ key: "date", ascending: false }).map((o) => o.column)).toEqual(["aquisition_year", "aquisition_month", "aquisition_day", "dataset_id"]);
	});

	it("round-trips through the URL unless newest first", () => {
		const sort = { key: "georef", ascending: true };
		const params = listParams("pending", DEFAULT_FILTERS, sort);
		expect(params.toString()).toBe("tab=pending&sort=georef&order=asc");
		expect(listOfPath(`/dataset-audit?${params}`)).toEqual({ tab: "pending", filters: DEFAULT_FILTERS, sort });
		expect(listParams("all", DEFAULT_FILTERS, NEWEST_FIRST).toString()).toBe("tab=all");
		expect(sortFromParams(new URLSearchParams("sort=deadwood&order=desc"))).toEqual({ key: "deadwood", ascending: false });
		// a column that is not sortable is newest first
		expect(sortFromParams(new URLSearchParams("sort=reviewer&order=asc"))).toEqual(NEWEST_FIRST);
	});

	it("gives Save & Next the rows after the current one in its order", () => {
		expect(rowsAfter(NEWEST_FIRST, { dataset_id: 42 })).toEqual({ or: 'dataset_id.lt."42"' });
		expect(rowsAfter({ key: "georef", ascending: true }, { dataset_id: 42, georef_offset_m: 3.5 })).toEqual({
			or: 'georef_offset_m.gt."3.5",and(georef_offset_m.eq."3.5",dataset_id.lt."42")',
		});
		// going down, the missing values come last
		expect(rowsAfter({ key: "georef", ascending: false }, { dataset_id: 42, georef_offset_m: 3.5 })).toEqual({
			or: 'or(georef_offset_m.lt."3.5",georef_offset_m.is.null),and(georef_offset_m.eq."3.5",dataset_id.lt."42")',
		});
		// a missing value: going up every present value comes after it, going down none does
		expect(rowsAfter({ key: "georef", ascending: true }, { dataset_id: 42, georef_offset_m: null })).toEqual({
			or: "georef_offset_m.not.is.null,and(georef_offset_m.is.null,dataset_id.lt.\"42\")",
		});
		expect(rowsAfter({ key: "georef", ascending: false }, { dataset_id: 42, georef_offset_m: null })).toEqual({
			or: 'and(georef_offset_m.is.null,dataset_id.lt."42")',
		});
		// a text value keeps its commas and quotes
		expect(rowsAfter({ key: "location", ascending: true }, { dataset_id: 7, admin_level_3: 'A, "B"', admin_level_1: "C" }).or).toBe(
			'admin_level_3.gt."A, \\"B\\"",and(admin_level_3.eq."A, \\"B\\"",admin_level_1.gt."C"),and(admin_level_3.eq."A, \\"B\\"",admin_level_1.eq."C",dataset_id.lt."7")',
		);
	});
});

describe("processing stages", () => {
	const row = (over: Partial<IAuditListRow>) =>
		({ ...Object.fromEntries(PROCESSING_STAGES.map((s) => [s.done, false])), current_status: "idle", has_error: false, failed_stage: null, ...over }) as IAuditListRow;
	const cog = PROCESSING_STAGES.find((s) => s.done === "is_cog_done")!;

	it("each stage succeeded, failed, runs or has not run", () => {
		expect(stageState(row({ is_cog_done: true }), cog)).toBe("succeeded");
		expect(stageState(row({}), cog)).toBe("not_run");
		expect(stageState(row({ current_status: "cog_processing", is_cog_done: true }), cog)).toBe("running");
		expect(stageState(row({ has_error: true, failed_stage: "cog_processing" }), cog)).toBe("failed");
		// a failure with an unknown stage is no stage's
		expect(stageState(row({ has_error: true, failed_stage: "unknown" }), cog)).toBe("not_run");
	});
});
