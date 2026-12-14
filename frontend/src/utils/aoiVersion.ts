/** How the audit names an AOI: a model version's ("Model v2"), a person's ("Manual"), or a
 * person's that counts only without a model AOI ("Fallback", public.v2_aoi_fallbacks). */
export const isManualAoi = (source: string | null) => source === "manual" || source === "manual_correction";

export function aoiVersionLabel(aoi: { source: string | null; model_version: string | null; fallback?: boolean }): string {
	if (aoi.source === "ml_prediction") {
		const version = aoi.model_version?.match(/_(v\d+)$/)?.[1];
		return version ? `Model ${version}` : "Model prediction";
	}
	if (aoi.fallback) return "Fallback";
	return isManualAoi(aoi.source) ? "Manual" : (aoi.source ?? "–");
}

const DEFAULT_RULE = "a manual AOI, else the newest model version's, else a fallback AOI";

/** The AOI step's note on the default. */
export const DEFAULT_AOI_NOTE = `Default: ${DEFAULT_RULE}. Choosing one freezes it.`;

/** The hover text of the "frozen" tag. */
export const FROZEN_AOI_HELP = `Frozen: an audit reviewer chose this AOI. It is used for exports and shown to users, and stays when a new model version arrives. Unfreeze returns to the default: ${DEFAULT_RULE}.`;

/** The hover text of the "fallback" tag. */
export const FALLBACK_AOI_HELP =
	"Fallback: a manual AOI drawn without a model AOI to start from, or an unchanged copy of one. It counts only while the dataset has no model AOI.";

/** The Audit Review list's "AOI in use" filter: audit.review_list.aoi_version, or "none" for no AOI. */
export const AOI_VERSION_CHOICES = [
	{ label: "Manual", value: "manual" },
	...["aoi_segmentation_v2", "aoi_segmentation_v1"].map((v) => ({ label: aoiVersionLabel({ source: "ml_prediction", model_version: v }), value: v })),
	{ label: "Fallback", value: "fallback" },
	{ label: "Other prediction", value: "prediction" },
	{ label: "No AOI", value: "none" },
];
