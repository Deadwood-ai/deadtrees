import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "./useSupabase";
import { useAuth } from "./useAuthProvider";
import { useCanAudit } from "./useUserPrivileges";
import { withAuditLease } from "./useAuditLock";
import { AUDIT_RESULTS_KEY } from "./useAuditChecks";
import {
  type ExistingAOI,
  resolveAOIRevisionMetadata,
  resolveAOISaveTarget,
} from "./aoiSaveProvenance";
import { withoutEmptyGeometry } from "../utils/aoiGeometry";

/** One of a dataset's AOIs, as the picker lists it. */
export interface AOIVersion {
  id: number;
  source: string;
  model_version: string | null;
  created_at: string;
  is_whole_image: boolean;
  /** counts only without a model AOI (public.v2_aoi_fallbacks) */
  fallback: boolean;
}

export interface AOIData {
  id?: number;
  dataset_id: number;
  user_id?: string;
  geometry: GeoJSON.MultiPolygon | GeoJSON.Polygon;
  is_whole_image: boolean;
  source?: "ml_prediction" | "manual" | "manual_correction";
  corrected_from_aoi_id?: number | null;
  image_quality?: number | null;
  notes?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** The map image's technical metadata (v2_cogs.cog_info, as rio-cogeo reports it). */
export interface CogMetadata {
  dataset_id: number;
  cog_info: Record<string, unknown> | null;
}

type LegacyQuality = "great" | "sentinel_ok" | "bad";

/** A saved manual audit (dataset_audit_legacy, read through the dataset_audit view). Nothing
 * writes these any more; the Audit Review page lists them as read-only history. */
export interface DatasetAuditUserInfo {
  dataset_id: number;
  audit_date: string | null;
  is_georeferenced: boolean | null;
  has_valid_acquisition_date: boolean | null;
  acquisition_date_notes: string | null;
  has_valid_phenology: boolean | null;
  phenology_notes: string | null;
  deadwood_quality: LegacyQuality | null;
  deadwood_notes: string | null;
  forest_cover_quality: LegacyQuality | null;
  forest_cover_notes: string | null;
  aoi_done: boolean | null;
  has_cog_issue: boolean | null;
  cog_issue_notes: string | null;
  has_thumbnail_issue: boolean | null;
  thumbnail_issue_notes: string | null;
  audited_by: string | null;
  audited_by_email: string | null;
  uploaded_by_email: string | null;
  has_major_issue: boolean | null;
  final_assessment: "no_issues" | "fixable_issues" | "exclude_completely" | null;
  notes: string | null;
  // Review workflow fields
  reviewed_at: string | null;
  reviewed_by: string | null;
  reviewed_by_email: string | null;
  accept_suggested_acquisition_date?: boolean | null;
}

/** Every saved manual audit with emails (auditors only), read-only history. */
export function useLegacyDatasetAudits() {
  const { user } = useAuth();
  const { canAudit } = useCanAudit();

  return useQuery({
    queryKey: ["legacy-dataset-audits"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_dataset_audits_with_emails");

      if (error) throw error;
      return (data || []) as DatasetAuditUserInfo[];
    },
    enabled: !!user?.id && canAudit,
  });
}

// Auditor-only: get contributor emails for all datasets
export function useDatasetContributors() {
  const { user } = useAuth();
  const { canAudit } = useCanAudit();

  return useQuery({
    queryKey: ["dataset-contributors"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_dataset_contributors_with_emails");

      if (error) throw error;
      const rows = (data || []) as { dataset_id: number; contributor_email: string | null }[];
      return new Map(rows.map((d) => [d.dataset_id, d.contributor_email || ""]));
    },
    enabled: !!user?.id && canAudit,
  });
}

/** The dataset's effective AOI (public.v2_dataset_aoi): the one a reviewer picked, else a
 * manual AOI, else the newest model version's, else a fallback AOI. Maps, exports and the later checks all use it. */
export function useDatasetAOI(datasetId: number | undefined) {
  return useQuery({
    queryKey: ["dataset-aoi", datasetId],
    queryFn: async () => {
      if (!datasetId) return null;

      const { data, error } = await supabase
        .from("v2_dataset_aoi")
        .select("*")
        .eq("dataset_id", datasetId)
        .maybeSingle();

      if (error) throw error;
      return data ? withoutEmptyGeometry(data) : null;
    },
    enabled: !!datasetId,
  });
}

/** Every AOI of a dataset (each model version's and people's), newest first, for the picker. */
export function useDatasetAOIVersions(datasetId: number | undefined) {
  return useQuery({
    queryKey: ["dataset-aoi-versions", datasetId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("v2_aois")
        .select("id,source,model_version,created_at,is_whole_image,v2_aoi_fallbacks(reason)")
        .eq("dataset_id", datasetId!)
        .order("created_at", { ascending: false });
      if (error) throw error;
      // one-to-one, so PostgREST embeds an object or null; the client types it as a list
      return (data ?? []).map(({ v2_aoi_fallbacks: f, ...aoi }) => ({
        ...(aoi as Omit<AOIVersion, "fallback">),
        fallback: Array.isArray(f) ? f.length > 0 : !!f,
      }));
    },
    enabled: !!datasetId,
  });
}

function invalidateAOIQueries(queryClient: ReturnType<typeof useQueryClient>, datasetId: number) {
  queryClient.invalidateQueries({ queryKey: ["dataset-aoi", datasetId] });
  queryClient.invalidateQueries({ queryKey: ["dataset-aoi-versions", datasetId] });
  // the review results and the audit list show which AOI counts
  queryClient.invalidateQueries({ queryKey: AUDIT_RESULTS_KEY });
}

/** A reviewer picks which AOI counts for the dataset (aoiId), or returns it to the default (null). */
export function usePickDatasetAOI() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ datasetId, aoiId, leaseId }: { datasetId: number; aoiId: number | null; leaseId: string }) => {
      if (!user?.id) throw new Error("User must be logged in to pick the AOI");
      const selections = supabase.from("v2_aoi_selections");
      const { error } = aoiId === null
        ? await withAuditLease(selections.delete().eq("dataset_id", datasetId), leaseId)
        : await withAuditLease(
            selections.upsert(
              { dataset_id: datasetId, aoi_id: aoiId, selected_by: user.id, selected_at: new Date().toISOString() },
              { onConflict: "dataset_id" },
            ),
            leaseId,
          );
      if (error) throw error;
    },
    onSuccess: (_, { datasetId }) => invalidateAOIQueries(queryClient, datasetId),
  });
}

