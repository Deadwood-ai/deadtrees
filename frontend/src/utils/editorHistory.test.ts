import { afterEach, describe, expect, it, vi } from "vitest";
import Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import Polygon from "ol/geom/Polygon";
import VectorSource from "ol/source/Vector";
import { EditorHistory } from "./editorHistory";

const ring = (x: number, y = 0, size = 10) => [[[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]];

function layer(count: number) {
  const source = new VectorSource<Feature<Geometry>>();
  source.addFeatures(
    Array.from({ length: count }, (_, i) => {
      const feature = new Feature<Geometry>(new Polygon(ring(i * 20)));
      feature.setProperties({ geometry_id: i + 1, updated_at: "2026-12-01", is_new: false, is_modified: false });
      return feature;
    }),
  );
  return source;
}

const byId = (source: VectorSource<Feature<Geometry>>, id: number) =>
  source.getFeatures().find((f) => f.get("geometry_id") === id)!;
const coords = (feature: Feature<Geometry>) => (feature.getGeometry() as Polygon).getCoordinates();
const reshape = (feature: Feature<Geometry>, x: number) => (feature.getGeometry() as Polygon).setCoordinates(ring(x, 5));

afterEach(() => vi.restoreAllMocks());

describe("EditorHistory", () => {
  it("restores every step of a polygon that is reshaped in place again and again", () => {
    const source = layer(2);
    const history = new EditorHistory();
    const shapes = [coords(byId(source, 1))];
    for (let i = 1; i <= 4; i++) {
      history.push(source);
      reshape(byId(source, 1), i * 100);
      shapes.push(coords(byId(source, 1)));
    }
    for (let i = 3; i >= 0; i--) {
      expect(history.undo(source)).toBe(true);
      expect(coords(byId(source, 1))).toEqual(shapes[i]);
      expect(source.getFeatures()).toHaveLength(2);
    }
    expect(history.canUndo).toBe(false);
    expect(history.undo(source)).toBe(false);
  });

  it("keeps earlier steps intact when a restored polygon is reshaped", () => {
    const source = layer(1);
    const history = new EditorHistory();
    history.push(source);
    history.push(source);
    reshape(byId(source, 1), 100);
    history.undo(source);
    reshape(byId(source, 1), 200);
    history.undo(source);
    expect(coords(byId(source, 1))).toEqual(ring(0));
  });

  it("restores the properties the save reads", () => {
    const source = layer(1);
    const history = new EditorHistory();
    history.push(source);
    byId(source, 1).setProperties({ is_modified: true, replaces_geometry_id: 1 });
    history.undo(source);
    expect(byId(source, 1).getProperties()).toMatchObject({ geometry_id: 1, updated_at: "2026-12-01", is_modified: false });
    expect(byId(source, 1).get("replaces_geometry_id")).toBeUndefined();
  });

  it("leaves unchanged polygons in place and replaces changed ones, so a running drag cannot touch them", () => {
    const source = layer(2);
    const [dragged, untouched] = [byId(source, 1), byId(source, 2)];
    const history = new EditorHistory();
    history.push(source);
    reshape(dragged, 100);
    history.undo(source);
    // The drag goes on with the polygon it started on, which is no longer on the layer.
    reshape(dragged, 300);
    dragged.set("is_modified", true);
    expect(byId(source, 2)).toBe(untouched);
    expect(coords(byId(source, 1))).toEqual(ring(0));
    expect(byId(source, 1).get("is_modified")).toBe(false);
  });

  it("leaves AI helper boxes out of a step", () => {
    const source = layer(1);
    const box = new Feature<Geometry>(new Polygon(ring(500)));
    box.set("dt_role", "bbox");
    source.addFeature(box);
    const history = new EditorHistory();
    history.push(source);
    history.undo(source);
    expect(source.getFeatures()).toEqual([byId(source, 1)]);
  });

  it("copies only the polygons an edit changed", () => {
    const source = layer(500);
    const history = new EditorHistory();
    const clone = vi.spyOn(Polygon.prototype, "clone");
    history.push(source);
    expect(clone).toHaveBeenCalledTimes(500);
    clone.mockClear();
    for (let i = 1; i <= 50; i++) {
      reshape(byId(source, i), i * 1000);
      history.push(source);
    }
    expect(clone).toHaveBeenCalledTimes(50);
    clone.mockClear();
    reshape(byId(source, 7), 1);
    history.undo(source);
    expect(clone).toHaveBeenCalledTimes(1);
  });

  it("keeps the last 20 steps", () => {
    const source = layer(1);
    const history = new EditorHistory();
    for (let i = 0; i < 25; i++) history.push(source);
    let undone = 0;
    while (history.undo(source)) undone++;
    expect(undone).toBe(20);
  });
});
