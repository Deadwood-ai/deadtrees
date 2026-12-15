import { describe, expect, it } from "vitest";
import { draftReview, needsFailureMode, savedLayer, suggestedLayer, toggledProblem, withNote, withProblem, withVerdict, type ILayerDraft } from "./cropAnswers";

describe("draftReview: what a tile review stores", () => {
	it("keeps the verdict and tags the problems you saw true, the unsure ones unsure", () => {
		const review = draftReview({ verdict: "minor", problems: { m1_dead_missed: "yes", m4_dw_on_lying_wood: "unsure", m2_dw_on_live_vegetation: "no" }, note: " " }, "deadwood");
		expect(review).toEqual({ verdict: "minor", problems: { m1_dead_missed: true, m4_dw_on_lying_wood: "unsure" }, note: null });
	});

	it("leaves out problems of the other layer", () => {
		expect(draftReview({ verdict: "ok", problems: { m5_fc_trees_missed: "yes" }, note: "" }, "deadwood").problems).toEqual({});
	});
});

describe("suggestedLayer", () => {
	it("starts from the classifier's verdict, with no failure mode ticked", () => {
		expect(suggestedLayer("major", "deadwood")).toEqual({ verdict: "major", problems: {}, note: "" });
		expect(suggestedLayer("ok", "deadwood")).toEqual({ verdict: "ok", problems: {}, note: "" });
		// the classifier names no failure mode: a major start still needs one
		expect(needsFailureMode(suggestedLayer("major", "deadwood"))).toBe(true);
		// ambiguous: no one can tell, so every failure mode is unsure
		expect(suggestedLayer("ambiguous", "forest_cover").problems).toEqual({ m5_fc_trees_missed: "unsure", m6_fc_on_non_trees: "unsure", m9_fc_gaps_filled: "unsure", m7_fc_artifact: "unsure", m11_fc_trees_partial: "unsure" });
	});

	it("starts ok without a verdict (a blind benchmark label)", () => {
		expect(suggestedLayer(null, "deadwood")).toEqual({ verdict: "ok", problems: {}, note: "" });
	});
});

describe("editing a layer answer", () => {
	it("reads a saved review back", () => {
		expect(savedLayer({ verdict: "major", problems: { m1_dead_missed: true, m7_dw_artifact: "unsure" }, note: "shadows" }, "deadwood")).toEqual({
			verdict: "major",
			problems: { m1_dead_missed: "yes", m7_dw_artifact: "unsure" },
			note: "shadows",
		});
	});

	it("makes an ok tile minor when you see a problem, and ok clears the problems you saw", () => {
		const minor = withProblem({ verdict: "ok", problems: {}, note: "" }, "m1_dead_missed", "yes");
		expect(minor).toEqual({ verdict: "minor", problems: { m1_dead_missed: "yes" }, note: "" });
		expect(withVerdict({ ...minor, problems: { m1_dead_missed: "yes", m7_dw_artifact: "unsure" }, note: "shadows" }, "ok", "deadwood")).toEqual({
			verdict: "ok",
			problems: { m1_dead_missed: "no", m7_dw_artifact: "unsure" },
			note: "",
		});
	});

	it("puts every error type to unsure on an ambiguous tile and keeps yes or no off it", () => {
		const ambiguous = withVerdict({ verdict: "minor", problems: { m1_dead_missed: "yes" }, note: "" }, "ambiguous", "deadwood");
		expect(ambiguous.verdict).toBe("ambiguous");
		expect(Object.values(ambiguous.problems).every((a) => a === "unsure")).toBe(true);
		expect(Object.keys(ambiguous.problems)).toContain("m1_dead_missed");
		expect(withProblem(ambiguous, "m1_dead_missed", "yes")).toBe(ambiguous);
		expect(withProblem(ambiguous, "m1_dead_missed", "unsure").problems.m1_dead_missed).toBe("unsure");
	});
});

describe("a failure mode on minor and major", () => {
	const draft = (over: Partial<ILayerDraft>): ILayerDraft => ({ verdict: "ok", problems: {}, note: "", ...over });

	it("needs a listed error type on yes or one in your words", () => {
		expect(needsFailureMode(draft({ verdict: "minor" }))).toBe(true);
		expect(needsFailureMode(draft({ verdict: "major", problems: { m1_dead_missed: "unsure" } }))).toBe(true);
		expect(needsFailureMode(draft({ verdict: "major", note: "  " }))).toBe(true);
		expect(needsFailureMode(draft({ verdict: "major", problems: { m1_dead_missed: "yes" } }))).toBe(false);
		expect(needsFailureMode(draft({ verdict: "minor", note: "crown shadows marked dead" }))).toBe(false);
		expect(needsFailureMode(draft({ verdict: "ok" }))).toBe(false);
		expect(needsFailureMode(draft({ verdict: "ambiguous" }))).toBe(false);
	});

	it("a mode key turns an error type yes, and yes back to no", () => {
		const yes = toggledProblem(draft({}), "m1_dead_missed");
		expect(yes).toEqual(draft({ verdict: "minor", problems: { m1_dead_missed: "yes" } }));
		expect(toggledProblem(yes, "m1_dead_missed").problems.m1_dead_missed).toBe("no");
		expect(toggledProblem(draft({ problems: { m1_dead_missed: "unsure" } }), "m1_dead_missed").problems.m1_dead_missed).toBe("yes");
	});

	it("your words make an ok tile minor, and stay off an ambiguous one", () => {
		expect(withNote(draft({}), "shadows")).toEqual(draft({ verdict: "minor", note: "shadows" }));
		expect(withNote(draft({ verdict: "major" }), "")).toEqual(draft({ verdict: "major" }));
		const ambiguous = draft({ verdict: "ambiguous" });
		expect(withNote(ambiguous, "shadows")).toBe(ambiguous);
	});
});
