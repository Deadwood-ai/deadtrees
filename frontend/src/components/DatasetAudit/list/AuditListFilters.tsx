import type { ReactNode } from "react";
import { Button, Input, InputNumber, Select } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { DEFAULT_FILTERS, type IAuditListFilters } from "../../../utils/auditReviewList";
import { DECISION_LABELS, GEOREF_LABELS, REVIEW_ITEMS, REVIEW_ITEM_LABELS } from "../../../utils/auditReview";
import type { EvaluationDecision, GeorefStatus } from "../../../types/auditChecks";
import { AOI_VERSION_CHOICES } from "../../../utils/aoiVersion";

interface AuditListFiltersProps {
	filters: IAuditListFilters;
	onChange: (patch: Partial<IAuditListFilters>) => void;
	countries: string[];
	/** processing statuses besides idle */
	stages: string[];
	reviewers: { id: string; email: string | null }[];
}

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
	<label className="flex w-full flex-col gap-1 text-xs text-gray-500 md:w-auto">
		{label}
		{children}
	</label>
);

const words = (value: string) => value.replace(/_/g, " ");
const MAJOR_SHARES = [1, 10, 25, 50];

/** The list's filters: the dataset, its processing, each check's output, and the review. */
export default function AuditListFilters({ filters, onChange, countries, stages, reviewers }: AuditListFiltersProps) {
	const select = <K extends keyof IAuditListFilters>(key: K, width: number, options: { label: string; value: string | number }[], placeholder: string) => (
		<Select
			value={filters[key] as string | number | null}
			onChange={(value) => onChange({ [key]: value ?? null } as Partial<IAuditListFilters>)}
			allowClear
			showSearch
			optionFilterProp="label"
			placeholder={placeholder}
			className="w-full md:w-auto"
			style={{ minWidth: width }}
			options={options}
		/>
	);
	return (
		<div className="flex flex-col gap-3" data-testid="audit-list-filters">
			<div className="flex flex-wrap items-end gap-3">
				<Field label="Dataset ID">
					<Input value={filters.id} onChange={(e) => onChange({ id: e.target.value })} prefix={<SearchOutlined />} placeholder="ID" allowClear style={{ width: 120 }} />
				</Field>
				<Field label="Country">{select("country", 160, countries.map((c) => ({ label: c, value: c })), "All countries")}</Field>
				<Field label="Processing">
					{select(
						"stage",
						160,
						[
							{ label: "Finished", value: "finished" },
							{ label: "Not finished", value: "unfinished" },
							{ label: "Failed", value: "failed" },
							...stages.map((s) => ({ label: words(s), value: s })),
						],
						"Any stage",
					)}
				</Field>
				<Field label="Evaluation">
					{select(
						"decision",
						130,
						[...(Object.keys(DECISION_LABELS) as EvaluationDecision[]).map((d) => ({ label: DECISION_LABELS[d], value: d })), { label: "None", value: "none" }],
						"Any decision",
					)}
				</Field>
				<Field label="Evaluation score">
					<span className="flex items-center gap-1" data-testid="audit-filter-score">
						{(["scoreMin", "scoreMax"] as const).map((key, i) => (
							<span key={key} className="flex items-center gap-1">
								{i > 0 && <span className="text-gray-400">–</span>}
								<InputNumber
									value={filters[key]}
									onChange={(value) => onChange({ [key]: value ?? null })}
									min={0}
									max={1}
									step={0.05}
									placeholder={i ? "to" : "from"}
									aria-label={i ? "Evaluation score up to" : "Evaluation score from"}
									style={{ width: 80 }}
								/>
							</span>
						))}
					</span>
				</Field>
				<Field label="Georeferencing">
					{select(
						"georef",
						160,
						[...(Object.keys(GEOREF_LABELS) as GeorefStatus[]).map((s) => ({ label: GEOREF_LABELS[s], value: s })), { label: "Not run", value: "none" }],
						"Any status",
					)}
				</Field>
				<Field label="Date replaced">
					{select("dateReplaced", 110, [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], "Either")}
				</Field>
				<Field label="Major crops">
					{select("majorShare", 120, MAJOR_SHARES.map((p) => ({ label: `≥ ${p}%`, value: p })), "Any share")}
				</Field>
				<Field label="Review required">
					{select("review", 170, [{ label: "For any reason", value: "any" }, ...REVIEW_ITEMS.map((i) => ({ label: REVIEW_ITEM_LABELS[i], value: i }))], "Either")}
				</Field>
				<Field label="Reviewed by">{select("reviewedBy", 180, reviewers.map((r) => ({ label: r.email ?? r.id, value: r.id })), "Anyone")}</Field>
				<Field label="AOI in use">{select("aoiVersion", 150, AOI_VERSION_CHOICES, "Any AOI")}</Field>
				<Field label="Frozen AOI">
					{select("aoiFrozen", 110, [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], "Either")}
				</Field>
				<Field label="Benchmark">
					{select("inBenchmark", 150, [{ label: "In benchmark", value: "yes" }, { label: "Not in benchmark", value: "no" }], "Either")}
				</Field>
			</div>
			<div className="flex flex-wrap items-center gap-4">
				<Button size="small" onClick={() => onChange(DEFAULT_FILTERS)}>
					Clear filters
				</Button>
			</div>
		</div>
	);
}
