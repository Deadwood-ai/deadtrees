/** The dataset page's audit rows in words, for data users: the decision, the georeferencing and
 * how many of the 51 m tiles each prediction gets wrong, as the patch classifier sees them. */

import type { IDatasetAuditSummary, ReviewItem } from "../types/auditChecks";
import { GEOREF_CHECK_NO_REFERENCE, GEOREF_LABELS, GEOREF_PASS_M } from "./auditReview";

const metres = (m: number) => `${m < 10 ? m.toFixed(1) : Math.round(m)} m`;

/** A finding waits while a person still has to review its check, and only then: an open
 * evaluation review does not hide the georeferencing. */
export const reviewOpen = (summary: IDatasetAuditSummary, item: ReviewItem) => summary.review_required.includes(item);

/** The georeferencing in words: the check's estimated offset, or a person's answer (passed, not
 * passed) or either's "no reference imagery"; null while there is none to show (not run, or
 * waiting for a person), which the page shows as pending. */
export function georefFinding(summary: IDatasetAuditSummary | null | undefined): string | null {
  if (!summary || reviewOpen(summary, "georef")) return null;
  const offset = summary.georef_offset_m;
  switch (summary.georef_status) {
    case "estimated":
      return offset == null ? "Compared with reference imagery" : `About ${metres(offset)} off`;
    case "passed":
      return `Within ${GEOREF_PASS_M} m`;
    case "not_passed":
      return `More than ${GEOREF_PASS_M} m off`;
    case "no_reference":
      return GEOREF_CHECK_NO_REFERENCE;
    case "unavailable":
      return GEOREF_LABELS.unavailable;
    default:
      return null;
  }
}

/** A prediction's tiles with major and minor errors out of the tiles inside the AOI (ambiguous
 * ones not counted), or null when none were scored. */
export function predictionFinding(total: number | null, major: number | null, minor: number | null): string | null {
  if (!total) return null;
  return `${major ?? 0}/${total} major, ${minor ?? 0} minor`;
}
