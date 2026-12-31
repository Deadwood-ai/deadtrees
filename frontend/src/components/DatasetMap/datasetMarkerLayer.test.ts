import { describe, expect, it, vi } from "vitest";
import Feature from "ol/Feature";
import type OLMap from "ol/Map";
import View from "ol/View";
import Point from "ol/geom/Point";
import type VectorSource from "ol/source/Vector";
import Style from "ol/style/Style";

import { createDatasetMarkerLayer, replaceFeatures, type DatasetMarker } from "./datasetMarkerLayer";

const WORLD = 40075016.68557849;

const marker = (id: number, x: number, y = 0): DatasetMarker =>
  new Feature({ geometry: new Point([x, y]), id, hoverStyle: new Style() });

/** One map unit per pixel, with the view center at pixel [0, 0]. */
const mapAt = (center: [number, number], resolution = 1): OLMap => {
  const view = new View({ center, resolution });
  return {
    getView: () => view,
    getCoordinateFromPixel: ([x, y]: number[]) => [center[0] + x * resolution, center[1] - y * resolution],
    getPixelFromCoordinate: ([x, y]: number[]) => [(x - center[0]) / resolution, (center[1] - y) / resolution],
  } as unknown as OLMap;
};

const markerLayer = (markers: DatasetMarker[]) => {
  const layer = createDatasetMarkerLayer({ radius: 5.75, highlightedRadius: 9.25 });
  layer.setMarkers(markers);
  return layer;
};

describe("dataset marker layer", () => {
  // At a resolution of 100 the zoom is about 10.6, where markers are still shown.
  const map = mapAt([0, 0], 100);

  it("finds a marker on its painted circle and nothing beside it", () => {
    const { markerAt } = markerLayer([marker(1, 0)]);

    expect(markerAt(map, [0, 0])?.get("id")).toBe(1);
    expect(markerAt(map, [4, 0])?.get("id")).toBe(1);
    expect(markerAt(map, [7, 0])).toBeUndefined();
    expect(markerAt(map, [5, 5])).toBeUndefined();
  });

  it("returns the lowest dataset ID of a stack, in whatever order markers arrive", () => {
    const ids = [30, 10, 20];
    for (const order of [ids, [...ids].reverse()]) {
      const { markerAt } = markerLayer(order.map((id) => marker(id, 0)));
      expect(markerAt(map, [0, 0])?.get("id")).toBe(10);
    }
  });

  it("enlarges the target of the highlighted marker only", () => {
    const { markerAt, highlight } = markerLayer([marker(1, 0), marker(2, 5000)]);

    highlight(1);
    expect(markerAt(map, [8, 0])?.get("id")).toBe(1);
    expect(markerAt(map, [58, 0])).toBeUndefined();

    highlight(null);
    expect(markerAt(map, [8, 0])).toBeUndefined();
  });

  it("finds markers in repeated worlds and across the date line", () => {
    const { markerAt } = markerLayer([marker(1, 0), marker(2, WORLD / 2 - 100)]);

    expect(markerAt(mapAt([WORLD, 0], 100), [0, 0])?.get("id")).toBe(1);
    expect(markerAt(mapAt([WORLD / 2 + 100, 0], 100), [0, 0])?.get("id")).toBe(2);
  });

  it("finds no marker at zooms where only footprints are drawn", () => {
    const { markerAt } = markerLayer([marker(1, 0)]);

    expect(markerAt(mapAt([0, 0], 1), [0, 0])).toBeUndefined();
  });

  it("leaves the painted markers alone while the highlight moves", () => {
    const { layers, highlight } = markerLayer([marker(1, 0), marker(2, 5000)]);
    const painted = layers[0].getRevision();

    highlight(1);
    highlight(2);
    highlight(null);

    expect(layers[0].getRevision()).toBe(painted);
  });

  it("drops the highlight of a dataset that is filtered out", () => {
    const { layers, highlight, setMarkers } = markerLayer([marker(1, 0)]);
    setMarkers([]);
    highlight(1);

    expect((layers[1].getSource() as VectorSource).getFeatures()).toEqual([]);
  });
});

describe("replaceFeatures", () => {
  it("does nothing for the same features in another order", () => {
    const layer = markerLayer([]).layers[0];
    const source = layer.getSource() as VectorSource<DatasetMarker>;
    const [a, b] = [marker(1, 0), marker(2, 0)];
    replaceFeatures(source, [a, b]);
    const onChange = vi.fn();
    source.on("change", onChange);

    expect(replaceFeatures(source, [b, a])).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("swaps features for a different set, a refreshed dataset or an empty result", () => {
    const layer = markerLayer([]).layers[0];
    const source = layer.getSource() as VectorSource<DatasetMarker>;
    const [a, b, refreshed] = [marker(1, 0), marker(2, 0), marker(2, 50)];

    for (const next of [[a, b], [a, refreshed], [a], []]) {
      expect(replaceFeatures(source, next)).toBe(true);
      expect(new Set(source.getFeatures())).toEqual(new Set(next));
    }
  });
});
