import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Map from "ol/Map.js";
import type MapBrowserEvent from "ol/MapBrowserEvent.js";
import Draw, { createBox } from "ol/interaction/Draw.js";
import DragPan from "ol/interaction/DragPan.js";
import { noModifierKeys, primaryAction } from "ol/events/condition.js";
import VectorSource from "ol/source/Vector.js";
import VectorLayer from "ol/layer/Vector.js";
import { Style, Fill, Stroke } from "ol/style";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import { unByKey } from "ol/Observable.js";
import type { EventsKey } from "ol/events.js";
import Polygon from "ol/geom/Polygon.js";
import TileLayerWebGL from "ol/layer/WebGLTile.js";
import { message } from "antd";
import { requestConcepts, requestSegmentation, warmUpSegmentation, type SamPrompt } from "../utils/samRequest";
import { captureScale, keepLargestPolygon, pixelPolygonsToFeatures, toPixelFeatureCollection } from "../utils/samGeometry";
import { clipToArea } from "../utils/areaEdits";
import { lockMapInteractions } from "../utils/mapInteractionLock";
import { palette } from "../theme/palette";

type GetOrthoLayerFn = () => TileLayerWebGL | undefined;
type MapClick = MapBrowserEvent<PointerEvent | KeyboardEvent | WheelEvent>;

interface UseAISegmentationParams {
  mapRef: React.MutableRefObject<Map | null>;
  getOrthoLayer: GetOrthoLayerFn;
  getTargetVectorSource?: () => VectorSource | null | undefined;
  onBeforeAddFeatures?: () => void; // Called before adding AI-generated features (for undo history)
  /** Called with the outline when the user finishes it, so the editor can select it. */
  onFinish?: (features: Feature<Geometry>[]) => void;
}

interface UseAISegmentationReturn {
  isActive: boolean;
  isProcessing: boolean;
  /** An outline is on the map and still being refined. */
  hasOutline: boolean;
  enable: () => void;
  /** Ends AI mode and drops nothing; the outline stays as it is. */
  disable: () => void;
  /** Ends AI mode and hands the outline to `onFinish` (the editor selects it). */
  finish: () => void;
  /** Outlines every instance of `text` inside `area`, best first; nothing is added to the map. */
  findInArea: (text: string, area: Polygon) => Promise<AreaSearch | null>;
  canUse: boolean;
}

/** Candidates from a text search in an area, clipped to it; `total` counts them before the cap. */
export interface AreaSearch {
  features: Feature<Geometry>[];
  total: number;
}

export const MAX_AREA_RESULTS = 100;

/** One AI outline being shaped: the frozen view image, its box and the refinement clicks so far. */
interface Session extends Required<SamPrompt> {
  /** Image pixels per map pixel; below 1 when a large view was shrunk for the service. */
  scale: number;
  features: Feature[];
  boxFeature: Feature;
  /** Stops watching the editor layer for the outline being removed (Undo, Delete, Cancel). */
  unwatch?: () => void;
}

const REFINE_HINT =
  "Click next to the outline to add there, Alt-click to remove. Drag a box for the next tree; click the outline or press S when done.";

/**
 * AI segmentation for the polygon editors.
 *
 * Turning AI on lets the user draw a box. The view is captured once and sent with the box; the
 * returned outline is added to the editor. Further clicks refine that outline until AI is turned
 * off again. Map navigation stays locked during a session, because the outline is returned in
 * the pixel space of the captured view.
 */
