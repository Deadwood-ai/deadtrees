import type { AuditVerdict, ITileReview, PredictionLayer, ProblemTag, TileReviewInput } from "../types/auditChecks";

/** The failure modes a reviewer answers on a tile (the benchmark labels' vocabulary), in words. */
export const MODE_LABELS: Record<string, string> = {
	m1_dead_missed: "Dead trees missed",
	m2_dw_on_live_vegetation: "Deadwood on live trees",
	m3_dw_on_non_vegetation: "Deadwood on bare ground",
	m4_dw_on_lying_wood: "Lying wood marked as deadwood",
	m7_dw_artifact: "Broken or cut-off prediction",
	m10_dw_branches_partial: "Dead branches not fully labeled",
	m5_fc_trees_missed: "Trees missed",
	m6_fc_on_non_trees: "Tree cover on non-trees",
	m7_fc_artifact: "Broken or cut-off prediction",
	m9_fc_gaps_filled: "Gaps between crowns not identified",
	m11_fc_trees_partial: "Parts of trees not labeled",
};

/** The failure modes a reviewer answers per prediction layer. */
export const LAYER_MODES: Record<PredictionLayer, readonly string[]> = {
	deadwood: ["m1_dead_missed", "m2_dw_on_live_vegetation", "m3_dw_on_non_vegetation", "m4_dw_on_lying_wood", "m7_dw_artifact", "m10_dw_branches_partial"],
	forest_cover: ["m5_fc_trees_missed", "m6_fc_on_non_trees", "m9_fc_gaps_filled", "m7_fc_artifact", "m11_fc_trees_partial"],
};

/** A reviewer's answer to one error type on a tile. Left unanswered, it is saved as no. */
export type ProblemAnswer = "yes" | "no" | "unsure";

/** A reviewer's answer on one prediction layer of a tile, while they work on it. */
export interface ILayerDraft {
	verdict: AuditVerdict;
	problems: Partial<Record<string, ProblemAnswer>>;
	/** a failure mode the list does not have, in the reviewer's words (the review's note) */
	note: string;
}

/** The keys that toggle the layer's error types, in LAYER_MODES order. */
export const MODE_KEYS = ["a", "s", "d", "f", "g", "h"] as const;

/** The reviewer's starting point on a tile's layer: the classifier's verdict, else ok. The
 * classifier names no failure mode, so a minor or major start still needs one. */
export function suggestedLayer(call: AuditVerdict | null, layer: PredictionLayer): ILayerDraft {
	const start: ILayerDraft = { verdict: "ok", problems: {}, note: "" };
	return call ? withVerdict(start, call, layer) : start;
}

/** A saved review back as a draft: its tags yes or unsure (all unsure on an ambiguous tile). */
export function savedLayer(review: Pick<ITileReview, "verdict" | "problems" | "note">, layer: PredictionLayer): ILayerDraft {
	const note = review.note ?? "";
	if (review.verdict === "ambiguous") return withVerdict({ verdict: "ambiguous", problems: {}, note }, "ambiguous", layer);
	const problems: ILayerDraft["problems"] = {};
	for (const [mode, tag] of Object.entries(review.problems ?? {})) problems[mode] = tag === true ? "yes" : "unsure";
	return { verdict: review.verdict, problems, note };
}

/** What a draft stores on the layer: its verdict, the error types seen (true) or unsure, and the
 * failure mode in the reviewer's words. */
export function draftReview(draft: ILayerDraft, layer: PredictionLayer): Pick<TileReviewInput, "verdict" | "problems" | "note"> {
	const problems: Record<string, ProblemTag> = {};
	for (const mode of LAYER_MODES[layer]) {
		if (draft.problems[mode] === "yes") problems[mode] = true;
		if (draft.problems[mode] === "unsure") problems[mode] = "unsure";
	}
	return { verdict: draft.verdict, problems, note: draft.note.trim() || null };
}

/** A minor or major answer says what is wrong: an error type on yes, or one in the reviewer's words. */
export function needsFailureMode(draft: ILayerDraft): boolean {
	if (draft.verdict !== "minor" && draft.verdict !== "major") return false;
	return !Object.values(draft.problems).includes("yes") && !draft.note.trim();
}

/** A layer draft after the reviewer answers one error type: a yes on an ok tile makes it minor.
 * On an ambiguous tile no one can tell, so only "?" is an answer. */
export function withProblem(draft: ILayerDraft, mode: string, answer: ProblemAnswer): ILayerDraft {
	if (draft.verdict === "ambiguous" && answer !== "unsure") return draft;
	const problems = { ...draft.problems, [mode]: answer };
	return { ...draft, verdict: answer === "yes" && draft.verdict === "ok" ? "minor" : draft.verdict, problems };
}

/** A layer draft after the reviewer gives its verdict: ok means none of the error types is there
 * (the listed ones go to no, the one in the reviewer's words goes),
 * ambiguous that no one can tell whether any is ("?" on every one). */
export function withVerdict(draft: ILayerDraft, verdict: AuditVerdict, layer: PredictionLayer): ILayerDraft {
	if (verdict === "ambiguous") return { ...draft, verdict, problems: Object.fromEntries(LAYER_MODES[layer].map((mode) => [mode, "unsure"])) };
	if (verdict !== "ok") return { ...draft, verdict };
	const problems = Object.fromEntries(Object.entries(draft.problems).map(([mode, a]) => [mode, a === "yes" ? "no" : a]));
	return { verdict, problems, note: "" };
}

/** A mode key: the error type goes to yes, or from yes back to no. */
export function toggledProblem(draft: ILayerDraft, mode: string): ILayerDraft {
	return withProblem(draft, mode, draft.problems[mode] === "yes" ? "no" : "yes");
}

/** The failure mode in the reviewer's words: like a yes, it makes an ok tile minor. */
export function withNote(draft: ILayerDraft, note: string): ILayerDraft {
	if (draft.verdict === "ambiguous") return draft;
	return { ...draft, note, verdict: note.trim() && draft.verdict === "ok" ? "minor" : draft.verdict };
}
