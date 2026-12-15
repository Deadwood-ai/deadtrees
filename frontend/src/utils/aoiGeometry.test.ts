import { describe, expect, it } from "vitest";

import { MultiPolygon } from "ol/geom";

import { aoiMaskPolygons, withoutEmptyGeometry } from "./aoiGeometry";

describe("withoutEmptyGeometry", () => {
  it("reads an empty predicted AOI as no geometry with no usable area", () => {
    const aoi = withoutEmptyGeometry({ id: 1, geometry: { type: "MultiPolygon", coordinates: [] } });

    expect(aoi).toEqual({ id: 1, geometry: null, noUsableArea: true });
  });

  it("keeps an AOI with polygons", () => {
    const geometry = { type: "MultiPolygon", coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] };

    expect(withoutEmptyGeometry({ id: 2, geometry })).toEqual({ id: 2, geometry, noUsableArea: false });
  });
});

const square = (x: number, y: number, size: number) => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
  [x, y],
];
const frame = square(-1000, -1000, 2000);
const masked = (aoi: number[][][][], point: number[]) =>
  new MultiPolygon(aoiMaskPolygons(aoi, frame)).getPolygons().some((polygon) => polygon.intersectsCoordinate(point));

describe("aoiMaskPolygons", () => {
  it("masks around a solid AOI only", () => {
    const aoi = [[square(0, 0, 100)]];

    expect(aoiMaskPolygons(aoi, frame)).toEqual([[frame, square(0, 0, 100)]]);
    expect(masked(aoi, [50, 50])).toBe(false);
    expect(masked(aoi, [500, 500])).toBe(true);
  });

  it("masks a hole in the AOI, which is outside it", () => {
    const aoi = [[square(0, 0, 100), square(40, 40, 20)]];

    expect(masked(aoi, [50, 50])).toBe(true);
    expect(masked(aoi, [10, 10])).toBe(false);
  });

  it("leaves an AOI part inside another part's hole unmasked", () => {
    const aoi = [[square(0, 0, 100), square(20, 20, 60)], [square(40, 40, 20)]];

    expect(masked(aoi, [25, 25])).toBe(true);
    expect(masked(aoi, [50, 50])).toBe(false);
    expect(masked(aoi, [10, 10])).toBe(false);
    expect(masked(aoi, [500, 500])).toBe(true);
  });

  it("cuts each part only from the innermost hole around it", () => {
    // a part with a hole, an island with its own hole inside it, and an island inside that
    const aoi = [
      [square(0, 0, 100), square(10, 10, 80)],
      [square(20, 20, 60), square(30, 30, 40)],
      [square(45, 45, 10)],
    ];

    expect(aoiMaskPolygons(aoi, frame)).toEqual([
      [frame, square(0, 0, 100)],
      [square(10, 10, 80), square(20, 20, 60)],
      [square(30, 30, 40), square(45, 45, 10)],
    ]);
    expect(masked(aoi, [15, 15])).toBe(true);
    expect(masked(aoi, [25, 25])).toBe(false);
    expect(masked(aoi, [35, 35])).toBe(true);
    expect(masked(aoi, [50, 50])).toBe(false);
  });

  it("masks around each part of a multi-part AOI", () => {
    const aoi = [[square(0, 0, 100)], [square(300, 300, 50)]];

    expect(aoiMaskPolygons(aoi, frame)).toEqual([[frame, square(0, 0, 100), square(300, 300, 50)]]);
  });
});
