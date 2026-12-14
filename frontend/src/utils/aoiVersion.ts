/** How the audit names an AOI: a model version's ("Model v2") or a person's. */
const PEOPLE: Record<string, string> = {
	manual: "Drawn by hand",
	manual_correction: "Corrected by hand",
};

export function aoiVersionLabel(aoi: { source: string | null; model_version: string | null }): string {
	if (aoi.source === "ml_prediction") {
		const version = aoi.model_version?.match(/_(v\d+)$/)?.[1];
		return version ? `Model ${version}` : "Model prediction";
	}
	return (aoi.source && PEOPLE[aoi.source]) ?? aoi.source ?? "–";
}
