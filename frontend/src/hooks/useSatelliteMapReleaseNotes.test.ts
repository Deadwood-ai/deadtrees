import { describe, expect, it, vi } from "vitest";

vi.mock("./useSupabase", () => ({ supabase: {} }));

import {
  DEFAULT_RELEASE_NOTES,
  mergeReleaseNotes,
} from "./useSatelliteMapReleaseNotes";

describe("satellite map release notes", () => {
  it("shows the shipped text when nothing was saved", () => {
    expect(mergeReleaseNotes(null)).toEqual(DEFAULT_RELEASE_NOTES);
  });

  it("replaces the wording of saved versions only", () => {
    const notes = mergeReleaseNotes({
      intro: "Edited intro",
      versions: [
        { version: "v1", released: "Spring 2026", changes: ["Edited"], knownIssues: [] },
        { version: "v9", released: "Never", changes: [], knownIssues: [] },
      ],
    });

    expect(notes.intro).toBe("Edited intro");
    expect(notes.versions.map((v) => v.version)).toEqual(
      DEFAULT_RELEASE_NOTES.versions.map((v) => v.version),
    );
    const v1 = notes.versions.find((v) => v.version === "v1");
    expect(v1).toEqual({
      version: "v1",
      released: "Spring 2026",
      changes: ["Edited"],
      knownIssues: [],
    });
    expect(notes.versions[0]).toEqual(DEFAULT_RELEASE_NOTES.versions[0]);
  });

  it("ignores malformed saved fields", () => {
    const notes = mergeReleaseNotes({
      intro: 3,
      versions: [{ version: "v1", released: null, changes: "not a list" }],
    });
    expect(notes).toEqual(DEFAULT_RELEASE_NOTES);
  });
});
