import type { AuditVerdict, ITileJudgement, ITileReview, PredictionLayer, ProblemTag, TileReviewInput } from "../types/auditChecks";
import { LAYER_MODES, cropFindings } from "./tileFindings";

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

/** The reviewer's starting point on a tile's layer: the check's call (the deciding model's
 * verdict) with the error types a model saw ticked yes (none on an ok call). Without a call:
 * major where a model said major, minor where one saw a problem, else ok. */
export function suggestedLayer(judgements: ITileJudgement[], tileId: number, layer: PredictionLayer, call: AuditVerdict | null): ILayerDraft {
	if (call === "ambiguous") return withVerdict({ verdict: call, problems: {}, note: "" }, call, layer);
	if (call === "ok") return { verdict: call, problems: {}, note: "" };
	const findings = cropFindings(judgements, tileId, layer, null);
	const seen = new Set(findings.flatMap((f) => f.issues.map((i) => i.key)));
	const problems: ILayerDraft["problems"] = {};
	for (const mode of LAYER_MODES[layer]) if (seen.has(mode)) problems[mode] = "yes";
	if (call === "minor" || call === "major") return { verdict: call, problems, note: "" };
	const verdict: AuditVerdict = findings.some((f) => f.verdict === "major") ? "major" : Object.keys(problems).length ? "minor" : "ok";
	return { verdict, problems, note: "" };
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
