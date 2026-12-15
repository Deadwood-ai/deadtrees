import { Settings } from "../config";
import { supabase } from "../hooks/useSupabase";
import type { IAuditImage } from "../types/auditChecks";
import type { ISignedFilesGrant } from "../utils/signedFilesGrant";
import { readError } from "./datasetAccess";
import { requestGrant, type IGrantBody } from "./signedFiles";

/** Signed links to the audit's pictures; auditors only. */
export interface IAuditImageGrant extends ISignedFilesGrant {
  /** Absolute prefix of the tile pictures the API renders on the fly (IRenderedImage.render_path below it). */
  renderUrl: string;
}

/** The grant for the stored audit images and the on-the-fly tile renders; renewed like any signed link. */
export async function fetchAuditImages(): Promise<IAuditImageGrant> {
  const body = await requestGrant<IGrantBody & { render_url: string }>("/audit/images/access");
  return { filesUrl: `${Settings.API_URL}${body.files_url}`, renderUrl: `${Settings.API_URL}${body.render_url}`, expiresAt: body.expires_at };
}

/** The link of one picture: a stored one (storage_path relative to the data directory, starting
 * with audit/) or one the API renders. */
export function auditImageUrl(grant: IAuditImageGrant, image: { storage_path: string } | { render_path: string }): string {
  if ("render_path" in image) return `${grant.renderUrl}/${image.render_path}`;
  return `${grant.filesUrl}/${image.storage_path.replace(/^audit\//, "")}`;
}

/** Stores the pictures of a tile joining a benchmark (operators): its raw crop and, per prediction
 * label the reviewer looked at, the overlay and a lossless mask. Pictures stored before stay as
 * they are. Resolves with the tile's stored pictures. */
export async function freezeTile(tile: { dataset_id: number; tile_id: number; label_ids: number[] }): Promise<IAuditImage[]> {
  const { data } = await supabase.auth.getSession();
  const response = await fetch(`${Settings.API_URL}/audit/tiles/freeze`, {
    method: "POST",
    headers: { Authorization: `Bearer ${data?.session?.access_token ?? ""}`, "Content-Type": "application/json" },
    body: JSON.stringify(tile),
  });
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { images: Omit<IAuditImage, "run_id" | "dataset_id">[] };
  return body.images.map((image) => ({ ...image, run_id: null, dataset_id: tile.dataset_id }));
}
