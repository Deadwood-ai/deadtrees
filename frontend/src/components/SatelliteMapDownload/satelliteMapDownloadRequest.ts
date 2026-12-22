import { supabase } from "../../hooks/useSupabase";
import { SATELLITE_MAP_DOWNLOAD } from "../../data/satelliteMapVersions";

export interface SatelliteMapDownloadRequest {
  name: string;
  affiliation: string;
  intendedUse: string;
}

const TABLE = "satellite_product_download_requests";

// Matches the check constraint on intended_use.
export const MIN_PLANNED_USE_LENGTH = 50;

/** Whether the signed-in user already filled in the form for this version. */
export const hasSubmittedDownloadRequest = async () => {
  const { count, error } = await supabase
    .from(TABLE)
    .select("id", { count: "exact", head: true })
    .eq("product_version", SATELLITE_MAP_DOWNLOAD.version);
  if (error) throw error;
  return (count ?? 0) > 0;
};

// The user comes from the session: the database sets user_id itself.
export const submitDownloadRequest = async (
  request: SatelliteMapDownloadRequest,
) => {
  const { error } = await supabase.from(TABLE).insert({
    name: request.name.trim(),
    affiliation: request.affiliation.trim(),
    intended_use: request.intendedUse.trim(),
    product_version: SATELLITE_MAP_DOWNLOAD.version,
  });
  if (error) throw error;
};
