import { useNavigate } from "react-router-dom";
import { Button, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { useEditsList, type IEditsRow } from "../../../hooks/useEditsAndFlags";
import { SectionLoadError } from "../../SectionStates";
import { datasetPlaceColumns } from "../list/auditListColumns";

const { Text } = Typography;

const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const nameOf = (email: string | null | undefined, id: string) => (email ? email.split("@")[0] : `${id.slice(0, 8)}…`);

/** The Edits tab (Other): every dataset with prediction edits, who made them, how many still wait
 * for a decision and whether the dataset is on the labeling queue. Open goes to the dataset's
 * Edits & flags page. */
export default function EditsListTab() {
	const navigate = useNavigate();
	const { data, isLoading, isError, refetch } = useEditsList();
	const rows = data?.rows ?? [];
	const emails = data?.emails ?? {};
	const editorName = (id: string) => nameOf(emails[id], id);
	const editors = [...new Set(rows.flatMap((r) => r.editors))].sort((a, b) => editorName(a).localeCompare(editorName(b)));
	const pending = rows.filter((r) => r.pending_edits > 0).length;

	const columns: ColumnsType<IEditsRow> = [
		...datasetPlaceColumns<IEditsRow>(),
		{
			title: "Edited by",
			key: "editors",
			render: (_, r) => (
				<span className="flex flex-wrap gap-1">
					{r.editors.map((id) => (
						<Tag key={id} className="m-0">
							{editorName(id)}
						</Tag>
					))}
				</span>
			),
			filters: editors.map((id) => ({ text: editorName(id), value: id })),
			filterSearch: true,
			onFilter: (value, r) => r.editors.includes(String(value)),
		},
		{
			title: "Edits",
			key: "edits",
			width: 170,
			render: (_, r) => (
				<span className="flex flex-wrap items-center gap-1.5">
					{r.edits}
					{r.pending_edits > 0 && (
						<Tag color="orange" className="m-0">
							{r.pending_edits} to decide
						</Tag>
					)}
				</span>
			),
			filters: [{ text: "With edits to decide", value: "pending" }],
			onFilter: (_, r) => r.pending_edits > 0,
			sorter: (a, b) => a.edits - b.edits,
		},
		{
			title: "Last edit",
			key: "last",
			width: 130,
			render: (_, r) => <span className="text-sm">{when(r.last_edited_at)}</span>,
			sorter: (a, b) => a.last_edited_at.localeCompare(b.last_edited_at),
			defaultSortOrder: "descend",
		},
		{
			title: "Labeling queue",
			key: "queue",
			width: 140,
			render: (_, r) =>
				r.in_labeling_queue ? (
					<Tag color="blue" className="m-0">
						In queue
					</Tag>
				) : (
					<span className="text-gray-400">—</span>
				),
			filters: [
				{ text: "In queue", value: true },
				{ text: "Not in queue", value: false },
			],
			onFilter: (value, r) => r.in_labeling_queue === value,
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

	if (isError) return <SectionLoadError title="The edits couldn’t load" onRetry={() => void refetch()} />;
	return (
		<div className="flex flex-col gap-3" data-testid="edits-list">
			<Text className="text-sm">{isLoading ? "…" : `${rows.length} ${rows.length === 1 ? "dataset" : "datasets"} with edits, ${pending} with suggested edits to decide`}</Text>
			<Table<IEditsRow>
				dataSource={rows}
				columns={columns}
				rowKey="dataset_id"
				size="small"
				loading={isLoading}
				pagination={{ pageSize: 50, showSizeChanger: true, hideOnSinglePage: true }}
				locale={{ emptyText: "No dataset has edits" }}
				data-testid="edits-list-table"
			/>
		</div>
	);
}