export const useAISegmentation = ({
  mapRef,
  getOrthoLayer,
  getTargetVectorSource,
  onBeforeAddFeatures,
  onFinish,
}: UseAISegmentationParams): UseAISegmentationReturn => {
  const [isActive, setIsActive] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [hasOutline, setHasOutline] = useState(false);

  const drawRef = useRef<Draw | null>(null);
  // Dragging a box works the whole time AI is on: before the first outline and to move on to the
  // next tree while one is shown. Clicking two corners works for the first box only, because
  // clicks refine an outline once it is there. Stops watching drags and gives panning back.
  const stopBoxDragRef = useRef<(() => void) | null>(null);
  // Set below; sessions start before the box handler is defined.
  const onBoxRef = useRef<(map: Map, geometry: Polygon) => void>(() => undefined);
  const sessionRef = useRef<Session | null>(null);
  const resultSourceRef = useRef<VectorSource | null>(null);
  const ownLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  // The dashed box lives on its own layer so an editor save never picks it up.
  const boxLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const clickKeyRef = useRef<((e: MapClick) => void) | null>(null);
  // A click while a refinement is running would race it; such clicks are ignored.
  const busyRef = useRef(false);
  // Set while the hook swaps its own outline, so that removal does not end the session.
  const replacingRef = useRef(false);

  const canUse = useMemo(() => !!getOrthoLayer(), [getOrthoLayer]);

  // AI outlines go to the editor's layer when there is one, otherwise to a layer owned here.
  const resultSource = useCallback((map: Map): VectorSource => {
    const target = getTargetVectorSource?.();
    if (target) return (resultSourceRef.current = target);
    if (!ownLayerRef.current) {
      const source = new VectorSource();
      ownLayerRef.current = new VectorLayer<VectorSource>({
        source,
        style: new Style({
          fill: new Fill({ color: "rgba(0, 200, 255, 0.25)" }),
          stroke: new Stroke({ color: palette.state.hover, width: 2 }),
        }),
        className: "ai-segmentation-layer",
      });
      map.addLayer(ownLayerRef.current);
    }
    return (resultSourceRef.current = ownLayerRef.current.getSource()!);
  }, [getTargetVectorSource]);

  // Undoes the current map lock; unlocking restores only what the lock switched off.
  const unlockRef = useRef<(() => void) | null>(null);
  const setNavigationLocked = useCallback((map: Map, locked: boolean) => {
    if (locked) {
      unlockRef.current ??= lockMapInteractions(map);
    } else {
      unlockRef.current?.();
      unlockRef.current = null;
    }
  }, []);

  const boxSource = useCallback((map: Map): VectorSource => {
    if (!boxLayerRef.current) {
      boxLayerRef.current = new VectorLayer<VectorSource>({
        source: new VectorSource(),
        style: new Style({ stroke: new Stroke({ color: palette.state.hover, width: 2, lineDash: [6, 4] }) }),
        className: "ai-segmentation-box",
      });
      map.addLayer(boxLayerRef.current);
    }
    return boxLayerRef.current.getSource()!;
  }, []);

  const endSession = useCallback(() => {
    const map = mapRef.current;
    const session = sessionRef.current;
    sessionRef.current = null;
    if (map && clickKeyRef.current) {
      map.un("click", clickKeyRef.current);
      clickKeyRef.current = null;
    }
    session?.unwatch?.();
    if (session) boxLayerRef.current?.getSource()?.removeFeature(session.boxFeature);
    if (map) setNavigationLocked(map, false);
    setHasOutline(false);
  }, [mapRef, setNavigationLocked]);

  const disable = useCallback(() => {
    const map = mapRef.current;
    if (map && drawRef.current) map.removeInteraction(drawRef.current);
    stopBoxDragRef.current?.();
    stopBoxDragRef.current = null;
    drawRef.current = null;
    endSession();
    setIsActive(false);
  }, [endSession, mapRef]);

  const finish = useCallback(() => {
    const outline = sessionRef.current?.features ?? [];
    const onMap = resultSourceRef.current?.getFeatures() ?? [];
    disable();
    const kept = outline.filter((f) => onMap.includes(f));
    if (kept.length > 0) onFinish?.(kept as Feature<Geometry>[]);
  }, [disable, onFinish]);

  /** Runs the session's prompt and replaces its previous outline with the new one. */
  const runSession = useCallback(async (map: Map, session: Session) => {
    busyRef.current = true;
    setIsProcessing(true);
    try {
      const fc = toPixelFeatureCollection(await requestSegmentation(session));
      const toCoordinate = (p: [number, number]) => map.getCoordinateFromPixel([p[0] / session.scale, p[1] / session.scale]);
      const outline = fc ? pixelPolygonsToFeatures(keepLargestPolygon(fc), toCoordinate) : [];
      if (sessionRef.current !== session) return; // ended while waiting
      const source = resultSource(map);
      if (session.features.length === 0 && outline.length) onBeforeAddFeatures?.();
      replacingRef.current = true;
      session.features.forEach((f) => source.removeFeature(f));
      replacingRef.current = false;
      outline.forEach((f) => f.set("is_new", true));
      source.addFeatures(outline);
      session.features = outline;
      setHasOutline(outline.length > 0);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "AI segmentation failed.");
    } finally {
      busyRef.current = false;
      setIsProcessing(false);
    }
  }, [onBeforeAddFeatures, resultSource]);

  const refine = useCallback((e: MapClick) => {
    const map = mapRef.current;
    const session = sessionRef.current;
    if (!map || !session) return;
    // The click belongs to AI mode: no other tool may select or deselect with it.
    e.stopPropagation();
    if (busyRef.current) return;
    const altKey = (e.originalEvent as MouseEvent).altKey;
    // A plain click on the outline means it fits: finish AI and select it, so Delete, Cut or
    // dragging its corners work right away.
    if (!altKey) {
      const onOutline = map.forEachFeatureAtPixel(e.pixel, (f) => session.features.includes(f as Feature) || undefined, {
        hitTolerance: 2,
      });
      if (onOutline) {
        finish();
        return;
      }
    }
    session.points.push([Math.round(e.pixel[0] * session.scale), Math.round(e.pixel[1] * session.scale)]);
    session.labels.push(altKey ? 0 : 1);
    void runSession(map, session);
  }, [finish, mapRef, runSession]);

  const startSession = useCallback(async (map: Map, boxGeometry: Polygon) => {
    setNavigationLocked(map, true);
    const capture = await captureOrthoView(map, getOrthoLayer());
    if (!capture) {
      message.error("The map view could not be captured for AI segmentation.");
      setNavigationLocked(map, false);
      return;
    }
    const [minX, minY, maxX, maxY] = boxGeometry.getExtent();
    const [x1, y1] = map.getPixelFromCoordinate([minX, maxY]);
    const [x2, y2] = map.getPixelFromCoordinate([maxX, minY]);
    const boxFeature = new Feature(boxGeometry);
    boxSource(map).addFeature(boxFeature);

    const session: Session = {
      image: capture.image,
      scale: capture.scale,
      box: [x1, y1, x2, y2].map((v) => Math.round(v * capture.scale)),
      points: [],
      labels: [],
      features: [],
      boxFeature,
    };
    sessionRef.current = session;
    await runSession(map, session);
    if (sessionRef.current !== session) return;
    if (session.features.length === 0) {
      // Nothing to refine: the request failed or found nothing. Unlock the map.
      disable();
      return;
    }
    // Undo, Delete or Cancel removing the outline ends the session and unlocks the map.
    const source = resultSource(map);
    const onRemoved = (e: { feature?: Feature }) => {
      if (!replacingRef.current && (!e.feature || session.features.includes(e.feature))) disable();
    };
    const removeKey = source.on("removefeature", onRemoved);
    const clearKey = source.on("clear", onRemoved);
    session.unwatch = () => unByKey([removeKey, clearKey]);
    clickKeyRef.current = refine;
    map.on("click", refine);
    message.info(REFINE_HINT);
  }, [boxSource, disable, getOrthoLayer, refine, resultSource, runSession, setNavigationLocked]);

  /** A new box: the outline shown so far is kept as it is, and the new box gets its own. */
  const onBox: (map: Map, geometry: Polygon) => void = useCallback((map: Map, geometry: Polygon) => {
    if (drawRef.current) map.removeInteraction(drawRef.current);
    drawRef.current = null;
    if (busyRef.current) return;
    if (sessionRef.current) endSession();
    void startSession(map, geometry);
  }, [endSession, startSession]);
  onBoxRef.current = onBox;

  const enable = useCallback(() => {
    const map = mapRef.current;
    if (!map || !canUse || drawRef.current || stopBoxDragRef.current) return;
    setIsActive(true);
    warmUpSegmentation();
    // A drag draws a box, so it must not move the map while AI is on.
    const pans = map.getInteractions().getArray().filter((i) => i instanceof DragPan && i.getActive());
    pans.forEach((i) => i.setActive(false));
    const unwatch = watchBoxDrag(map, boxSource(map), (box) => onBoxRef.current(map, box));
    stopBoxDragRef.current = () => {
      unwatch();
      pans.forEach((i) => i.setActive(true));
    };
    const draw = new Draw({ source: new VectorSource(), type: "Circle", geometryFunction: createBox(), stopClick: true });
    draw.on("drawend", (evt) => {
      const geometry = evt.feature.getGeometry();
      // Removing the Draw inside its own drawend races its finishing; do it after.
      queueMicrotask(() => {
        if (geometry instanceof Polygon) onBox(map, geometry);
      });
    });
    map.addInteraction(draw);
    drawRef.current = draw;
  }, [boxSource, canUse, mapRef, onBox]);

  const findInArea = useCallback(async (text: string, area: Polygon): Promise<AreaSearch | null> => {
    const map = mapRef.current;
    if (!map || !canUse || isActive) return null;
    setIsProcessing(true);
    setNavigationLocked(map, true);
    try {
      const crop = areaPixelRect(map, area);
      if (!crop) throw new Error("Mark an area inside the map view.");
      const capture = await captureOrthoView(map, getOrthoLayer(), crop);
      if (!capture) throw new Error("The map view could not be captured for AI search.");
      const fc = toPixelFeatureCollection(await requestConcepts(capture.image, text));
      const { scale, origin } = capture;
      const toCoordinate = (p: [number, number]) =>
        map.getCoordinateFromPixel([p[0] / scale + origin[0], p[1] / scale + origin[1]]);
      const found = fc ? pixelPolygonsToFeatures(fc, toCoordinate) : [];
      const best = found.sort((a, b) => (b.get("score") ?? 0) - (a.get("score") ?? 0)).slice(0, MAX_AREA_RESULTS);
      return { features: clipToArea(best, area), total: found.length };
    } catch (e) {
      message.error(e instanceof Error ? e.message : "AI search failed.");
      return null;
    } finally {
      setNavigationLocked(map, false);
      setIsProcessing(false);
    }
  }, [canUse, getOrthoLayer, isActive, mapRef, setNavigationLocked]);

  useEffect(() => {
    return () => {
      disable();
      for (const ref of [ownLayerRef, boxLayerRef]) {
        const layer = ref.current;
        layer?.getMapInternal()?.removeLayer(layer);
        ref.current = null;
      }
    };
  }, [disable]);

  return { isActive, isProcessing, hasOutline, enable, disable, finish, findInArea, canUse };
};

