import { useQuery } from "@tanstack/react-query";
import { useAuth } from "./useAuthProvider";
import { supabase } from "./useSupabase";

export interface QueueInfo {
  dataset_id: number;
  current_position: number | null;
}

export type QueueInfoByDatasetId = Record<number, QueueInfo>;

/** Queue positions of the caller's own datasets. A change in datasetIds fetches them again at once. */
export function useQueuePositions(datasetIds: number[] | undefined) {
  const { user } = useAuth();
  const userId = user?.id;

  return useQuery<QueueInfoByDatasetId>({
    queryKey: ["queue-positions", userId, Array.isArray(datasetIds) ? [...new Set(datasetIds)].sort((a, b) => a - b) : []],
    enabled: !!userId && !!datasetIds && datasetIds.length > 0,
    queryFn: async ({ signal }) => {
      // Few of an account's datasets wait at a time, so the database picks them by owner.
      // The queue's own user_id is whoever asked for the run, not the owner.
      const { data, error } = await supabase
        .from("v2_queue_positions")
        .select("dataset_id,current_position,v2_datasets!inner()")
        .eq("v2_datasets.user_id", userId!)
        .order("current_position")
        .abortSignal(signal)
        .retry(false);
      if (error) throw error;

      const byId: QueueInfoByDatasetId = {};
      for (const row of data as unknown as QueueInfo[]) byId[row.dataset_id] = row;
      return byId;
    },
    // React Query owns retries; avoid nesting the SDK retry loop inside it.
    retry: 1,
    staleTime: 15 * 1000,
    gcTime: 60 * 1000,
    refetchInterval: 15 * 1000,
  });
}
