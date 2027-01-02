// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import Feature from "ol/Feature";
import Polygon from "ol/geom/Polygon";
import VectorSource from "ol/source/Vector";
import type { Map as OLMap } from "ol";

const { state } = vi.hoisted(() => ({
  state: {
    loaded: { data: undefined as unknown, dataUpdatedAt: 0 },
    overlay: null as unknown,
    hasForestCover: false,
  },
}));

vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn() }));
vi.mock("antd", () => ({ message: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("../utils/analytics", () => ({ trackAppEvent: vi.fn() }));
vi.mock("./useDatasetLabelTypes", () => ({
  useDatasetLabelTypes: () => ({ deadwood: { data: { id: 1 } }, forestCover: { data: state.hasForestCover ? { id: 2 } : null } }),
}));
vi.mock("./useAISegmentation", () => ({
  default: () => ({ disable: vi.fn(), enable: vi.fn(), isActive: false, isProcessing: false }),
}));
vi.mock("./usePolygonEditor", () => ({
  default: () => ({
    startEditing: vi.fn(),
    stopEditing: vi.fn(),
    saveHistorySnapshot: vi.fn(),
    resetHistory: vi.fn(),
    clearAll: () => (state.overlay as { getSource: () => VectorSource } | null)?.getSource().clear(),
    selection: [],
    getOverlayLayer: () => state.overlay,
    canUndo: false,
  }),
}));
vi.mock("./useSaveCorrections", () => ({
  usePredictionLabel: () => ({ data: { id: 7 } }),
  useLoadGeometriesForEditing: () => state.loaded,
  useSaveCorrections: () => ({ mutateAsync: vi.fn() }),
  buildSavePayload: () => ({ deletions: [], additions: [] }),
}));

import { useDatasetEditing } from "./useDatasetEditing";

function polygon(id: number) {
  const feature = new Feature(new Polygon([[[0, 0], [1, 0], [1, 1], [0, 0]]]));
  feature.set("geometry_id", id);
  feature.set("updated_at", "2026-12-09T19:00:00+00:00");
  return feature;
}

function setup() {
  const source = new VectorSource();
  state.overlay = { getSource: () => source };
  const user = { id: "labeler" } as never;
  const hook = renderHook(() => useDatasetEditing({ datasetId: 5430, user }));
  act(() => hook.result.current.handleMapReady({} as OLMap));
  return { hook, source };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  state.loaded = { data: undefined, dataUpdatedAt: 0 };
  state.hasForestCover = false;
});

describe("useDatasetEditing", () => {
  it("does not edit polygons that were loaded before the editing session started", () => {
    vi.useFakeTimers({ now: new Date("2026-12-09T19:44:13Z") });
    // The cache still holds polygon 1, which the save three seconds earlier deleted.
    state.loaded = { data: [polygon(1), polygon(2)], dataUpdatedAt: Date.parse("2026-12-09T19:18:05Z") };
    const { hook, source } = setup();

    act(() => hook.result.current.handleStartEditing("deadwood"));
    expect(source.getFeatures()).toHaveLength(0);

    // The refetch after the save arrives: only polygon 2 is left.
    state.loaded = { data: [polygon(2)], dataUpdatedAt: Date.now() };
    hook.rerender();
    expect(source.getFeatures().map((f) => f.get("geometry_id"))).toEqual([2]);
  });

  it("keeps polygons drawn while the fresh list was still loading", () => {
    vi.useFakeTimers({ now: new Date("2026-12-09T19:44:13Z") });
    state.loaded = { data: [polygon(1)], dataUpdatedAt: Date.parse("2026-12-09T19:18:05Z") };
    const { hook, source } = setup();

    act(() => hook.result.current.handleStartEditing("deadwood"));
    const drawn = new Feature(new Polygon([[[2, 2], [3, 2], [3, 3], [2, 2]]]));
    drawn.set("is_new", true);
    source.addFeature(drawn);

    state.loaded = { data: [polygon(2)], dataUpdatedAt: Date.now() };
    hook.rerender();
    expect(source.getFeatures()).toContain(drawn);
    // The loaded list plus the drawn polygon; the order on the source does not matter.
    expect(source.getFeatures().map((f) => f.get("geometry_id") ?? "drawn")).toEqual(expect.arrayContaining([2, "drawn"]));
    expect(source.getFeatures()).toHaveLength(2);
  });

  it("loads polygons fetched for this session", () => {
    vi.useFakeTimers({ now: new Date("2026-12-09T19:18:04Z") });
    const { hook, source } = setup();

    act(() => hook.result.current.handleStartEditing("deadwood"));
    state.loaded = { data: [polygon(1), polygon(2)], dataUpdatedAt: Date.now() };
    hook.rerender();
    expect(source.getFeatures()).toHaveLength(2);
  });

  it("after a layer switch, edits only the other layer's list fetched after the switch", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-09T19:18:04Z") });
    state.hasForestCover = true;
    const { hook, source } = setup();
    act(() => hook.result.current.handleStartEditing("deadwood"));
    state.loaded = { data: [polygon(1)], dataUpdatedAt: Date.now() };
    hook.rerender();
    expect(source.getFeatures()).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-09T19:30:00Z"));
    // Tree cover was cached earlier in the session; that list must not be edited.
    state.loaded = { data: [polygon(5)], dataUpdatedAt: Date.parse("2026-12-09T19:20:00Z") };
    await act(() => hook.result.current.switchLayer("forest_cover"));
    expect(hook.result.current.editingLayerType).toBe("forest_cover");
    expect(source.getFeatures()).toHaveLength(0);

    state.loaded = { data: [polygon(6)], dataUpdatedAt: Date.now() };
    hook.rerender();
    expect(source.getFeatures().map((f) => f.get("geometry_id"))).toEqual([6]);
  });
});
