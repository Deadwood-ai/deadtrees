import { Tag } from "antd";
import type { ColumnsType } from "antd/es/table";

/** A user's name in the lists: the email's local part, or the start of the id without one. */
export const userName = (emails: Record<string, string | null>, id: string) => emails[id]?.split("@")[0] ?? `${id.slice(0, 8)}…`;

/** The Edited by column of the Edits list and the labeling queue: who made the dataset's
 * prediction edits, filterable by person. */
export function editorsColumn<T extends { editors: string[] }>(rows: T[], emails: Record<string, string | null>): ColumnsType<T>[number] {
	const name = (id: string) => userName(emails, id);
	const editors = [...new Set(rows.flatMap((r) => r.editors))].sort((a, b) => name(a).localeCompare(name(b)));
	return {
		title: "Edited by",
		key: "editors",
		render: (_, r) =>
			r.editors.length ? (
				<span className="flex flex-wrap gap-1">
					{r.editors.map((id) => (
						<Tag key={id} className="m-0">
							{name(id)}
						</Tag>
					))}
				</span>
			) : (
				<span className="text-sm">–</span>
			),
		filters: editors.map((id) => ({ text: name(id), value: id })),
		filterSearch: true,
		onFilter: (value, r) => r.editors.includes(String(value)),
	};
}

/** The Edits column of the Edits list and the labeling queue: how many prediction edits the
 * dataset has, with the suggested ones still to decide. */
export function editsColumn<T extends { edits: number; pending_edits: number }>(): ColumnsType<T>[number] {
	return {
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
	};
}
