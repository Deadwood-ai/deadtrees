import { describe, expect, it } from "vitest";
import Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import Polygon from "ol/geom/Polygon";
import { featuresInBox } from "./boxSelect";

const polygon = (coords: number[][]) => new Feature<Geometry>(new Polygon([[...coords, coords[0]]]));
const square = (x: number, y: number, size: number) =>
  polygon([[x, y], [x + size, y], [x + size, y + size], [x, y + size]]);

describe("featuresInBox", () => {
  it("selects polygons inside the box and polygons it only partly covers", () => {
    const inside = square(2, 2, 2);
    const partly = square(8, 8, 5);
    const outside = square(20, 20, 2);
    expect(featuresInBox([inside, partly, outside], [0, 0, 10, 10])).toEqual([inside, partly]);
  });

  it("skips a polygon whose bounding box overlaps but whose shape does not", () => {
    // A thin L: its extent covers the box corner, its shape stays outside it.
    const lShape = polygon([[0, 20], [20, 20], [20, 0], [19, 0], [19, 19], [0, 19]]);
    expect(featuresInBox([lShape], [0, 0, 10, 10])).toEqual([]);
  });

  it("skips editor helper features such as the AI box", () => {
    const helper = square(1, 1, 2);
    helper.set("dt_role", "bbox");
    expect(featuresInBox([helper], [0, 0, 10, 10])).toEqual([]);
  });
});
