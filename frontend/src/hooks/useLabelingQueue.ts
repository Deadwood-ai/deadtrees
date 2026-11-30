import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "./useAuthProvider";
import { useCanAudit } from "./useUserPrivileges";
import { audit } from "./useAuditChecks";
import { EDITS_LIST_KEY, emailsOf } from "./useEditsAndFlags";

/** Labeling queue (audit.labeling_queue): the datasets auditors are to label, who
 * labels each and how far they are. Only an overview: a row changes nothing on the dataset.
 * The tab reads audit.labeling_queue_list: each row with its dataset's prediction edits. */

export type LabelingStatus = "todo" | "in_progress" | "done";

export const LABELING_STATUSES: {
	value: LabelingStatus;
	label: string;
	color: string;
}[] = [
	{ value: "todo", label: "To do", color: "default" },
	{ value: "in_progress", label: "In progress", color: "blue" },
	{ value: "done", label: "Done", color: "green" },
];

export interface ILabelingRow {
	dataset_id: number;
	status: LabelingStatus;
	assigned_to: string | null;
	/** the dataset's first and last prediction edit; null without edits */
	first_edited_at: string | null;
	last_edited_at: string | null;
	/** who made the edits (user ids) */
	editors: string[];
	edits: number;
	/** suggested edits waiting for a decision */
	pending_edits: number;
}

/** An auditor or operator: who a dataset can be assigned to. */
export interface ILabeler {
	id: string;
	email: string | null;
}

const LABELING_KEY = ["labeling-queue"];
const LABELERS_KEY = ["labeling-queue-people"];

function useAuditorEnabled() {
	const { user } = useAuth();
	const { canAudit } = useCanAudit();
	return !!user?.id && canAudit;
}

/** The datasets on the list by ID, with the editors' emails (auditors only). */
export function useLabelingQueue() {
	const enabled = useAuditorEnabled();
	return useQuery({
		queryKey: LABELING_KEY,
		queryFn: async () => {
			const { data, error } = await audit()
				.from("labeling_queue_list")
				.select("dataset_id, status, assigned_to, first_edited_at, last_edited_at, editors, edits, pending_edits")
				.order("dataset_id")
				.overrideTypes<ILabelingRow[], { merge: false }>();
			if (error) throw error;
			const rows = data ?? [];
			return { rows, emails: await emailsOf(rows.flatMap((r) => r.editors)) };
		},
		enabled,
		staleTime: 30_000,
	});
}

/** The auditors and operators (audit.labeling_queue_people). */
export function useLabelers() {
	const enabled = useAuditorEnabled();
	return useQuery({
		queryKey: LABELERS_KEY,
		queryFn: async () => {
			const { data, error } = await audit().rpc("labeling_queue_people");
			if (error) throw error;
			return (data ?? []) as ILabeler[];
		},
		enabled,
		staleTime: 5 * 60_000,
	});
}

/** Adds a dataset to the list as To do; the server rejects an unknown or listed one. */
export function useAddToLabelingQueue() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (datasetId: number) => {
			const { error } = await audit().from("labeling_queue").insert({ dataset_id: datasetId });
			if (error) throw error;
		},
		onSettled: () => Promise.all([LABELING_KEY, EDITS_LIST_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
	});
}

/** Changes a row's status or assignee; the server records who and when. */
export function useUpdateLabelingQueue() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ datasetId, patch }: { datasetId: number; patch: Partial<Pick<ILabelingRow, "status" | "assigned_to">> }) => {
			const { error } = await audit().from("labeling_queue").update(patch).eq("dataset_id", datasetId);
			if (error) throw error;
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: LABELING_KEY }),
	});
}

/** Takes a dataset off the list; the dataset and its labels stay as they are. */
export function useRemoveFromLabelingQueue() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (datasetId: number) => {
			const { error } = await audit().from("labeling_queue").delete().eq("dataset_id", datasetId);
			if (error) throw error;
		},
		onSettled: () => Promise.all([LABELING_KEY, EDITS_LIST_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
	});
}
