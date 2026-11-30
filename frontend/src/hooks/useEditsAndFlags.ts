import { useQuery } from "@tanstack/react-query";
import { supabase } from "./useSupabase";
import { useAuth } from "./useAuthProvider";
import { useCanAudit } from "./useUserPrivileges";
import { audit } from "./useAuditChecks";
import { REVIEW_LIST_KEY } from "./useAuditReviewList";
import type { IDatasetPlace } from "../utils/auditReviewList";

/** The Edits and Flags tabs (audit.edits_list, audit.flags_list): the datasets with prediction
 * edits and the user reports. Neither is part of the audit. Under the list's key: a flag or edit
 * decision refreshes them with it. */

export interface IEditsRow extends IDatasetPlace {
	edits: number;
	/** suggested edits waiting for a decision */
	pending_edits: number;
	/** who made the edits (user ids) */
	editors: string[];
	last_edited_at: string;
	in_labeling_queue: boolean;
}

export type FlagStatus = "open" | "acknowledged" | "resolved";

export interface IFlagRow extends IDatasetPlace {
	flag_id: number;
	created_by: string;
	created_at: string;
	status: FlagStatus;
	is_ortho_mosaic_issue: boolean;
	is_prediction_issue: boolean;
	description: string;
}

/** The Edits list; it shows which datasets are on the labeling queue. */
export const EDITS_LIST_KEY = [...REVIEW_LIST_KEY, "edits"];

const STALE_MS = 60_000;

function useAuditorEnabled() {
	const { user } = useAuth();
	const { canAudit } = useCanAudit();
	return !!user?.id && canAudit;
}

/** Emails of these users, by id (get_user_emails answers auditors only); empty when it fails. */
export async function emailsOf(ids: string[]): Promise<Record<string, string | null>> {
	const unique = [...new Set(ids)];
	if (!unique.length) return {};
	const { data, error } = await supabase.rpc("get_user_emails", { p_user_ids: unique });
	if (error || !data) return {};
	return Object.fromEntries((data as { user_id: string; email: string | null }[]).map((r) => [r.user_id, r.email]));
}

/** Every dataset with prediction edits, newest edit first, with the editors' emails (auditors only). */
export function useEditsList() {
	const enabled = useAuditorEnabled();
	return useQuery({
		queryKey: EDITS_LIST_KEY,
		queryFn: async () => {
			const { data, error } = await audit()
				.from("edits_list")
				.select("dataset_id, aquisition_year, aquisition_month, aquisition_day, admin_level_1, admin_level_3, edits, pending_edits, editors, last_edited_at, in_labeling_queue")
				.order("last_edited_at", { ascending: false })
				.overrideTypes<IEditsRow[], { merge: false }>();
			if (error) throw error;
			const rows = data ?? [];
			return { rows, emails: await emailsOf(rows.flatMap((r) => r.editors)) };
		},
		enabled,
		staleTime: STALE_MS,
	});
}

/** Every user report, newest first, with the reporters' emails (auditors only). */
export function useFlagsList() {
	const enabled = useAuditorEnabled();
	return useQuery({
		queryKey: [...REVIEW_LIST_KEY, "flags"],
		queryFn: async () => {
			const { data, error } = await audit()
				.from("flags_list")
				.select(
					"flag_id, dataset_id, aquisition_year, aquisition_month, aquisition_day, admin_level_1, admin_level_3, created_by, created_at, status, is_ortho_mosaic_issue, is_prediction_issue, description",
				)
				.order("created_at", { ascending: false })
				.overrideTypes<IFlagRow[], { merge: false }>();
			if (error) throw error;
			const rows = data ?? [];
			return { rows, emails: await emailsOf(rows.map((r) => r.created_by)) };
		},
		enabled,
		staleTime: STALE_MS,
	});
}
