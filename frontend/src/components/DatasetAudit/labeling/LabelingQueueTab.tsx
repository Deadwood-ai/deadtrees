import { useState } from "react";
import { Link } from "react-router-dom";
import { Button, Input, Popconfirm, Select, Table, Tag, message } from "antd";
import { DeleteOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import {
	LABELING_STATUSES,
	useAddToLabelingQueue,
	useLabelers,
	useRemoveFromLabelingQueue,
	useLabelingQueue,
	useUpdateLabelingQueue,
	type ILabelingRow,
	type LabelingStatus,
} from "../../../hooks/useLabelingQueue";
import { SectionLoadError } from "../../SectionStates";

const when = (iso: string) =>
	new Date(iso).toLocaleString("en-GB", {
		day: "numeric",
		month: "short",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});

const nameOf = (email: string | null | undefined) => (email ? email.split("@")[0] : null);

/** Why the server refused to add a dataset, in words. */
function addError(error: unknown, id: number) {
	const code = (error as { code?: string }).code;
	if (code === "23505") return `Dataset ${id} is already on the list`;
	if (code === "23503") return `There is no dataset ${id}`;
	return `Not added: ${(error as { message?: string }).message ?? "please try again"}`;
}

/** The Labeling queue tab (Other): the datasets auditors are to label, with status,
 * assignee and the last change. Auditors add datasets by ID and take them off again; the list
 * is an overview and changes nothing on the datasets. */
export default function LabelingQueueTab() {
	const { data: rows = [], isLoading, isError, refetch } = useLabelingQueue();
	const { data: labelers = [] } = useLabelers();
	const add = useAddToLabelingQueue();
	const update = useUpdateLabelingQueue();
	const remove = useRemoveFromLabelingQueue();
	const [input, setInput] = useState("");

	const emailOf = new Map(labelers.map((l) => [l.id, l.email]));
	const people = labelers.map((l) => ({
		value: l.id,
		label: nameOf(l.email) ?? l.id,
	}));
	const counts = Object.fromEntries(LABELING_STATUSES.map((s) => [s.value, rows.filter((r) => r.status === s.value).length]));

	const submit = async () => {
		const id = Number(input.trim());
		if (!Number.isInteger(id) || id <= 0) return void message.error("Enter a dataset ID");
		try {
			await add.mutateAsync(id);
			setInput("");
			message.success(`Dataset ${id} added`);
		} catch (error) {
			message.error(addError(error, id));
		}
	};
	const change = async (row: ILabelingRow, patch: Partial<Pick<ILabelingRow, "status" | "assigned_to">>) => {
		try {
			await update.mutateAsync({ datasetId: row.dataset_id, patch });
		} catch (error) {
			message.error(`Not saved: ${(error as { message?: string }).message ?? "please try again"}`);
		}
	};
	const drop = async (row: ILabelingRow) => {
		try {
			await remove.mutateAsync(row.dataset_id);
			message.success(`Dataset ${row.dataset_id} left the list`);
		} catch (error) {
			message.error(`Not removed: ${(error as { message?: string }).message ?? "please try again"}`);
		}
	};

	const columns: ColumnsType<ILabelingRow> = [
		{
			title: "Dataset",
			key: "dataset",
			width: 110,
			render: (_, r) => (
				<Link to={`/dataset/${r.dataset_id}`} target="_blank">
					{r.dataset_id}
				</Link>
			),
			sorter: (a, b) => a.dataset_id - b.dataset_id,
			defaultSortOrder: "ascend",
		},
		{
			title: "Status",
			key: "status",
			width: 170,
			render: (_, r) => (
				<Select<LabelingStatus>
					value={r.status}
					onChange={(status) => void change(r, { status })}
					className="w-36"
					size="small"
					aria-label={`Status of dataset ${r.dataset_id}`}
					options={LABELING_STATUSES.map((s) => ({
						value: s.value,
						label: (
							<Tag color={s.color} className="m-0">
								{s.label}
							</Tag>
						),
					}))}
				/>
			),
			filters: LABELING_STATUSES.map((s) => ({
				text: s.label,
				value: s.value,
			})),
			onFilter: (value, r) => r.status === value,
			sorter: (a, b) => LABELING_STATUSES.findIndex((s) => s.value === a.status) - LABELING_STATUSES.findIndex((s) => s.value === b.status),
		},
		{
			title: "Assigned to",
			key: "assigned",
			width: 220,
			render: (_, r) => (
				<Select<string | null>
					value={r.assigned_to}
					onChange={(assigned_to) => void change(r, { assigned_to: assigned_to ?? null })}
					allowClear
					showSearch
					optionFilterProp="label"
					placeholder="Nobody"
					className="w-48"
					size="small"
					aria-label={`Assignee of dataset ${r.dataset_id}`}
					options={people}
				/>
			),
			filters: people.map((p) => ({ text: p.label, value: p.value })),
			onFilter: (value, r) => r.assigned_to === value,
		},
		{
			title: "Started",
			key: "started",
			width: 190,
			render: (_, r) => <span className="text-sm">{r.started_at ? when(r.started_at) : "–"}</span>,
			sorter: (a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? ""),
		},
		{
			title: "Last updated",
			key: "updated",
			render: (_, r) => (
				<span className="text-sm">
					{when(r.updated_at)}
					{r.updated_by && <span className="text-gray-600"> by {nameOf(emailOf.get(r.updated_by)) ?? "a former auditor"}</span>}
				</span>
			),
			sorter: (a, b) => a.updated_at.localeCompare(b.updated_at),
		},
		{
			key: "open",
			width: 80,
			render: (_, r) => (
				<Link to={`/dataset/${r.dataset_id}`}>
					<Button type="primary" size="small">
						Open
					</Button>
				</Link>
			),
		},
		{
			key: "remove",
			width: 60,
			render: (_, r) => (
				<Popconfirm
					title={`Take dataset ${r.dataset_id} off the list?`}
					description="Only the list changes; the dataset and its labels stay."
					okText="Remove"
					okButtonProps={{ danger: true }}
					onConfirm={() => drop(r)}
				>
					<Button title="Remove from the list" size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`Remove dataset ${r.dataset_id}`} />
				</Popconfirm>
			),
		},
	];

	return (
		<div className="flex flex-col gap-4" data-testid="labeling-queue">
			<div className="flex flex-wrap items-center gap-3">
				<Input.Search
					value={input}
					onChange={(e) => setInput(e.target.value)}
					onSearch={() => void submit()}
					placeholder="Dataset ID"
					enterButton="Add"
					loading={add.isPending}
					inputMode="numeric"
					className="max-w-xs"
					aria-label="Dataset ID to add"
				/>
				<span className="ml-auto flex flex-wrap gap-2 text-sm">
					{LABELING_STATUSES.map((s) => (
						<Tag key={s.value} color={s.color} className="m-0">
							{s.label}: {counts[s.value]}
						</Tag>
					))}
				</span>
			</div>
			{isError ? (
				<SectionLoadError title="The labeling queue couldn’t load" onRetry={() => void refetch()} />
			) : (
				<Table<ILabelingRow>
					dataSource={rows}
					columns={columns}
					rowKey="dataset_id"
					size="small"
					loading={isLoading}
					pagination={{ pageSize: 50, hideOnSinglePage: true }}
					locale={{
						emptyText: "No datasets on the list yet: add one by its ID",
					}}
					data-testid="labeling-queue-table"
				/>
			)}
		</div>
	);
}
