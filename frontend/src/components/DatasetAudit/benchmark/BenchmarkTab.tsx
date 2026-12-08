import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button, DatePicker, Input, Table, Tag, Tooltip } from "antd";
import type { ColumnsType } from "antd/es/table";
import type { FilterDropdownProps } from "antd/es/table/interface";
import { SearchOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { useBenchmark } from "../../../hooks/useAuditBenchmarks";
import { useCanOperate } from "../../../hooks/useUserPrivileges";
import type { AuditVerdict } from "../../../types/auditChecks";
import { VERDICT_WORD, evaluationAnswerText } from "../../../utils/auditChecks";
import {
	FILTER_COLUMNS,
	NO_BENCHMARK_FILTERS,
	columnOptions,
	filterParams,
	filterTargets,
	filtersFromParams,
	isFiltered,
	labeledBy,
	modesSeen,
	type FilterColumn,
	type IBenchmarkFilters,
	type ValueColumn,
} from "../../../utils/benchmarkFilters";
import { BENCHMARKS, targetKey, targetNoun, type BenchmarkKey, type IBenchmarkTarget, type IDatasetTarget, type ITileTarget } from "../../../utils/benchmarkLabels";
import { SectionLoadError } from "../../SectionStates";

const VERDICT_COLOR: Record<AuditVerdict, string> = { ok: "green", minor: "gold", major: "red", ambiguous: "purple", not_assessable: "default" };

const when = (iso: string | undefined) =>
	iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";

/** The Benchmark tab of the audit: per benchmark (prediction quality has one per layer) Label new
 * random tiles or datasets (operators; each joins with its label), Review existing labels, and
 * the table of its labels. Each column of the table filters, and a list of ids narrows it further;
 * Review steps through the filtered labels only. */
export default function BenchmarkTab() {
	return (
		<div className="flex flex-col gap-8">
			{BENCHMARKS.map((b) => (
				<BenchmarkSection key={b.key} id={b.key} title={b.title} tiles={!!b.layer} />
			))}
		</div>
	);
}

/** A table's filters, kept for the browser tab so they are still set on the way back from labeling. */
function useStoredFilters(id: BenchmarkKey) {
	const storageKey = `benchmark-filters:${id}`;
	const [filters, setFilters] = useState<IBenchmarkFilters>(() => {
		try {
			return filtersFromParams(new URLSearchParams(sessionStorage.getItem(storageKey) ?? ""));
		} catch {
			return NO_BENCHMARK_FILTERS;
		}
	});
	useEffect(() => {
		try {
			sessionStorage.setItem(storageKey, filterParams(filters).toString());
		} catch {
			// storage blocked: the filters last as long as the page
		}
	}, [storageKey, filters]);
	return [filters, setFilters] as const;
}

function BenchmarkSection({ id, title, tiles }: { id: BenchmarkKey; title: string; tiles: boolean }) {
	const navigate = useNavigate();
	const { canOperate } = useCanOperate();
	const { data: labeled = [], isLoading, isError, refetch } = useBenchmark(id);
	const [filters, setFilters] = useStoredFilters(id);
	const shown = useMemo(() => filterTargets(labeled, filters), [labeled, filters]);
	const filtered = isFiltered(filters);
	const noun = targetNoun(tiles);
	const to = (mode: "new" | "review", target?: IBenchmarkTarget) => {
		const params = mode === "review" ? filterParams(filters) : new URLSearchParams();
		params.set("mode", mode);
		if (target) params.set("target", targetKey(target));
		return `/dataset-audit/benchmark/${id}?${params}`;
	};
	const open = (t: IBenchmarkTarget) => navigate(to("review", t));
	const filter = filterColumn(labeled, filters);
	return (
		<section className="flex flex-col gap-3" data-testid={`benchmark-card-${id}`}>
			<h3 className="m-0 text-base font-semibold">{title}</h3>
			<div className="flex flex-wrap items-center gap-3">
				<span className="text-sm">
					{filtered && (
						<>
							<b data-testid={`benchmark-shown-${id}`}>{shown.length}</b> of{" "}
						</>
					)}
					<b data-testid={`benchmark-count-${id}`}>{labeled.length}</b> labeled {targetNoun(tiles, labeled.length)}
				</span>
				<Tooltip title={canOperate ? `Random ${noun} not in the benchmark yet; each joins it with your label` : "Adding to a benchmark is for operators"}>
					<Button type="primary" disabled={!canOperate} onClick={() => navigate(to("new"))}>
						Label new random {noun}
					</Button>
				</Tooltip>
				<Button disabled={!shown.length} onClick={() => navigate(to("review"))} data-testid={`benchmark-review-${id}`}>
					{filtered ? `Review ${shown.length} filtered ${targetNoun(tiles, shown.length)}` : "Review existing labels"}
				</Button>
			</div>
			<div className="flex flex-wrap items-center gap-3">
				{/* a text area, so a pasted column of ids keeps its line breaks */}
				<Input.TextArea
					value={filters.ids}
					onChange={(e) => setFilters((f) => ({ ...f, ids: e.target.value }))}
					autoSize={{ minRows: 1, maxRows: 4 }}
					placeholder={`${tiles ? "Tile" : "Dataset"} IDs, comma separated or one per line`}
					aria-label={`${tiles ? "Tile" : "Dataset"} IDs`}
					allowClear
					className="max-w-md"
					data-testid={`benchmark-ids-${id}`}
				/>
				{filtered && (
					<Button type="link" size="small" onClick={() => setFilters(NO_BENCHMARK_FILTERS)}>
						Clear filters
					</Button>
				)}
			</div>
			{isError ? (
				<SectionLoadError title={`The ${title.toLowerCase()} benchmark couldn’t load`} onRetry={() => void refetch()} />
			) : (
				<Table<IBenchmarkTarget>
					dataSource={shown}
					columns={tiles ? (tileColumns(open, filter) as ColumnsType<IBenchmarkTarget>) : (datasetColumns(open, filter) as ColumnsType<IBenchmarkTarget>)}
					rowKey={(t) => targetKey(t)}
					size="small"
					loading={isLoading}
					pagination={{ pageSize: 10, hideOnSinglePage: true }}
					locale={{ emptyText: filtered ? `No labeled ${noun} match the filters` : `No labeled ${noun} yet` }}
					// the filters are ours (no onFilter): the table only shows and edits them
					onChange={(_, picked) =>
						setFilters((f) => ({
							...f,
							columns: Object.fromEntries(FILTER_COLUMNS.map((c) => [c, (picked[c] ?? []).map(String)]).filter(([, v]) => v.length)),
						}))
					}
					data-testid={`benchmark-table-${id}`}
				/>
			)}
		</section>
	);
}

type ColumnFilter = <T extends IBenchmarkTarget>(column: FilterColumn) => Partial<ColumnsType<T>[number]>;

/** A column's filter in its header: pick among the values the labels have, search the note, or a
 * day range of the label. */
function filterColumn(labeled: IBenchmarkTarget[], filters: IBenchmarkFilters): ColumnFilter {
	return (column) => {
		const filteredValue = filters.columns[column] ?? null;
		if (column === "note") return { filteredValue, filterDropdown: (props) => <NoteFilter {...props} />, filterIcon: (on) => <SearchOutlined style={{ color: on ? "#1677ff" : undefined }} /> };
		if (column === "at") return { filteredValue, filterDropdown: (props) => <DayRangeFilter {...props} /> };
		return {
			filteredValue,
			filters: columnOptions(labeled, column as ValueColumn).map((v) => ({ text: v, value: v })),
			filterSearch: true,
		};
	};
}

function NoteFilter({ selectedKeys, setSelectedKeys, confirm, clearFilters }: FilterDropdownProps) {
	return (
		<div className="flex flex-col gap-2 p-2" onKeyDown={(e) => e.stopPropagation()}>
			<Input
				autoFocus
				placeholder="Note contains"
				value={String(selectedKeys[0] ?? "")}
				onChange={(e) => setSelectedKeys(e.target.value ? [e.target.value] : [])}
				onPressEnter={() => confirm()}
				style={{ width: 220 }}
			/>
			<FilterButtons confirm={confirm} clearFilters={clearFilters} />
		</div>
	);
}

function DayRangeFilter({ selectedKeys, setSelectedKeys, confirm, clearFilters }: FilterDropdownProps) {
	const [from, until] = selectedKeys.map(String);
	return (
		<div className="flex flex-col gap-2 p-2" onKeyDown={(e) => e.stopPropagation()}>
			<DatePicker.RangePicker
				allowEmpty={[true, true]}
				value={[from ? dayjs(from) : null, until ? dayjs(until) : null]}
				onChange={(range) => {
					const days = [range?.[0]?.format("YYYY-MM-DD") ?? "", range?.[1]?.format("YYYY-MM-DD") ?? ""];
					setSelectedKeys(days.some(Boolean) ? days : []);
				}}
			/>
			<FilterButtons confirm={confirm} clearFilters={clearFilters} />
		</div>
	);
}

function FilterButtons({ confirm, clearFilters }: Pick<FilterDropdownProps, "confirm" | "clearFilters">) {
	return (
		<div className="flex justify-between gap-2">
			<Button
				size="small"
				type="link"
				onClick={() => {
					clearFilters?.();
					confirm();
				}}
			>
				Reset
			</Button>
			<Button size="small" type="primary" onClick={() => confirm()}>
				OK
			</Button>
		</div>
	);
}

const datasetLink = (t: IBenchmarkTarget) => (
	<Link to={`/dataset/${t.dataset_id}`} target="_blank">
		{t.dataset_id}
	</Link>
);

/** Who gave the label and when. */
function provenance<T extends IBenchmarkTarget>(filter: ColumnFilter): ColumnsType<T> {
	return [
		{ title: "Labeled by", key: "by", render: (_, t) => labeledBy(t), ...filter<T>("by") },
		{
			title: "Labeled",
			key: "at",
			render: (_, t) => when(t.label?.created_at),
			sorter: (a, b) => (a.label?.id ?? 0) - (b.label?.id ?? 0),
			defaultSortOrder: "descend",
			...filter<T>("at"),
		},
	];
}

function openColumn<T extends IBenchmarkTarget>(onOpen: (t: T) => void): ColumnsType<T>[number] {
	return {
		key: "open",
		width: 80,
		render: (_, t) => (
			<Button type="primary" size="small" onClick={() => onOpen(t)}>
				Open
			</Button>
		),
	};
}

/** A tile benchmark's labels: the layer's verdict on the tile with the failure modes seen. */
function tileColumns(onOpen: (t: ITileTarget) => void, filter: ColumnFilter): ColumnsType<ITileTarget> {
	return [
		{ title: "Dataset", key: "dataset", render: (_, t) => datasetLink(t), sorter: (a, b) => a.dataset_id - b.dataset_id, ...filter<ITileTarget>("dataset") },
		{ title: "Tile", dataIndex: "tile_id", key: "tile", ...filter<ITileTarget>("tile") },
		{
			title: "Label",
			key: "label",
			render: (_, t) => {
				if (!t.label) return "–";
				const seen = modesSeen(t.label.problems);
				return (
					<span className="flex flex-wrap items-center gap-1.5">
						<Tag color={VERDICT_COLOR[t.label.verdict]} className="m-0">
							{VERDICT_WORD[t.label.verdict]}
						</Tag>
						{seen.length > 0 && <span className="text-xs text-gray-600">{seen.join(", ")}</span>}
					</span>
				);
			},
			...filter<ITileTarget>("label"),
		},
		{ title: "Note", key: "note", render: (_, t) => <span className="text-xs text-gray-600">{t.label?.note ?? ""}</span>, ...filter<ITileTarget>("note") },
		...provenance<ITileTarget>(filter),
		openColumn(onOpen),
	];
}

/** The dataset evaluation benchmark's labels: OK (with its issues) or exclude with the reason, and the note. */
function datasetColumns(onOpen: (t: IDatasetTarget) => void, filter: ColumnFilter): ColumnsType<IDatasetTarget> {
	return [
		{ title: "Dataset", key: "dataset", render: (_, t) => datasetLink(t), sorter: (a, b) => a.dataset_id - b.dataset_id, ...filter<IDatasetTarget>("dataset") },
		{
			title: "Label",
			key: "label",
			render: (_, t) =>
				t.label ? (
					<Tag color={t.label.decision === "exclude" ? "red" : "green"} className="m-0">
						{evaluationAnswerText(t.label)}
					</Tag>
				) : (
					"–"
				),
			...filter<IDatasetTarget>("label"),
		},
		{ title: "Note", key: "note", render: (_, t) => <span className="text-xs text-gray-600">{t.label?.note ?? ""}</span>, ...filter<IDatasetTarget>("note") },
		...provenance<IDatasetTarget>(filter),
		openColumn(onOpen),
	];
}
