import { Settings } from "../config";
import { supabase } from "../hooks/useSupabase";
import type { ISignedFilesGrant } from "../utils/signedFilesGrant";
import { readError } from "./datasetAccess";

/** A grant route's answer as the API sends it: links relative to the API, the expiry in Unix seconds. */
export interface IGrantBody {
  files_url: string;
  expires_at: number;
}

/** POST a grant route, e.g. "/audit/images/access", as the signed-in user and read its answer. */
export async function requestGrant<T extends IGrantBody>(accessPath: string): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const response = await fetch(`${Settings.API_URL}${accessPath}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${data?.session?.access_token ?? ""}` },
  });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as T;
}

/** Ask the API for a signed link prefix; `accessPath` is the grant route, e.g. "/disturbance-benchmark/access". */
export async function fetchSignedFilesGrant(accessPath: string): Promise<ISignedFilesGrant> {
  const body = await requestGrant(accessPath);
  return { filesUrl: `${Settings.API_URL}${body.files_url}`, expiresAt: body.expires_at };
}
