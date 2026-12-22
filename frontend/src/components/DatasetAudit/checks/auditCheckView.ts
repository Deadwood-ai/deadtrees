import type { IAuditCheckEvidence, ICheckImage } from "../../../types/auditChecks";
import { AUDIT_SECTIONS, type AuditSectionId } from "../../../utils/auditChecks";

/** What the reviewer looks at: the open section and, where it shows crops, the selected one: an
 * evaluation gate's view, or a prediction step's tile (whose panel opens on the map). Which
 * model's prediction a step shows is useShownPredictions'. */
export interface IAuditCheckView {
	section: AuditSectionId | null;
	cropId: number | null;
	/** the classifier tile selected (IPatchQualityTile.id), the same in every scoring of the dataset */
	tile: string | null;
}

export const INITIAL_CHECK_VIEW: IAuditCheckView = { section: null, cropId: null, tile: null };

/** The picture of what the evaluation gate saw: the selected view's, else the dataset overview. */
export function gateViewImage(evidence: IAuditCheckEvidence | undefined, cropId: number | null): ICheckImage | null {
	const images = evidence?.images ?? [];
	return images.find((i) => (cropId !== null ? i.tile_id === cropId && i.kind === "raw" : i.kind === "overview")) ?? null;
}

/** The audit's steps in order. */
export const STEP_ORDER: AuditSectionId[] = AUDIT_SECTIONS.map((s) => s.id);

/** Opens a step, or past the last one closes the steps and shows the review line at the top. */
export function openStep(setView: (patch: Partial<IAuditCheckView>) => void, id: AuditSectionId | null) {
	setView({ ...INITIAL_CHECK_VIEW, section: id });
	if (id === null) document.querySelector('[data-testid="audit-review-required"]')?.scrollIntoView({ behavior: "smooth", block: "start" });
}

/** The step after `current`, or null after the last one. The audit goes through every step
 * in order, the ones without a check too: they are answered by hand. */
export function nextStep(order: AuditSectionId[], current: AuditSectionId): AuditSectionId | null {
	return order[order.indexOf(current) + 1] ?? null;
}

/** The step before `current`, or null at the first one. */
export function previousStep(order: AuditSectionId[], current: AuditSectionId): AuditSectionId | null {
	return order[order.indexOf(current) - 1] ?? null;
}
