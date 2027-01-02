// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import Feature from "ol/Feature";
import GeoJSON from "ol/format/GeoJSON";
import type Geometry from "ol/geom/Geometry";
import Polygon from "ol/geom/Polygon";
import { Draw, Modify } from "ol/interaction";
import { ModifyEvent } from "ol/interaction/Modify";
import OLMap from "ol/Map";
import MapBrowserEvent from "ol/MapBrowserEvent";
import Collection from "ol/Collection";
import type VectorSource from "ol/source/Vector";

/**
 * The undo history as it was before DT-1720: every step is the whole layer as a GeoJSON string.
 * The editor runs on it next to the real one, and both must stay equal after every operation.
 */
class JsonHistory {
  steps: string[] = [];
  get canUndo() {
    return this.steps.length > 0;
  }
  push(source: VectorSource<Feature<Geometry>>) {
    const format = new GeoJSON();
    const features = source.getFeatures().filter((f) => f.get("dt_role") !== "bbox");
    this.steps.push(
      JSON.stringify(
        features.map((f) => ({
          geometry: format.writeGeometryObject(f.getGeometry()!),
          properties: Object.fromEntries(KEYS.map((key) => [key, f.get(key) ?? null])),
        })),
      ),
    );
    if (this.steps.length > 20) this.steps.shift();
  }
  drop() {
    this.steps.pop();
  }
  clear() {
    this.steps = [];
  }
  undo(source: VectorSource<Feature<Geometry>>) {
    const step = this.steps.pop();
    if (!step) return false;
    source.clear();
    for (const { geometry, properties } of JSON.parse(step)) {
      const feature = new Feature<Geometry>(new GeoJSON().readGeometry(geometry) as Geometry);
      for (const key of KEYS) if (properties[key]) feature.set(key, properties[key]);
      source.addFeature(feature);
    }
    return true;
  }
}

const KEYS = ["label_data", "patch_id", "geometry_id", "updated_at", "is_new", "is_modified", "replaces_geometry_id"];
const mode = vi.hoisted(() => ({ json: false }));

