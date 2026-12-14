/** How the audit names an AOI: a model version's ("Model v2") or a person's ("Manual"). */
export const isManualAoi = (source: string | null) => source === "manual" || source === "manual_correction";

export function aoiVersionLabel(aoi: { source: string | null; model_version: string | null }): string {
	if (aoi.source === "ml_prediction") {
		const version = aoi.model_version?.match(/_(v\d+)$/)?.[1];
		return version ? `Model ${version}` : "Model prediction";
	}
	return isManualAoi(aoi.source) ? "Manual" : (aoi.source ?? "–");
}

/** The hover text of the "frozen" tag. */
export const FROZEN_AOI_HELP =
	"Frozen: an audit reviewer chose this AOI. It is used for exports and shown to users, and stays when a new model version arrives. Unfreeze returns to the default: a manual AOI, else the newest model version's.";

/** The Audit Review list's "AOI in use" filter: audit.review_list.aoi_version, or "none" for no AOI. */
export const AOI_VERSION_CHOICES = [
	{ label: "Manual", value: "manual" },
	...["aoi_segmentation_v2", "aoi_segmentation_v1"].map((v) => ({ label: aoiVersionLabel({ source: "ml_prediction", model_version: v }), value: v })),
	{ label: "Other prediction", value: "prediction" },
	{ label: "No AOI", value: "none" },
];
