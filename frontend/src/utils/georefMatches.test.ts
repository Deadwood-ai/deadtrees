import { describe, expect, it } from "vitest";
import { toLonLat } from "ol/proj";
import type { IGeorefCheck, IGeorefReferenceEvidence } from "../types/georefCheck";
import { fittedTransform, matchShifts } from "./georefMatches";

// 17142's grid (Carinthia, ~0.91 m pixels on the ground)
const GRID = { bounds_3857: [1544754.1, 5915251.4, 1546512.2, 5917105.0] as [number, number, number, number], width: 1328, height: 1400 };
const COS_LAT = Math.cos((46.84 * Math.PI) / 180);

const reference = (overrides: Partial<IGeorefReferenceEvidence>): IGeorefReferenceEvidence => ({
  provider: "esri",
  group: "esri",
  matches: 0,
  inliers: 0,
  inlier_fraction: 0,
  cells: 0,
  support: 0,
  edge_support: 0,
  p50_m: null,
  p90_m: null,
  holdout_p90_m: [],
  vote: null,
  qualified: false,
  decides: false,
  reason: null,
  matrix: null,
  sample_pairs: [],
  ...overrides,
});

const check = (metadata: IGeorefCheck["metadata"]) => ({ metadata }) as IGeorefCheck;

describe("fittedTransform", () => {
  it("turns a pixel shift into ground metres, east and north", () => {
    // 3 px right (east) and 4 px down (south), in grid pixels of ~1.32 Mercator metres
    const px = (GRID.bounds_3857[2] - GRID.bounds_3857[0]) / GRID.width;
    const t = fittedTransform(check({ grid: GRID }), reference({ matrix: [[1, 0, 3], [0, 1, 4]] }))!;

    expect(t.centre.east_m).toBeCloseTo(3 * px * COS_LAT, 1);
    expect(t.centre.north_m).toBeCloseTo(-4 * px * COS_LAT, 1);
    expect(t.scale).toBe(1);
    expect(t.rotation_deg).toBe(0);
    expect(t.lattice).toHaveLength(25);
    expect(t.lattice.every((s) => Math.abs(s.metres - t.centre.metres) < 0.05)).toBe(true);
  });

  it("reads scale and rotation from the matrix", () => {
    const angle = (2 * Math.PI) / 180;
    const t = fittedTransform(check({ grid: GRID }), reference({ matrix: [[1.01 * Math.cos(angle), -1.01 * Math.sin(angle), 0], [1.01 * Math.sin(angle), 1.01 * Math.cos(angle), 0]] }))!;

    expect(t.scale).toBeCloseTo(1.01, 6);
    expect(t.rotation_deg).toBeCloseTo(2, 6);
  });

  it("is null without a fit or without the grid", () => {
    expect(fittedTransform(check({ grid: GRID }), reference({}))).toBeNull();
    expect(fittedTransform(check({}), reference({ matrix: [[1, 0, 0], [0, 1, 0]] }))).toBeNull();
  });
});

describe("matchShifts", () => {
  it("gives each pair its ground shift and flag; pairs without the flag are inliers", () => {
    const [lon, lat] = toLonLat([1545600, 5916200]);
    const [lonEast] = toLonLat([1545600 + 10 / COS_LAT, 5916200]);
    const shifts = matchShifts(reference({ sample_pairs: [[lon, lat, lonEast, lat, 0], [lon, lat, lonEast, lat]] }));

    expect(shifts[0].east_m).toBeCloseTo(10, 1);
    expect(shifts[0].north_m).toBeCloseTo(0, 6);
    expect(shifts.map((s) => s.inlier)).toEqual([false, true]);
  });
});
