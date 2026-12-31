// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import Collection from "ol/Collection";
import Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import Polygon from "ol/geom/Polygon";
import { Draw } from "ol/interaction";
import { DrawEvent } from "ol/interaction/Draw";
import OLMap from "ol/Map";

/** The dataset editor on the real polygon editor and the real save payload; only the data is fake. */
const state = vi.hoisted(() => ({
  loaded: { data: undefined as unknown, dataUpdatedAt: 0 },
  save: vi.fn<(params: { deletions: { id: number }[]; additions: unknown[] }) => Promise<object>>(async () => ({ success: true })),
}));

vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn() }));
vi.mock("antd", () => ({ message: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("../utils/analytics", () => ({ trackAppEvent: vi.fn() }));
vi.mock("./useSupabase", () => ({ supabase: {}, clearLocalSupabaseSession: vi.fn() }));
vi.mock("./useAuthProvider", () => ({ useAuth: () => ({}) }));
vi.mock("./useDatasetLabelTypes", () => ({
  useDatasetLabelTypes: () => ({ deadwood: { data: { id: 1 } }, forestCover: { data: null } }),
}));
vi.mock("./useAISegmentation", () => ({
  default: () => ({ disable: vi.fn(), enable: vi.fn(), isActive: false, isProcessing: false }),
}));
vi.mock("./useSaveCorrections", async (original) => ({
  ...(await original<typeof import("./useSaveCorrections")>()),
  usePredictionLabel: () => ({ data: { id: 7 } }),
  useLoadGeometriesForEditing: () => state.loaded,
  useSaveCorrections: () => ({ mutateAsync: state.save }),
}));

import { useDatasetEditing } from "./useDatasetEditing";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const square = (x: number) => new Polygon([[[x, 0], [x + 1, 0], [x + 1, 1], [x, 0]]]);

function openEditor() {
  const map = new OLMap({ layers: new Collection() });
  const user = { id: "labeler" } as never;
  const hook = renderHook(() => useDatasetEditing({ datasetId: 5430, user }));
  act(() => hook.result.current.handleMapReady(map));
  act(() => hook.result.current.handleStartEditing("deadwood"));

  const editor = () => hook.result.current.editor;
  const source = editor().getOverlayLayer()!.getSource()!;
  const drawInteraction = () => map.getInteractions().getArray().find((i) => i instanceof Draw) as Draw;
  return {
    editor,
    source,
    ids: () => source.getFeatures().map((f) => f.get("geometry_id")).filter(Boolean).sort(),
    startDrawing: () => {
      act(() => editor().toggleDraw(true));
      act(() => void drawInteraction().dispatchEvent(new DrawEvent("drawstart" as never, new Feature<Polygon>(square(50)))));
    },
    finishDrawing: async () => {
      const drawn = new Feature<Polygon>(square(50));
      await act(async () => void drawInteraction().dispatchEvent(new DrawEvent("drawend" as never, drawn)));
      return drawn;
    },
    /** The stored polygons 1, 2 and 3 arrive. */
    load: () => {
      const stored = [1, 2, 3].map((id) => {
        const feature = new Feature<Geometry>(square(id * 5));
        feature.setProperties({ geometry_id: id, updated_at: "2026-12-09", is_new: false, is_modified: false });
        return feature;
      });
      state.loaded = { data: stored, dataUpdatedAt: Date.now() };
      hook.rerender();
    },
    save: async () => {
      await act(() => hook.result.current.handleSaveEdits());
      return state.save.mock.calls[0]?.[0];
    },
  };
}

afterEach(() => {
  cleanup();
  state.loaded = { data: undefined, dataUpdatedAt: 0 };
  state.save.mockClear();
});

describe("undo in the dataset editor, for polygons drawn while the stored ones load", () => {
  it("cannot undo to the empty layer from before the load, so a save deletes nothing", async () => {
    const page = openEditor();
    page.startDrawing();
    await page.finishDrawing();
    expect(page.editor().canUndo).toBe(true);

    page.load();
    expect(page.editor().canUndo).toBe(false);
    act(() => page.editor().undo());
    expect(page.ids()).toEqual([1, 2, 3]);

    const saved = await page.save();
    expect(saved?.deletions).toEqual([]);
    expect(saved?.additions).toHaveLength(1);
  });

  it("undoes only the drawn polygon when the stored ones arrive during the drawing", async () => {
    const page = openEditor();
    page.startDrawing();
    page.load();
    const drawn = await page.finishDrawing();
    expect(page.source.getFeatures()).toContain(drawn);

    act(() => page.editor().undo());
    expect(page.source.getFeatures()).toHaveLength(3);
    expect(page.ids()).toEqual([1, 2, 3]);
    expect(page.editor().canUndo).toBe(false);

    expect(await page.save()).toBeUndefined();
  });

  it("still undoes edits made after the load", async () => {
    const page = openEditor();
    page.load();
    act(() => page.editor().selectFeatures([page.source.getFeatures()[0]]));
    act(() => page.editor().deleteSelected());
    expect(page.source.getFeatures()).toHaveLength(2);
    act(() => page.editor().undo());
    expect(page.ids()).toEqual([1, 2, 3]);
  });
});