/**
 * Watches for a box dragged on the map while AI is on, and shows it while it is dragged. Map
 * events are used instead of a DragBox interaction: a DragBox puts its outline element under the
 * cursor on every press, and OpenLayers then lost some of the following clicks.
 */
function watchBoxDrag(map: Map, boxSource: VectorSource, onBox: (box: Polygon) => void): () => void {
  let start: number[] | null = null;
  const preview = new Feature<Polygon>();
  const boxAt = (a: number[], b: number[]) => {
    const [x1, x2] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
    const [y1, y2] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
    const corners = [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]].map((p) => map.getCoordinateFromPixel(p));
    return new Polygon([corners]);
  };
  // The map dispatches pointerdown and pointerup to listeners, but its typings list neither.
  const on = (type: "pointerdown" | "pointerdrag" | "pointerup", listener: (e: MapClick) => void): EventsKey =>
    (map as unknown as { on: (t: string, l: (e: MapClick) => void) => EventsKey }).on(type, listener);
  const keys = [
    on("pointerdown", (e) => {
      start = noModifierKeys(e) && primaryAction(e) ? e.pixel : null;
    }),
    on("pointerdrag", (e) => {
      if (!start) return;
      preview.setGeometry(boxAt(start, e.pixel));
      if (!boxSource.hasFeature(preview)) boxSource.addFeature(preview);
    }),
    on("pointerup", (e) => {
      const from = start;
      start = null;
      if (boxSource.hasFeature(preview)) boxSource.removeFeature(preview);
      // Shorter moves are clicks, which refine the outline instead.
      if (from && Math.hypot(e.pixel[0] - from[0], e.pixel[1] - from[1]) >= 8) onBox(boxAt(from, e.pixel));
    }),
  ];
  return () => unByKey(keys);
}

