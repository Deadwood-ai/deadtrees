import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAP_MODEL_VERSION,
  MAP_MODEL_VERSIONS,
} from "../utils/getDeadwoodCOGUrl";
import {
  LATEST_SATELLITE_MAP_VERSION,
  SATELLITE_MAP_DOWNLOAD,
  SATELLITE_MAP_VERSIONS,
} from "./satelliteMapVersions";

describe("satellite map versions", () => {
  it("has release notes for every version the map can show", () => {
    expect(
      SATELLITE_MAP_VERSIONS.map((entry) => entry.version).sort(),
    ).toEqual([...MAP_MODEL_VERSIONS].sort());
  });

  it("shows and offers the latest version by default", () => {
    expect(LATEST_SATELLITE_MAP_VERSION.version).toBe(DEFAULT_MAP_MODEL_VERSION);
    expect(SATELLITE_MAP_DOWNLOAD.version).toBe(DEFAULT_MAP_MODEL_VERSION);
    expect(SATELLITE_MAP_DOWNLOAD.readmeUrl).toContain(
      `${DEFAULT_MAP_MODEL_VERSION}_europe_composite`,
    );
  });

  it("lists changes and known issues for every version", () => {
    for (const entry of SATELLITE_MAP_VERSIONS) {
      expect(entry.changes.length).toBeGreaterThan(0);
      expect(entry.knownIssues.length).toBeGreaterThan(0);
    }
  });

  it("links both layers for every map year, newest first", () => {
    const { years, inferenceDayOfYear } = SATELLITE_MAP_DOWNLOAD;
    expect(years.map((entry) => entry.year)).toEqual([
      2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017,
    ]);
    expect(years[0].treeCover.url).toMatch(/\/tree_cover_2025\.tif$/);
    expect(years[0].deadwood.url).toMatch(
      /\/standing_deadwood_cover_2025\.tif$/,
    );
    expect(inferenceDayOfYear.url).toMatch(/\/inference_day_of_year\.tif$/);
  });
});
