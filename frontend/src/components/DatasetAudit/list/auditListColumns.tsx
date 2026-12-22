import { Button, Tag, Tooltip } from "antd";
import { LockOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { isSortable, type IAuditListRow, type IDatasetPlace, type IListSort } from "../../../utils/auditReviewList";
import { processingColumns } from "./processingColumns";
import AoiKindTag from "../AoiKindTag";
import {
	REVIEW_ITEM_LABELS,
	evaluationCell,
	georefText,
	layerResult,
	share,
} from "../../../utils/auditReview";
import { formatIsoDate } from "../../../utils/acquisitionDate";
import { FROZEN_AOI_HELP, aoiVersionLabel, isManualAoi } from "../../../utils/aoiVersion";
import type { PredictionLayer } from "../../../types/auditChecks";

const EVALUATION_COLORS = { keep: "green", exclude: "red", review: "orange" } as const;
const NONE = <span className="text-gray-400">—</span>;

const location = (row: IDatasetPlace) => [row.admin_level_3, row.admin_level_1].filter(Boolean).join(", ") || "Unknown";

function acquisitionDate(row: IDatasetPlace): string {
	const { aquisition_year: y, aquisition_month: m, aquisition_day: d } = row;
	if (!y) return "Unknown";
	return [y, m, d].filter(Boolean).map((part, i) => (i ? String(part).padStart(2, "0") : String(part))).join("-");
}

function LayerCell({ row, layer }: { row: IAuditListRow; layer: PredictionLayer }) {
	const counts = layerResult(row.result, layer);
	if (!counts) return NONE;
	return (
		<Tooltip title={`Major ${counts.major}, minor ${counts.minor}, OK ${counts.ok} of ${counts.total} crops`}>
			<span className={counts.major ? "text-red-700" : ""}>
				{counts.major}/{counts.total} ({share(counts.major, counts.total)}%)
			</span>
		</Tooltip>
	);
}

/** The ID, Location and Acquired columns. */
export function datasetPlaceColumns<T extends IDatasetPlace>(): ColumnsType<T> {
	return [
		{ title: "ID", dataIndex: "dataset_id", key: "id", width: 80 },
		{
			title: "Location",
			key: "location",
			width: 170,
			render: (_, row) => <span className="text-sm">{location(row)}</span>,
		},
		{
			title: "Acquired",
			key: "date",
			width: 100,
			render: (_, row) => <span className="font-mono text-xs">{acquisitionDate(row)}</span>,
		},
	];
}

/** The table's columns: the same in every tab; the segmentation benchmark adds the patch
 * editor, the switch the processing stages. The server sorts (utils/auditReviewList
 * listOrder); `sort` marks the sorted column. */
export function auditListColumns({
	sort,
	showStages,
	onOpen,
	onReferencePatches,
}: {
	sort: IListSort;
	showStages: boolean;
	onOpen: (id: number) => void;
	/** the reference tab: open the reference patch editor */
	onReferencePatches?: (id: number) => void;
}): ColumnsType<IAuditListRow> {
	const columns: ColumnsType<IAuditListRow> = [
		...datasetPlaceColumns<IAuditListRow>(),
		{
			title: "Evaluation (score)",
			key: "evaluation",
			width: 140,
			render: (_, row) => {
				const cell = evaluationCell(row.result);
				if (!cell) return NONE;
				return (
					<Tooltip title={cell.tooltip || undefined}>
						<Tag color={EVALUATION_COLORS[cell.tone]} className="m-0 whitespace-nowrap">
							{cell.label}
							{cell.score && <span className={cell.scoreAside ? "opacity-60" : ""}> ({cell.score})</span>}
						</Tag>
					</Tooltip>
				);
			},
		},
		{
			title: "Georeferencing",
			key: "georef",
			width: 150,
			render: (_, row) => (row.result?.georef_status ? <span className="text-xs">{georefText(row.result)}</span> : NONE),
		},
		{
			title: "Date",
			key: "date-replace",
			width: 110,
			render: (_, row) =>
				row.result?.date_replace == null ? NONE : row.result.date_replace ? (
					<Tooltip title="AerialStamp would replace the reported date">
						<Tag color="gold">→ {row.result.date_new ? formatIsoDate(row.result.date_new) : "replace"}</Tag>
					</Tooltip>
				) : (
					<span className="text-xs">Keep</span>
				),
		},
		{
			title: "Phenology",
			key: "phenology",
			width: 110,
			render: (_, row) => {
				const p = row.result?.phenology_probability;
				return p == null ? NONE : <Tag color={p >= 0.7 ? "green" : p >= 0.4 ? "gold" : "red"}>{Math.round(p * 100)}%</Tag>;
			},
		},
		{
			title: "AOI",
			key: "aoi",
			width: 130,
			render: (_, row) =>
				!row.result?.aoi_exists ? NONE : (
					<span className="flex flex-wrap items-center gap-1 text-xs">
						{isManualAoi(row.result.aoi_source) ? (
							<AoiKindTag source={row.result.aoi_source} fallback={row.result.aoi_fallback} />
						) : (
							aoiVersionLabel({ source: row.result.aoi_source, model_version: row.result.aoi_model_version })
						)}
						{row.result.aoi_selected && (
							<Tooltip title={FROZEN_AOI_HELP}>
								<Tag color="blue" icon={<LockOutlined />} className="m-0">frozen</Tag>
							</Tooltip>
						)}
					</span>
				),
		},
		{ title: "Tree cover major", key: "forest", width: 120, render: (_, row) => <LayerCell row={row} layer="forest_cover" /> },
		{ title: "Deadwood major", key: "deadwood", width: 120, render: (_, row) => <LayerCell row={row} layer="deadwood" /> },
		{
			title: "Review reason",
			key: "review",
			width: 200,
			render: (_, row) => {
				const items = row.result?.review_required ?? [];
				return (
					<span className="flex flex-wrap gap-1">
						{items.map((item) => (
							<Tag key={item} color="orange" className="m-0">
								{REVIEW_ITEM_LABELS[item]}
							</Tag>
						))}
						{!items.length && NONE}
					</span>
				);
			},
		},
	];
	if (showStages) columns.push(processingColumns());
	if (onReferencePatches) {
		columns.push({
			title: "Reference patches",
			key: "reference_patches",
			width: 150,
			render: (_, row) => (
				<Button size="small" onClick={() => onReferencePatches(row.dataset_id)}>
					{row.has_ml_tiles ? "Continue patches" : "Generate patches"}
				</Button>
			),
		});
	}
	columns.push({
		title: "",
		key: "actions",
		width: 90,
		fixed: "right",
		render: (_, row) => (
			<Button type="primary" size="small" onClick={() => onOpen(row.dataset_id)}>
				Open
			</Button>
		),
	});
	// the server sorts: each sortable column says whether it is the sorted one
	return columns.map((column) =>
		column.key && isSortable(String(column.key))
			? { ...column, sorter: true, sortOrder: column.key === sort.key ? (sort.ascending ? "ascend" : "descend") : null }
			: column,
	);
}