/** The area's bounding box in map pixels, clamped to the view; null when it is off screen. */
function areaPixelRect(map: Map, area: Polygon): PixelRect | null {
  const [minX, minY, maxX, maxY] = area.getExtent();
  const [x1, y1] = map.getPixelFromCoordinate([minX, maxY]);
  const [x2, y2] = map.getPixelFromCoordinate([maxX, minY]);
  const [width, height] = map.getSize() ?? [0, 0];
  const left = Math.max(0, Math.floor(x1));
  const top = Math.max(0, Math.floor(y1));
  const right = Math.min(width, Math.ceil(x2));
  const bottom = Math.min(height, Math.ceil(y2));
  return right - left > 4 && bottom - top > 4 ? [left, top, right - left, bottom - top] : null;
}

/** A captured view: image pixel = (map pixel - origin) * scale. */
interface ViewCapture {
  image: Blob;
  scale: number;
  origin: [number, number];
}

/** Map pixel rectangle to capture instead of the whole view: [x, y, width, height]. */
type PixelRect = [number, number, number, number];

/**
 * Captures what the map shows of the orthophoto (or a rectangle of it) as a JPEG, scaled to the
 * service's size limit. Other layers are hidden for the capture only, so they neither leak into
 * the model input nor taint the canvas.
 */
