import { describe, expect, it } from "vitest";
import type { IGateOutput } from "../types/auditChecks";
import { AUDIT_SECTIONS, evaluationAnswerText, gateText, stepCrop } from "./auditChecks";

const NO_ISSUES = { cog_issue: false, thumbnail_issue: false };

describe("the dataset evaluation in words", () => {
  it("says what a person decided", () => {
    expect(evaluationAnswerText({ decision: "keep", exclude_reason: null, ...NO_ISSUES })).toBe("OK");
    expect(evaluationAnswerText({ decision: "keep", exclude_reason: null, cog_issue: true, thumbnail_issue: true })).toBe("OK (COG issue, thumbnail issue)");
    expect(evaluationAnswerText({ decision: "exclude", exclude_reason: "blurry", ...NO_ISSUES })).toBe("Exclude (blurry)");
    expect(evaluationAnswerText({ decision: "exclude", exclude_reason: null, ...NO_ISSUES })).toBe("Exclude");
  });

  it("says what the evaluation gate said", () => {
    const gate: IGateOutput = { status: "keep", why: "below_threshold", score: 0.2134, threshold: 0.41509, target: 90, model_version: "m", scored_at: "2026-12-08T10:00:00Z" };
    expect(gateText(gate)).toBe("Keep: score 0.21, threshold 0.42 (90 % target)");
    expect(gateText({ ...gate, status: "review", why: "at_or_above_threshold", score: 0.6 })).toBe("Review: score 0.60, threshold 0.42 (90 % target)");
    expect(gateText({ ...gate, status: "review", why: "empty", score: null })).toBe("Review: the image holds no valid data");
    expect(gateText({ ...gate, status: "review", why: "other_ortho" })).toBe("Review: the gate scored an earlier orthophoto");
  });
});

describe("tiles", () => {
  it("steps through the tiles and wraps around", () => {
    const tiles = [{ id: 2 }, { id: 9 }, { id: 5 }];
    expect(stepCrop(tiles, null, 1)).toBe(2);
    expect(stepCrop(tiles, null, -1)).toBe(5);
    expect(stepCrop(tiles, 9, 1)).toBe(5);
    expect(stepCrop(tiles, 5, 1)).toBe(2);
    expect(stepCrop(tiles, 2, -1)).toBe(5);
    expect(stepCrop([], null, 1)).toBeNull();
    // the classifier's tiles are keyed by their window
    expect(stepCrop([{ id: "0,0" }, { id: "512,0" }], "512,0", 1)).toBe("0,0");
  });
});

describe("section definitions", () => {
  it("goes through the seven steps in order, each review item answered by its own step", () => {
    expect(AUDIT_SECTIONS.map((s) => s.id)).toEqual(["evaluation", "aoi", "georef", "date", "phenology", "forest", "deadwood"]);
    expect(AUDIT_SECTIONS.map((s) => s.reviewItem).filter(Boolean)).toEqual(["evaluation", "aoi", "georef", "date"]);
    expect(AUDIT_SECTIONS.filter((s) => s.layer).map((s) => s.layer)).toEqual(["forest_cover", "deadwood"]);
    // the prediction steps show the classifier's tiles on the map
    expect(AUDIT_SECTIONS.filter((s) => s.layer).map((s) => s.map?.kind)).toEqual(["tiles", "tiles"]);
  });
});
