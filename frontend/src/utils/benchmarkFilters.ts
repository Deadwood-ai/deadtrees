/** Filters of a benchmark's table (Benchmark tab of the audit). The labeling page reads the same
 * filters from its URL, so "Review existing labels" steps through the table's subset only. */

import { VERDICT_WORD, evaluationAnswerText } from "./auditChecks";
import { MODE_LABELS } from "./tileFindings";
import type { IBenchmarkTarget } from "./benchmarkLabels";

/** The table columns with a filter. */
export type FilterColumn = "dataset" | "tile" | "label" | "note" | "by" | "at";
export const FILTER_COLUMNS: FilterColumn[] = ["dataset", "tile", "label", "note", "by", "at"];

/** The columns whose filter picks among the values the targets have. */
export type ValueColumn = "dataset" | "tile" | "label" | "by";

export interface IBenchmarkFilters {
	/** a comma separated list of tile ids on a tile benchmark, else of dataset ids, as typed */
	ids: string;
	/** per column: the values picked (any of them matches), the note's text, or the label's day
	 * range [from, to] (YYYY-MM-DD, either may be "") */
	columns: Partial<Record<FilterColumn, string[]>>;
}

export const NO_BENCHMARK_FILTERS: IBenchmarkFilters = { ids: "", columns: {} };

/** Who gave the label, by the name part of the email. */
export const labeledBy = (t: IBenchmarkTarget) => (t.label?.reviewer_email ?? "–").split("@")[0];

/** The values a target has in a column: a tile label is its verdict and each failure mode seen. */
export function columnValues(t: IBenchmarkTarget, column: ValueColumn): string[] {
	if (column === "dataset") return [String(t.dataset_id)];
	if (column === "tile") return t.tile_id === null ? [] : [String(t.tile_id)];
	if (column === "by") return [labeledBy(t)];
	if (t.tile_id === null) return t.label ? [evaluationAnswerText(t.label)] : [];
	if (!t.label) return [];
	return [VERDICT_WORD[t.label.verdict], ...modesSeen(t.label.problems)];
}

/** The failure modes a tile label ticked, by name. */
export const modesSeen = (problems: Record<string, unknown> | null) =>
	Object.entries(problems ?? {})
		.filter(([, tag]) => tag === true)
		.map(([mode]) => MODE_LABELS[mode] ?? mode);

/** The choices of a column's filter: the values the targets have, sorted (numbers by value). */
export function columnOptions(targets: IBenchmarkTarget[], column: ValueColumn): string[] {
	const values = [...new Set(targets.flatMap((t) => columnValues(t, column)))];
	return values.sort((a, b) => (column === "dataset" || column === "tile" ? Number(a) - Number(b) : a.localeCompare(b)));
}

/** The ids in a typed list: numbers separated by commas, spaces or semicolons. */
export const parseIds = (text: string) =>
	text
		.split(/[\s,;]+/)
		.filter((s) => /^\d+$/.test(s))
		.map(Number);

/** The local day of a timestamp, YYYY-MM-DD. */
const localDay = (iso: string) => {
	const d = new Date(iso);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function matches(t: IBenchmarkTarget, f: IBenchmarkFilters, ids: Set<number>): boolean {
	if (ids.size && !ids.has(t.tile_id ?? t.dataset_id)) return false;
	return FILTER_COLUMNS.every((column) => {
		const picked = f.columns[column]?.filter(Boolean) ?? [];
		if (!picked.length) return true;
		if (column === "note") return (t.label?.note ?? "").toLowerCase().includes(picked[0].toLowerCase());
		if (column === "at") {
			const [from = "", to = ""] = f.columns.at ?? [];
			const day = t.label ? localDay(t.label.created_at) : "";
			return !!day && (!from || day >= from) && (!to || day <= to);
		}
		return columnValues(t, column).some((v) => picked.includes(v));
	});
}

/** The targets the filters keep, in their order. */
export function filterTargets<T extends IBenchmarkTarget>(targets: T[], filters: IBenchmarkFilters): T[] {
	const ids = new Set(parseIds(filters.ids));
	return targets.filter((t) => matches(t, filters, ids));
}

export const isFiltered = (f: IBenchmarkFilters) => parseIds(f.ids).length > 0 || FILTER_COLUMNS.some((c) => f.columns[c]?.some(Boolean));

/** The filters in a URL: ids=1,2 and each column's values as repeated f.<column> params. */
export function filterParams(f: IBenchmarkFilters): URLSearchParams {
	const params = new URLSearchParams();
	const ids = parseIds(f.ids);
	if (ids.length) params.set("ids", ids.join(","));
	for (const column of FILTER_COLUMNS) {
		const values = f.columns[column] ?? [];
		if (values.some(Boolean)) for (const v of values) params.append(`f.${column}`, v);
	}
	return params;
}

export function filtersFromParams(params: URLSearchParams): IBenchmarkFilters {
	const columns: IBenchmarkFilters["columns"] = {};
	for (const column of FILTER_COLUMNS) {
		const values = params.getAll(`f.${column}`);
		if (values.length) columns[column] = values;
	}
	return { ids: params.get("ids") ?? "", columns };
}

/** The URL without the filters. */
export function withoutFilters(params: URLSearchParams): URLSearchParams {
	const next = new URLSearchParams(params);
	next.delete("ids");
	for (const column of FILTER_COLUMNS) next.delete(`f.${column}`);
	return next;
}