async function captureOrthoView(
  map: Map,
  ortho: TileLayerWebGL | undefined,
  crop?: PixelRect,
): Promise<ViewCapture | null> {
  if (!ortho) return null;
  const hidden = map
    .getLayers()
    .getArray()
    .filter((layer) => layer !== ortho && layer.getVisible());
  hidden.forEach((layer) => layer.setVisible(false));
  map.renderSync();
  const composed = composeMapCanvas(map, crop);
  hidden.forEach((layer) => layer.setVisible(true));
  map.renderSync();
  if (!composed) return null;
  const { canvas, scale, origin } = composed;
  const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
  return image ? { image, scale, origin } : null;
}

function composeMapCanvas(map: Map, crop?: PixelRect) {
  const target = map.getTargetElement();
  // The bottom-most canvas holds the orthophoto.
  const source = target?.querySelector("canvas");
  if (!target || !source || source.width === 0 || source.height === 0) return null;
  const view = target.getBoundingClientRect();
  const [x, y, width, height] = crop ?? [0, 0, view.width, view.height];
  // A small area may be enlarged (up to 2x) so the model sees more detail; a whole view never is.
  const scale = captureScale(width, height, crop ? 2 : 1);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const ratio = source.width / view.width; // device pixels per map pixel
  ctx.drawImage(source, x * ratio, y * ratio, width * ratio, height * ratio, 0, 0, canvas.width, canvas.height);
  return { canvas, scale, origin: [x, y] as [number, number] };
}

export default useAISegmentation;
