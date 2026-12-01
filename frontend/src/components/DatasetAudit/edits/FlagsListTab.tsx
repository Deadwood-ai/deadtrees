import { useNavigate } from "react-router-dom";
import { Button, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { useFlagsList, type FlagStatus, type IFlagRow } from "../../../hooks/useEditsAndFlags";
import { SectionLoadError } from "../../SectionStates";
import { datasetPlaceColumns } from "../list/auditListColumns";
import { userName } from "./editColumns";

const { Text } = Typography;

const STATUSES: { value: FlagStatus; label: string; color: string }[] = [
	{ value: "open", label: "Open", color: "red" },
	{ value: "acknowledged", label: "Acknowledged", color: "gold" },
	{ value: "resolved", label: "Resolved", color: "green" },
];

const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** The Flags tab (Other): every report users made on a dataset, what it is about, who made it and
 * whether it is settled. Open goes to the dataset's Edits & flags page, where it is answered. */
export default function FlagsListTab() {
	const navigate = useNavigate();
	const { data, isLoading, isError, refetch } = useFlagsList();
	const rows = data?.rows ?? [];
	const emails = data?.emails ?? {};
	const reporter = (id: string) => userName(emails, id);
	const reporters = [...new Set(rows.map((r) => r.created_by))].sort((a, b) => reporter(a).localeCompare(reporter(b)));
	const unsettled = rows.filter((r) => r.status !== "resolved").length;

	const columns: ColumnsType<IFlagRow> = [
		...datasetPlaceColumns<IFlagRow>(),
		{
			title: "Flag",
			key: "flag",
			render: (_, r) => (
				<span className="flex flex-col gap-1">
					<span className="flex flex-wrap gap-1">
						{r.is_ortho_mosaic_issue && <Tag className="m-0">Orthomosaic</Tag>}
						{r.is_prediction_issue && <Tag className="m-0">Prediction</Tag>}
					</span>
					<span className="text-sm">{r.description}</span>
				</span>
			),
		},
		{
			title: "Flagged by",
			key: "by",
			width: 160,
			render: (_, r) => <span className="text-sm">{reporter(r.created_by)}</span>,
			filters: reporters.map((id) => ({ text: reporter(id), value: id })),
			onFilter: (value, r) => r.created_by === value,
		},
		{
			title: "Flagged",
			key: "at",
			width: 120,
			render: (_, r) => <span className="text-sm">{when(r.created_at)}</span>,
			sorter: (a, b) => a.created_at.localeCompare(b.created_at),
			defaultSortOrder: "descend",
		},
		{
			title: "Status",
			key: "status",
			width: 130,
			render: (_, r) => {
				const s = STATUSES.find((x) => x.value === r.status);
				return (
					<Tag color={s?.color} className="m-0">
						{s?.label ?? r.status}
					</Tag>
				);
			},
			filters: STATUSES.map((s) => ({ text: s.label, value: s.value })),
			onFilter: (value, r) => r.status === value,
		},
		{
			key: "open",
			width: 80,
			render: (_, r) => (
				<Button type="primary" size="small" onClick={() => navigate(`/dataset-audit/${r.dataset_id}/edits-flags`)}>
					Open
				</Button>
			),
		},
	];

	if (isError) return <SectionLoadError title="The flags couldn’t load" onRetry={() => void refetch()} />;
	return (
		<div className="flex flex-col gap-3" data-testid="flags-list">
			<Text className="text-sm">{isLoading ? "…" : `${rows.length} ${rows.length === 1 ? "flag" : "flags"}, ${unsettled} open or acknowledged`}</Text>
			<Table<IFlagRow>
				dataSource={rows}
				columns={columns}
				rowKey="flag_id"
				size="small"
				loading={isLoading}
				pagination={{ pageSize: 50, showSizeChanger: true, hideOnSinglePage: true }}
				locale={{ emptyText: "No flags" }}
				data-testid="flags-list-table"
			/>
		</div>
	);
}
