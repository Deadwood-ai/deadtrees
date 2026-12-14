import { useQuery } from "@tanstack/react-query";
import { useAuth } from "./useAuthProvider";
import { useCanAudit } from "./useUserPrivileges";
import { AUDIT_RESULTS_KEY, audit } from "./useAuditChecks";
import type { IAuditDatasetResult } from "../types/auditChecks";

/** The columns of audit.dataset_outcomes the page reads: every field of IAuditDatasetResult, named
 * so a renamed column fails loudly. The type requires each field once, so a new one cannot be missed. */
const RESULT_FIELDS: Record<keyof IAuditDatasetResult, true> = {
  dataset_id: true,
  current_status: true,
  is_processing_done: true,
  evaluation_decision: true,
  evaluation_source: true,
  evaluation_score: true,
  evaluation_gate: true,
  cog_issue: true,
  thumbnail_issue: true,
  aoi_exists: true,
  aoi_created_at: true,
  aoi_source: true,
  aoi_model_version: true,
  aoi_empty: true,
  aoi_id: true,
  aoi_selected: true,
  aoi_selected_at: true,
  aoi_fallback: true,
  georef_status: true,
  georef_offset_m: true,
  georef_source: true,
  date_replace: true,
  date_new: true,
  date_predicted: true,
  date_hdi80_days: true,
  date_model_version: true,
  date_estimated_at: true,
  phenology_probability: true,
  deadwood_total: true,
  deadwood_major: true,
  deadwood_minor: true,
  deadwood_ok: true,
  forest_cover_total: true,
  forest_cover_major: true,
  forest_cover_minor: true,
  forest_cover_ok: true,
  review_required: true,
  in_benchmark: true,
};
const RESULT_COLUMNS = Object.keys(RESULT_FIELDS).join(", ");

export const datasetResultKey = (datasetId: number | undefined) => [...AUDIT_RESULTS_KEY, datasetId];

/** One dataset's check outputs and what still needs a person (auditors only); null when the view has no row. */
export function useAuditDatasetResult(datasetId: number | undefined) {
  const { user } = useAuth();
  const { canAudit } = useCanAudit();
  return useQuery({
    queryKey: datasetResultKey(datasetId),
    queryFn: async () => {
      const { data, error } = await audit()
        .from("dataset_outcomes")
        .select(RESULT_COLUMNS)
        .eq("dataset_id", datasetId!)
        .maybeSingle()
        .overrideTypes<IAuditDatasetResult | null, { merge: false }>();
      if (error) throw error;
      return data ?? null;
    },
    enabled: !!datasetId && !!user?.id && canAudit,
  });
}