// Hook to save AOI data (supports both insert and update)
export function useSaveDatasetAOI() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ aoi: aoiData, leaseId }: { aoi: AOIData; leaseId: string }) => {
      if (!user?.id) {
        throw new Error("User must be logged in to save AOI");
      }

      // The edit starts from the dataset's effective AOI
      const { data: existingAOI, error: existingAOIError } = await supabase
        .from("v2_dataset_aoi")
        .select("id,user_id,source,corrected_from_aoi_id,image_quality,notes,is_selected")
        .eq("dataset_id", aoiData.dataset_id)
        .maybeSingle();

      if (existingAOIError) throw existingAOIError;

      let result;
      const latestAOI = (existingAOI ?? undefined) as (ExistingAOI & { is_selected: boolean }) | undefined;
      const saveTarget = resolveAOISaveTarget(latestAOI, user.id);
      const revisionMetadata = resolveAOIRevisionMetadata(latestAOI, aoiData);
      const updatedAt = new Date().toISOString();

      if (saveTarget.kind === "update") {
        // Authors update their own manual AOI row directly.
        const { data, error } = await withAuditLease(
          supabase
            .from("v2_aois")
            .update({
              geometry: aoiData.geometry,
              is_whole_image: aoiData.is_whole_image,
              ...(aoiData.image_quality !== undefined ? { image_quality: aoiData.image_quality } : {}),
              ...(aoiData.notes !== undefined ? { notes: aoiData.notes } : {}),
              updated_at: updatedAt,
            })
            .eq("id", saveTarget.id),
          leaseId,
        )
          .select()
          .single();

        if (error) throw error;
        result = data;
      } else {
        // Preserve authorship across auditors by inserting a new manual row.
        // Corrections keep pointing to the original ML prediction.
        const { data, error } = await withAuditLease(
          supabase.from("v2_aois").insert({
            dataset_id: aoiData.dataset_id,
            user_id: user.id,
            geometry: aoiData.geometry,
            is_whole_image: aoiData.is_whole_image,
            image_quality: revisionMetadata.image_quality,
            notes: revisionMetadata.notes,
            source: saveTarget.source,
            corrected_from_aoi_id: saveTarget.correctedFromAOIId,
            updated_at: updatedAt,
          }),
          leaseId,
        )
          .select()
          .single();

        if (error) throw error;
        result = data;
      }

      // A reviewer who picked the AOI they edited keeps the edit as the pick.
      if (latestAOI?.is_selected && result.id !== latestAOI.id) {
        const { error } = await withAuditLease(
          supabase.from("v2_aoi_selections").update({ aoi_id: result.id, selected_by: user.id, selected_at: updatedAt })
            .eq("dataset_id", aoiData.dataset_id),
          leaseId,
        );
        if (error) throw error;
      }

      return result;
    },
    onSuccess: (savedAOI, { aoi }) => {
      // the saved AOI is now the effective one (a person's, or the moved pick)
      queryClient.setQueryData(["dataset-aoi", aoi.dataset_id], savedAOI);
      invalidateAOIQueries(queryClient, aoi.dataset_id);
    },
  });
}

/** The dataset's map image metadata (v2_cogs.cog_info), or null before the COG exists. */
export function useCogMetadata(datasetId: number | undefined) {
  return useQuery({
    queryKey: ["cog-metadata", datasetId],
    queryFn: async () => {
      const { data, error } = await supabase.from("v2_cogs").select("dataset_id, cog_info").eq("dataset_id", datasetId!).maybeSingle();
      if (error) throw error;
      return (data as CogMetadata | null) ?? null;
    },
    enabled: !!datasetId,
  });
}
