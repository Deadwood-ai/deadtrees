import { Settings } from "../config";
import { readError } from "./datasetAccess";
import { fetchSignedFilesGrant } from "./signedFiles";
import type { ISignedFilesGrant } from "../utils/signedFilesGrant";

/** Signed links to the internal disturbance benchmark files for the signed-in core team. */
export const fetchBenchmarkFiles = () => fetchSignedFilesGrant("/disturbance-benchmark/access");

/** A refused reviewer password (wrong, replaced or revoked), as opposed to a network or server error. */
export class ReviewerPasswordRefused extends Error {}

/** The same signed links for reviewers outside the core team, with the shared reviewer password. */
export async function fetchReviewerBenchmarkFiles(password: string): Promise<ISignedFilesGrant> {
  const response = await fetch(`${Settings.API_URL}/disturbance-benchmark/reviewer-access`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (response.status === 401) throw new ReviewerPasswordRefused("That password isn’t valid.");
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { files_url: string; expires_at: number };
  return { filesUrl: `${Settings.API_URL}${body.files_url}`, expiresAt: body.expires_at };
}