vi.mock("antd", () => ({ message: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("./useSupabase", () => ({ supabase: {}, clearLocalSupabaseSession: vi.fn() }));
vi.mock("./useAuthProvider", () => ({ useAuth: () => ({}) }));
vi.mock("../utils/editorHistory", async (original) => {
  const { EditorHistory } = await original<typeof import("../utils/editorHistory")>();
  return {
    EditorHistory: function () {
      return mode.json ? new JsonHistory() : new EditorHistory();
    },
  };
});

import usePolygonEditor from "./usePolygonEditor";
import { buildSavePayload } from "./useSaveCorrections";
import { addArea, removeArea } from "../utils/areaEdits";
import { featuresInBox } from "../utils/boxSelect";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

type Ring = [number, number][];
const box = (x: number, y: number, w: number, h = w): Ring => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const polygon = (ring: Ring) => new Polygon([[...ring, ring[0]]]);

/** One editor on its own map, with `count` stored polygons, some of them overlapping. */
function openEditor(json: boolean, count: number) {
  mode.json = json;
  const map = new OLMap({});
  // The map is never rendered; one map unit counts as one pixel.
  map.getPixelFromCoordinate = (coordinate) => coordinate;
  const mapRef = { current: map };
  const hook = renderHook(() => usePolygonEditor({ mapRef }));
  act(() => hook.result.current.startEditing());
  const source = hook.result.current.getOverlayLayer()!.getSource() as VectorSource<Feature<Geometry>>;
  const stored = Array.from({ length: count }, (_, i) => {
    const feature = new Feature<Geometry>(polygon(box((i % 6) * 15, Math.floor(i / 6) * 25, 20)));
    feature.setProperties({ geometry_id: i + 1, updated_at: `2026-12-0${1 + (i % 9)}`, is_new: false, is_modified: false });
    return feature;
  });
  const initial = stored.map((f) => f.clone());
  source.addFeatures(stored);

  const editor = () => hook.result.current;
  const interaction = <T,>(type: new (...args: never[]) => T) =>
    map.getInteractions().getArray().filter((i) => i instanceof type).pop() as T;
  /** Features in an order that does not depend on the layer's internal index. */
  const sorted = () => source.getFeatures().map((f) => [describeFeature(f), f] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const pick = (indexes: number[]) => {
    const all = sorted().map(([, f]) => f);
    return [...new Set(indexes.map((i) => all[i % all.length]).filter(Boolean))];
  };
  const select = (indexes: number[]) => act(() => editor().selectFeatures(pick(indexes)));
  const draw = async (ring: Ring) => {
    act(() => interaction(Draw).appendCoordinates(ring));
    await act(async () => void interaction(Draw).finishDrawing());
  };
  let outline: Feature<Geometry>[] = [];

  const operations = {
    draw: async (ring: Ring) => {
      act(() => editor().toggleDraw(true));
      await draw(ring);
    },
    abandonDrawing: async (ring: Ring) => {
      act(() => editor().toggleDraw(true));
      act(() => interaction(Draw).appendCoordinates(ring.slice(0, 2)));
      act(() => void editor().undoLastPoint());
      act(() => editor().toggleDraw(false));
    },
    delete: async (_: Ring, picks: number[]) => {
      select(picks);
      act(() => editor().deleteSelected());
    },
    boxDelete: async (ring: Ring) => {
      act(() => editor().selectFeatures(featuresInBox(source.getFeatures(), polygon(ring).getExtent())));
      act(() => editor().deleteSelected());
    },
    reshape: async (ring: Ring, picks: number[]) => {
      select(picks.slice(0, 1));
      modify((f) => {
        // A drag moves the corner in several small steps, each in place.
        for (let step = 0; step < 3; step++) editRing(f, (r) => r.map((c, i) => (i === 1 ? [ring[0][0] + 40 + step, c[1] - 1] : c)));
      });
    },
    deleteVertex: async (_: Ring, picks: number[]) => {
      select(picks.slice(0, 1));
      modify((f) => editRing(f, (r) => (r.length > 4 ? [...r.slice(0, 1), ...r.slice(2)] : r)));
    },
    grabWithoutMoving: async (_: Ring, picks: number[]) => {
      select(picks);
      modify(() => undefined);
    },
    merge: async (_: Ring, picks: number[]) => {
      select(picks.slice(0, 2));
      act(() => editor().mergeSelected());
    },
    clip: async (_: Ring, picks: number[]) => {
      select(picks.slice(0, 2));
      act(() => editor().clipSelected());
    },
    cut: async (ring: Ring, picks: number[]) => {
      select(picks.slice(0, 1));
      const extent = editor().selection[0]?.getGeometry()?.getExtent();
      if (!extent) return;
      act(() => editor().cutHoleWithDrawn());
      // Depending on the random ring: a hole inside, a trimmed corner, or a strip that splits the polygon.
      const [x, y, right, top] = extent;
      const shape =
        ring[0][0] % 3 === 0
          ? box(x + (right - x) / 3, y + (top - y) / 3, 3)
          : ring[0][0] % 3 === 1
            ? box(right - 4, top - 4, 20)
            : box(x + (right - x) / 2, y - 5, 2, top - y + 10);
      await draw(shape);
    },
    addArea: async (ring: Ring) => applyArea(addArea(sorted().map(([, f]) => f), polygon(ring))),
    removeArea: async (ring: Ring) => applyArea(removeArea(sorted().map(([, f]) => f), polygon(ring))),
    aiOutline: async (ring: Ring) => {
      act(() => editor().saveHistorySnapshot());
      outline = [];
      replaceOutline(ring);
    },
    aiRefine: async (ring: Ring) => {
      if (outline.some((f) => source.hasFeature(f))) replaceOutline(ring);
    },
    undo: async () => {
      act(() => editor().undo());
      outline = []; // an undo ends the AI outline being refined
    },
  };

  function modify(change: (feature: Feature<Geometry>) => void) {
    const features = new Collection(editor().selection);
    const event = new MapBrowserEvent("pointerdrag", map, new MouseEvent("pointermove") as PointerEvent);
    const interactionModify = interaction(Modify);
    act(() => void interactionModify.dispatchEvent(new ModifyEvent("modifystart" as never, features, event)));
    features.forEach((f) => change(f));
    act(() => void interactionModify.dispatchEvent(new ModifyEvent("modifyend" as never, features, event)));
  }
  function applyArea(edit: { removed: Feature<Geometry>[]; added: Feature<Geometry>[] }) {
    if (edit.removed.length === 0 && edit.added.length === 0) return;
    act(() => editor().saveHistorySnapshot());
    act(() => {
      edit.removed.forEach((f) => source.removeFeature(f));
      source.addFeatures(edit.added);
    });
  }
  function replaceOutline(ring: Ring) {
    act(() => outline.forEach((f) => source.removeFeature(f)));
    outline = [new Feature<Geometry>(polygon(ring))];
    outline[0].set("is_new", true);
    source.addFeatures(outline);
  }

  const state = () => {
    const { deletions, additions } = buildSavePayload(initial, source.getFeatures(), new GeoJSON());
    return {
      features: sorted().map(([text]) => text),
      deletions,
      additions: additions.map((a) => JSON.stringify(a)).sort(),
      canUndo: editor().canUndo,
      selected: editor().selection.map(describeFeature).sort(),
      highlighted: source.getFeatures().filter((f) => f.get("dt_selected")).map(describeFeature).sort(),
    };
  };
  return { operations, state };
}

function editRing(feature: Feature<Geometry>, change: (ring: number[][]) => number[][]) {
  const geometry = feature.getGeometry();
  if (!(geometry instanceof Polygon)) return;
  const [outer, ...holes] = geometry.getCoordinates();
  const next = change(outer.slice(0, -1));
  geometry.setCoordinates([[...next, next[0]], ...holes]);
}

function describeFeature(feature: Feature<Geometry>): string {
  // The old undo left out properties that were false or empty; every reader treats those alike.
  const properties = KEYS.map((key) => feature.get(key) || null);
  return JSON.stringify([new GeoJSON().writeGeometryObject(feature.getGeometry()!), properties]);
}

/** A small seeded random generator (mulberry32), so a failing sequence can be replayed. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Set EDITOR_SEQUENCES to run more of them after a change to the editor. */
const SEQUENCES = Number(process.env.EDITOR_SEQUENCES ?? 12);

describe("usePolygonEditor undo", () => {
  it("matches the whole-layer history in features and save payload after random edits and undos", async () => {
    for (const level of ["debug", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    const used: Record<string, number> = {};
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const next = random(seed);
      const int = (n: number) => Math.floor(next() * n);
      const editors = [openEditor(false, 18), openEditor(true, 18)];
      const names = Object.keys(editors[0].operations) as (keyof (typeof editors)[0]["operations"])[];
      const log: string[] = [];
      for (let step = 0; step < 60; step++) {
        const name = next() < 0.3 ? "undo" : names[int(names.length)];
        const ring = box(int(100), int(80), 5 + int(25), 5 + int(25));
        const first = int(1000);
        const picks = [first, first + 1, int(1000)];
        log.push(name);
        // polygon-clipping rejects some shapes; both editors must then fail alike.
        const outcomes = [];
        for (const editor of editors) {
          const before = JSON.stringify(editor.state());
          const failed = await editor.operations[name](structuredClone(ring), picks).then(() => "", (e: Error) => e.message);
          outcomes.push({ failed, changed: JSON.stringify(editor.state()) !== before });
        }
        if (outcomes[0].changed) used[name] = (used[name] ?? 0) + 1;
        const context = `seed ${seed}, step ${step}: ${log.join(" ")}`;
        expect(outcomes[0], context).toEqual(outcomes[1]);
        expect(outcomes[0].failed, context).toMatch(/^$|^Unable to/);
        expect(editors[0].state(), context).toEqual(editors[1].state());
      }
      cleanup();
    }
    // Every operation really changed something, so none passes by doing nothing. (An abandoned
    // drawing is the exception: it must leave no trace.)
    expect(Object.keys(used).sort()).toEqual(
      ["addArea", "aiOutline", "aiRefine", "boxDelete", "clip", "cut", "delete", "deleteVertex", "draw", "grabWithoutMoving", "merge", "removeArea", "reshape", "undo"],
    );
  }, 120_000);
});
