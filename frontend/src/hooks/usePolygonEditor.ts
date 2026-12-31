import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Map from "ol/Map";
import VectorLayer from "ol/layer/Vector";
import VectorSource from "ol/source/Vector";
import { DragBox, Draw, Modify, Select } from "ol/interaction";
import { click, primaryAction, shiftKeyOnly } from "ol/events/condition";
import { unByKey } from "ol/Observable";
import type { EventsKey } from "ol/events";
import Feature from "ol/Feature";
import Geometry from "ol/geom/Geometry";
import Polygon from "ol/geom/Polygon";
import MultiPolygon from "ol/geom/MultiPolygon";
import { Style, Fill, Stroke } from "ol/style";
import MapBrowserEvent from "ol/MapBrowserEvent";
import type { FeatureLike } from "ol/Feature";
import GeoJSON from "ol/format/GeoJSON";
import { union as geomUnion, difference as geomDifference, intersects as geomIntersects } from "../utils/geometry";
import { message } from "antd";
import { palette } from "../theme/palette";
import { EditorPolygonDraw } from "../components/PolygonEditor/polygonFinishGuard";
import { editorPolygonStyle, type EditedLayer } from "../components/PolygonEditor/editorStyle";
import { featuresInBox } from "../utils/boxSelect";
import { enterEditingMapMode } from "../utils/editingMapMode";

export interface UsePolygonEditorParams {
  mapRef: React.RefObject<Map | null>;
  /** The layer being edited; untouched polygons are outlined in its colour. */
  layerType?: EditedLayer | null;
}

export interface UsePolygonEditorReturn {
  isEditing: boolean;
  startEditing: () => void;
  stopEditing: () => void;
  selection: Feature<Geometry>[];
  isDrawing: boolean;
  toggleDraw: (on?: boolean) => void;
  deleteSelected: () => void;
  /** Replaces the selection with these polygons (they must be on the editor layer). */
  selectFeatures: (features: Feature<Geometry>[]) => void;
  /** Clears the selection. */
  clearSelection: () => void;
  clearAll: () => void;
  getOverlayLayer: () => VectorLayer<VectorSource> | null;
  setOverlayVisible: (visible: boolean) => void;
  mergeSelected: () => void;
  clipSelected: () => void;
  cutHoleWithDrawn: () => void;
  undo: () => void;
  /** While drawing: removes the last vertex (or stops the drawing). False when not drawing. */
  undoLastPoint: () => boolean;
  canUndo: boolean;
  saveHistorySnapshot: () => void; // Exposed for AI segmentation
  /** Drops the undo steps. Call it after putting the stored polygons on the layer. */
  resetHistory: () => void;
}

export default function usePolygonEditor({ mapRef, layerType }: UsePolygonEditorParams): UsePolygonEditorReturn {
  const layerTypeRef = useRef<EditedLayer>(layerType ?? "forest_cover");
  useEffect(() => {
    layerTypeRef.current = layerType ?? "forest_cover";
    overlayLayerRef.current?.changed();
  }, [layerType]);
  const [isEditing, setIsEditing] = useState(false);
  const [isDrawing, setIsDrawing] = useState(false);
  const [selection, setSelection] = useState<Feature<Geometry>[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  // A drawing that was started saved an undo step; if it is stopped unfinished, the step is dropped.
  const drawUndoPendingRef = useRef(false);

  // History stack for undo (max 20 actions)
  const historyRef = useRef<string[]>([]); // Store GeoJSON strings of feature collections
  const MAX_HISTORY = 20;

  const overlayLayerRef = useRef<VectorLayer<VectorSource<Feature<Geometry>>> | null>(null);
  const selectRef = useRef<Select | null>(null);
  const modifyRef = useRef<Modify | null>(null);
  const drawRef = useRef<Draw | null>(null);
  const dragBoxRef = useRef<DragBox | null>(null);
  const restoreMapModeRef = useRef<(() => void) | null>(null);
  const hoveredFeatureRef = useRef<Feature<Geometry> | null>(null);
  const pointerMoveListenerRef = useRef<((evt: MapBrowserEvent) => void) | null>(null);
  const clickListenerRef = useRef<((evt: MapBrowserEvent) => void) | null>(null);
  const updateSelectionRef = useRef<(() => void) | null>(null);
  const sourceKeysRef = useRef<EventsKey[]>([]);

  /** Marks a stored polygon as changed, so the save replaces it; drawn polygons are new anyway. */
  const markChanged = (f: Feature<Geometry>) => {
    if (f.get("is_new")) return;
    f.set("is_modified", true);
    const id = f.get("geometry_id");
    if (id) f.set("replaces_geometry_id", id);
  };

  const ensureOverlay = useCallback(() => {
    if (!mapRef.current) return;
    if (overlayLayerRef.current) return;

    const source = new VectorSource<Feature<Geometry>>({ wrapX: false } as unknown as { wrapX: boolean });

    const styleFunction = (feature: FeatureLike) => editorPolygonStyle(feature, layerTypeRef.current);

    const layer = new VectorLayer({
      source: source as unknown as VectorSource,
      style: styleFunction,
      updateWhileAnimating: false,
      updateWhileInteracting: false,
    });

    try {
      layer.setVisible(true);
      layer.setZIndex(2000);
    } catch (e) {
      // ignore
    }

    mapRef.current.addLayer(layer);
    overlayLayerRef.current = layer as unknown as VectorLayer<VectorSource<Feature<Geometry>>>;
  }, [mapRef]);

  // Save current state to history before modifications
  const saveHistory = useCallback(() => {
    const overlay = overlayLayerRef.current;
    if (!overlay) return;
    const source = overlay.getSource();
    if (!source) return;

    const features = source.getFeatures();
    const geoJsonFormatter = new GeoJSON();

    // Serialize all features to GeoJSON (excluding temporary features like AI bbox)
    // IMPORTANT: preserve all metadata needed for save diffing (geometry_id, updated_at, etc.)
    const featuresGeoJSON = features
      .filter((f) => {
        // Exclude temporary features (like AI segmentation bbox)
        const role = f.get("dt_role");
        return role !== "bbox";
      })
      .map((f) => {
        const geomGeoJSON = geoJsonFormatter.writeGeometryObject(f.getGeometry()!, {
          dataProjection: "EPSG:3857",
          featureProjection: "EPSG:3857",
        });
        return {
          geometry: geomGeoJSON,
          properties: {
            label_data: f.get("label_data"),
            patch_id: f.get("patch_id"),
            geometry_id: f.get("geometry_id") ?? null,
            updated_at: f.get("updated_at") ?? null,
            is_new: f.get("is_new") ?? false,
            is_modified: f.get("is_modified") ?? false,
            replaces_geometry_id: f.get("replaces_geometry_id") ?? null,
          },
        };
      });

    const snapshot = JSON.stringify(featuresGeoJSON);

    // Add to history (limit to MAX_HISTORY)
    historyRef.current.push(snapshot);
    if (historyRef.current.length > MAX_HISTORY) {
      historyRef.current.shift(); // Remove oldest
    }

    setCanUndo(true);
  }, [MAX_HISTORY]);

  // Undo last operation
  const undo = useCallback(() => {
    if (historyRef.current.length === 0) return;

    const overlay = overlayLayerRef.current;
    if (!overlay) return;
    const source = overlay.getSource();
    if (!source) return;

    // Pop last snapshot from history
    const snapshot = historyRef.current.pop();
    if (!snapshot) return;

    // Restore features from snapshot
    const featuresData = JSON.parse(snapshot);
    const geoJsonFormatter = new GeoJSON();

    // Clear current features
    source.clear();

    // Restore features with all preserved metadata
    featuresData.forEach((featureData: { geometry: unknown; properties: Record<string, unknown> }) => {
      const geometry = geoJsonFormatter.readGeometry(featureData.geometry, {
        dataProjection: "EPSG:3857",
        featureProjection: "EPSG:3857",
      })!;
      const feature = new Feature(geometry);
      feature.set("label_data", featureData.properties.label_data);
      feature.set("patch_id", featureData.properties.patch_id);
      if (featureData.properties.geometry_id) feature.set("geometry_id", featureData.properties.geometry_id);
      if (featureData.properties.updated_at) feature.set("updated_at", featureData.properties.updated_at);
      if (featureData.properties.is_new) feature.set("is_new", featureData.properties.is_new);
      if (featureData.properties.is_modified) feature.set("is_modified", featureData.properties.is_modified);
      if (featureData.properties.replaces_geometry_id) feature.set("replaces_geometry_id", featureData.properties.replaces_geometry_id);
      source.addFeature(feature);
    });

    // Clear selection
    if (selectRef.current) {
      selectRef.current.getFeatures().clear();
    }
    setSelection([]);

    // Update canUndo state
    setCanUndo(historyRef.current.length > 0);

    message.success("Undo successful");
  }, []);

  const dropUnfinishedDrawStep = useCallback(() => {
    if (!drawUndoPendingRef.current) return;
    drawUndoPendingRef.current = false;
    historyRef.current.pop();
    setCanUndo(historyRef.current.length > 0);
  }, []);

  // Steps saved before the stored polygons arrived lack them: undoing one would empty the layer,
  // and a save would then delete every stored polygon. A drawing in progress keeps its own step,
  // taken again from the layer as it is now.
  const resetHistory = useCallback(() => {
    historyRef.current = [];
    setCanUndo(false);
    if (drawUndoPendingRef.current) saveHistory();
  }, [saveHistory]);

  /**
   * Undo while drawing takes back the last vertex, and stops the drawing once none is left.
   * Returns false when nothing is being drawn, so the caller undoes the last edit instead.
   */
  const undoLastPoint = useCallback((): boolean => {
    const draw = drawRef.current;
    if (!draw || !mapRef.current) return false;
    if (drawUndoPendingRef.current) {
      const sketch = (draw as unknown as { sketchFeature_?: Feature<Geometry> | null }).sketchFeature_;
      const ring = sketch?.getGeometry() instanceof Polygon ? (sketch.getGeometry() as Polygon).getCoordinates()[0] : [];
      // A sketch ring holds the placed vertices, the moving cursor point and the closing point.
      if (ring.length > 3) {
        draw.removeLastPoint();
        return true;
      }
    }
    mapRef.current.removeInteraction(draw);
    drawRef.current = null;
    dropUnfinishedDrawStep();
    setIsDrawing(false);
    return true;
  }, [dropUnfinishedDrawStep, mapRef]);

  const startEditing = useCallback(() => {
    if (!mapRef.current || isEditing) {
      return;
    }

    ensureOverlay();
    const overlay = overlayLayerRef.current!;

    // Select interaction limited to overlay layer
    // Use null style - styling handled by layer's style function
    // Note: We use basic click condition and handle multi-select logic manually
    // While any drawing runs (a polygon, a cut, an area lasso or an AI box), its clicks place
    // vertices: they must not select, deselect or move the polygons underneath.
    const map = mapRef.current;
    const drawing = () => map.getInteractions().getArray().some((i) => i instanceof Draw && i.getActive());
    const select = new Select({
      layers: [overlay],
      style: null, // Don't apply custom style, use layer's style function
      multi: false, // We'll handle multi-select manually
      condition: (event) => click(event) && !drawing(),
    });
    mapRef.current.addInteraction(select);
    selectRef.current = select;

    // Track selection changes and update feature properties
    const selectedCollection = select.getFeatures();

    // Custom selection logic to implement:
    // 1. Click on polygon -> single selection (clear previous)
    // 2. Click on selected polygon -> deselect it
    // 3. Shift+click -> additive selection
    // 4. Shift+drag -> adds every polygon the box touches (DragBox below)
    select.on("select", (evt) => {
      const clickedFeature = evt.selected.length > 0 ? evt.selected[0] : null;
      const wasSelected = evt.deselected.length > 0 ? evt.deselected[0] : null;
      const shiftKey = evt.mapBrowserEvent!.originalEvent.shiftKey;
      const currentSelection = selectedCollection.getArray();


      // Behavior 1: Clicking selected feature -> deselect it
      if (wasSelected && !clickedFeature) {
        // OpenLayers already removed it, we're good
        return;
      }

      // Behavior 2: Shift+click -> additive selection. Merge and clip still need exactly 2.
      if (shiftKey && clickedFeature) {
        return;
      }

      // Behavior 3: Click without Shift -> single selection (clear others)
      if (!shiftKey && clickedFeature) {
        // Clear all other selections, keep only clicked
        const otherFeatures = currentSelection.filter((f) => f !== clickedFeature);
        otherFeatures.forEach((f) => selectedCollection.remove(f));

        // Ensure clicked feature is in selection
        if (!currentSelection.includes(clickedFeature)) {
          selectedCollection.push(clickedFeature);
        }

        return;
      }
    });

    // Modify interaction, active only when selection exists
    const modify = new Modify({ features: selectedCollection, condition: (event) => primaryAction(event) && !drawing() });
    modify.setActive(selectedCollection.getLength() > 0);
    mapRef.current.addInteraction(modify);
    modifyRef.current = modify;

    // Save history before modification starts, and remember each polygon's geometry revision so
    // that the polygons whose corners really moved are marked as changed: without the mark, a
    // reshaped stored polygon is not part of the save.
    const revisions = new WeakMap<Feature<Geometry>, number>();
    modify.on("modifystart", (evt) => {
      saveHistory();
      evt.features.forEach((f) => revisions.set(f as Feature<Geometry>, f.getGeometry()?.getRevision() ?? 0));
    });
    modify.on("modifyend", (evt) => {
      evt.features.forEach((feature) => {
        const f = feature as Feature<Geometry>;
        if (f.getGeometry()?.getRevision() === revisions.get(f)) return;
        markChanged(f);
      });
    });

    // Unified selection update handler - updates both React state and modify interaction
    let addingMany = false;
    const updateSelection = () => {
      if (addingMany) return;
      const allFeatures = overlay.getSource()?.getFeatures() || [];
      const selectedFeatures = selectedCollection.getArray() as Feature<Geometry>[];

      // Update dt_selected property on all features for visual feedback
      allFeatures.forEach((f) => {
        f.set("dt_selected", selectedFeatures.includes(f));
      });

      // Update modify interaction active state
      modify.setActive(selectedFeatures.length > 0);

      // Update React state - THIS is what drives the toolbar
      setSelection([...selectedFeatures]); // Create new array to ensure React detects change

    };

    // Listen to selection changes
    selectedCollection.on(["add", "remove"], updateSelection);
    updateSelectionRef.current = () => {
      addingMany = false;
      updateSelection();
    };

    // A polygon that leaves the layer (an area edit, an AI outline being replaced, a merge) leaves
    // the selection too; otherwise Delete and the toolbar act on a polygon that is gone.
    const overlaySource = overlay.getSource();
    if (overlaySource) {
      sourceKeysRef.current = [
        overlaySource.on("removefeature", (e) => {
          if (e.feature && selectedCollection.getArray().includes(e.feature)) selectedCollection.remove(e.feature);
        }),
      ];
    }

    // Shift+drag draws a box that adds every polygon it touches. It stays off while a drawing,
    // AI box or area lasso is active; the editing map mode turns off the Shift+drag zoom.
    const dragBox = new DragBox({
      condition: (event) => shiftKeyOnly(event) && !drawing(),
    });
    dragBox.on("boxend", () => {
      const hits = featuresInBox(overlay.getSource()?.getFeatures() ?? [], dragBox.getGeometry().getExtent());
      const added = hits.filter((f) => !selectedCollection.getArray().includes(f));
      if (added.length === 0) return;
      addingMany = true;
      selectedCollection.extend(added);
      addingMany = false;
      updateSelection();
    });
    map.addInteraction(dragBox);
    dragBoxRef.current = dragBox;
    restoreMapModeRef.current = enterEditingMapMode(map);

    // If a feature becomes selected, clear any hover state
    selectedCollection.on(["add"], () => {
      if (hoveredFeatureRef.current) {
        hoveredFeatureRef.current.set("dt_hovered", false);
        hoveredFeatureRef.current = null;
      }
    });

    // Hover highlight handler - use feature properties instead of setStyle
    const handlePointerMove = (evt: MapBrowserEvent) => {
      if (!mapRef.current || !overlayLayerRef.current) return;
      let hitFeature: Feature<Geometry> | null = null;
      mapRef.current.forEachFeatureAtPixel(
        evt.pixel,
        (f, layer) => {
          if (layer === overlayLayerRef.current) {
            // Ignore temporary bbox features from AI segmentation
            try {
              if ((f as Feature<Geometry>).get && (f as Feature<Geometry>).get("dt_role") === "bbox") {
                return false;
              }
            } catch (e) {
              // ignore
            }
            hitFeature = f as Feature<Geometry>;
            return true;
          }
          return false;
        },
        { hitTolerance: 4 },
      );
      // Do not apply hover style for selected features
      if (hitFeature && selectedCollection.getArray().includes(hitFeature as unknown as Feature<Geometry>)) {
        hitFeature = null;
      }

      // Clear hover state from previous feature
      if (hoveredFeatureRef.current && hoveredFeatureRef.current !== hitFeature) {
        hoveredFeatureRef.current.set("dt_hovered", false);
        hoveredFeatureRef.current = null;
      }

      // Set hover state on new feature
      if (hitFeature && hoveredFeatureRef.current !== hitFeature) {
        hoveredFeatureRef.current = hitFeature as Feature<Geometry>;
        (hitFeature as Feature<Geometry>).set("dt_hovered", true);
      }
    };
    mapRef.current.on("pointermove", handlePointerMove);
    pointerMoveListenerRef.current = handlePointerMove;

    // Click outside to clear selection (keeps toolbar in sync)
    const handleMapClick = (evt: MapBrowserEvent) => {
      if (!mapRef.current || !overlayLayerRef.current || !selectRef.current) return;
      // If drawing, ignore (draw handles clicks)
      if (drawRef.current) return;

      let hitOverlay = false;
      mapRef.current.forEachFeatureAtPixel(
        evt.pixel,
        (_f, layer) => {
          if (layer === overlayLayerRef.current) {
            hitOverlay = true;
            return true;
          }
          return false;
        },
        { hitTolerance: 4 },
      );

      if (!hitOverlay) {
        const coll = selectRef.current.getFeatures();
        if (coll.getLength() > 0) {
          // Clear dt_selected from all features
          const allFeatures = overlayLayerRef.current?.getSource()?.getFeatures() || [];
          allFeatures.forEach((f) => f.set("dt_selected", false));

          coll.clear();
          setSelection([]);
          if (modifyRef.current) modifyRef.current.setActive(false);
          if (hoveredFeatureRef.current) {
            hoveredFeatureRef.current.set("dt_hovered", false);
            hoveredFeatureRef.current = null;
          }
        }
      }
    };
    mapRef.current.on("click", handleMapClick);
    clickListenerRef.current = handleMapClick;

    // Draw interaction created lazily on toggle
    setIsEditing(true);
  }, [ensureOverlay, isEditing, mapRef, saveHistory]);

  const stopEditing = useCallback(() => {
    if (!mapRef.current || !isEditing) return;

    // Remove interactions
    if (drawRef.current) {
      mapRef.current.removeInteraction(drawRef.current);
      drawRef.current = null;
    }
    if (modifyRef.current) {
      mapRef.current.removeInteraction(modifyRef.current);
      modifyRef.current = null;
    }
    if (selectRef.current) {
      mapRef.current.removeInteraction(selectRef.current);
      selectRef.current = null;
    }
    if (dragBoxRef.current) {
      mapRef.current.removeInteraction(dragBoxRef.current);
      dragBoxRef.current = null;
    }
    restoreMapModeRef.current?.();
    restoreMapModeRef.current = null;
    unByKey(sourceKeysRef.current);
    sourceKeysRef.current = [];
    updateSelectionRef.current = null;

    // Clear history (fresh start for next editing session)
    historyRef.current = [];
    setCanUndo(false);

    // Keep overlay for now; page unmount clears it. Clear selection/draw flags
    setSelection([]);
    setIsDrawing(false);
    setIsEditing(false);

    // Remove hover handler and reset hovered style
    if (pointerMoveListenerRef.current && mapRef.current) {
      mapRef.current.un("pointermove", pointerMoveListenerRef.current);
      pointerMoveListenerRef.current = null;
    }
    if (clickListenerRef.current && mapRef.current) {
      mapRef.current.un("click", clickListenerRef.current);
      clickListenerRef.current = null;
    }
    if (hoveredFeatureRef.current) {
      hoveredFeatureRef.current.set("dt_hovered", false);
      hoveredFeatureRef.current = null;
    }
    // Clear overlay features on exit to restore base layer visibility via listeners upstream
    if (overlayLayerRef.current) {
      const src = overlayLayerRef.current.getSource() as VectorSource<Feature<Geometry>> | null;
      src?.clear();
    }
  }, [isEditing, mapRef]);

  const toggleDraw = useCallback(
    (on?: boolean) => {
      if (!mapRef.current) {
        return;
      }
      ensureOverlay();

      const shouldEnable = typeof on === "boolean" ? on : !isDrawing;
      if (shouldEnable) {
        if (drawRef.current) {
          return;
        }
        const overlay = overlayLayerRef.current!;
        const source = overlay.getSource() as VectorSource<Feature<Geometry>> | null;

        // Style for the sketch (polygon being drawn) - very visible
        const sketchStyle = new Style({
          fill: new Fill({ color: "rgba(255, 200, 0, 0.05)" }), // Bright yellow-orange @ 60% - highly visible for labeling
          stroke: new Stroke({ color: palette.state.selected, width: 4 }), // Orange, thick stroke
        });

        // Click to place vertices, or hold Shift for freehand.
        const draw = new EditorPolygonDraw({
          source: (source as unknown as VectorSource)!,
          style: sketchStyle, // Apply bright style to sketch
        });
        mapRef.current.addInteraction(draw);
        drawRef.current = draw;
        setIsDrawing(true);

        // Save history when drawing starts (before new feature is added)
        draw.once("drawstart", () => {
          saveHistory();
          drawUndoPendingRef.current = true;
        });

        // Auto-exit draw mode after polygon completion
        draw.once("drawend", (evt) => {
          drawUndoPendingRef.current = false;
          const drawnFeature = evt.feature as Feature<Geometry> | undefined;
          if (drawnFeature) {
            drawnFeature.set("is_new", true);
          }

          // IMPORTANT: defer interaction removal to the next microtask.
          // Calling removeInteraction() during drawend triggers OL's
          // updateState_() → abortDrawing() which races with finishDrawing()
          // adding the feature to the source, leaving the layer stale on
          // some browsers.
          const drawToRemove = drawRef.current;
          drawRef.current = null;

          queueMicrotask(() => {
            if (mapRef.current && drawToRemove) {
              mapRef.current.removeInteraction(drawToRemove);
            }
            setIsDrawing(false);

            // Ensure the drawn feature is on the overlay source (safety net)
            const src = overlayLayerRef.current?.getSource();
            if (drawnFeature && src && !src.getFeatures().includes(drawnFeature)) {
              src.addFeature(drawnFeature);
            }
            src?.changed();
          });
        });
      } else {
        if (!drawRef.current) return;
        mapRef.current.removeInteraction(drawRef.current);
        drawRef.current = null;
        dropUnfinishedDrawStep();
        setIsDrawing(false);
      }
    },
    [dropUnfinishedDrawStep, ensureOverlay, isDrawing, mapRef, saveHistory],
  );

  const deleteSelected = useCallback(() => {
    const overlay = overlayLayerRef.current;
    const select = selectRef.current;
    if (!overlay || !select) return;
    const source = overlay.getSource() as VectorSource<Feature<Geometry>> | null;
    if (!source) return;

    // Save history before deleting
    saveHistory();

    const featuresToDelete = [...(select.getFeatures().getArray() as Feature<Geometry>[])];
    featuresToDelete.forEach((f) => source.removeFeature(f));
    select.getFeatures().clear();
    setSelection([]);
  }, [saveHistory]);

  const selectFeatures = useCallback((features: Feature<Geometry>[]) => {
    const select = selectRef.current;
    const source = overlayLayerRef.current?.getSource();
    if (!select || !source) return;
    const onLayer = new Set(source.getFeatures());
    const collection = select.getFeatures();
    collection.clear();
    collection.extend(features.filter((f) => onLayer.has(f)));
    updateSelectionRef.current?.();
  }, []);

  const clearSelection = useCallback(() => selectFeatures([]), [selectFeatures]);

  const mergeSelected = useCallback(() => {
    const overlay = overlayLayerRef.current;
    const select = selectRef.current;
    if (!overlay || !select) return;
    const source = overlay.getSource() as VectorSource<Feature<Geometry>> | null;
    if (!source) return;
    const selected = select.getFeatures().getArray() as Feature<Geometry>[];
    if (selected.length !== 2) {
      message.warning("Select exactly two polygons to merge.");
      return;
    }
    const [a, b] = selected;
    const ga = a.getGeometry();
    const gb = b.getGeometry();
    if (!ga || !gb) return;

    // Save history before merging
    saveHistory();

    // Union handles all cases: intersecting, containing, or separate polygons
    const merged = geomUnion(ga, gb);
    if (!merged) {
      message.error("Failed to merge polygons.");
      return;
    }
    // keep id from first feature, mark as modified for save detection
    const originalGeometryId = a.get("geometry_id");
    a.setGeometry(merged);
    a.set("is_modified", true);
    // Set replaces_geometry_id so backend knows to soft-delete the original
    if (originalGeometryId) {
      a.set("replaces_geometry_id", originalGeometryId);
    }
    source.removeFeature(b);
    select.getFeatures().clear();
    select.getFeatures().push(a);
    setSelection([a]);
  }, [saveHistory]);

  const clipSelected = useCallback(() => {
    const overlay = overlayLayerRef.current;
    const select = selectRef.current;
    if (!overlay || !select) return;
    const source = overlay.getSource() as VectorSource<Feature<Geometry>> | null;
    if (!source) return;
    const selected = select.getFeatures().getArray() as Feature<Geometry>[];
    if (selected.length !== 2) {
      message.warning("Select exactly two polygons to clip.");
      return;
    }
    const [a, b] = selected;
    const ga = a.getGeometry();
    const gb = b.getGeometry();
    if (!ga || !gb) return;

    // Without an overlap there is nothing to clip; the difference would be the whole polygon and
    // the smaller one would be deleted.
    if (!geomIntersects(ga, gb)) {
      message.info("These two polygons do not overlap, so there is nothing to clip.");
      return;
    }


    // Save history before clipping
    saveHistory();

    // Calculate areas to determine which is larger (in map projection units)
    // Both Polygon and MultiPolygon have getArea() method
    const areaA = ga instanceof Polygon || ga instanceof MultiPolygon ? ga.getArea() : 0;
    const areaB = gb instanceof Polygon || gb instanceof MultiPolygon ? gb.getArea() : 0;


    // Determine which is larger and which is smaller
    let larger, smaller, largerFeature, smallerFeature;
    if (areaA >= areaB) {
      larger = ga;
      smaller = gb;
      largerFeature = a;
      smallerFeature = b;
    } else {
      larger = gb;
      smaller = ga;
      largerFeature = b;
      smallerFeature = a;
    }

    // Subtract smaller polygon from larger polygon
    const clipped = geomDifference(larger, smaller);

    if (!clipped) {
      console.error("geomDifference returned null/undefined - polygons may not overlap");
      message.error("Failed to clip polygons. They may not overlap.");
      return;
    }


    // Update the larger polygon with clipped result, remove the smaller polygon
    const originalGeometryId = largerFeature.get("geometry_id");
    largerFeature.setGeometry(clipped);
    largerFeature.set("is_modified", true);
    // Set replaces_geometry_id so backend knows to soft-delete the original
    if (originalGeometryId) {
      largerFeature.set("replaces_geometry_id", originalGeometryId);
    }
    source.removeFeature(smallerFeature);
    select.getFeatures().clear();
    select.getFeatures().push(largerFeature);
    setSelection([largerFeature]);
    message.success("Smaller polygon clipped from larger polygon");
  }, [saveHistory]);

  // Cut hole / trim edges: user draws a polygon, then we subtract from single selected feature
  const cutHoleWithDrawn = useCallback(() => {
    if (!mapRef.current) return;
    ensureOverlay();
    const select = selectRef.current;
    if (!select) return;
    const selected = select.getFeatures().getArray() as Feature<Geometry>[];
    if (selected.length !== 1) {
      message.warning("Select a single polygon, then draw a shape to cut out or trim.");
      return;
    }
    const target = selected[0];
    const targetGeom = target.getGeometry();
    if (!targetGeom) return;

    // temporary draw for the hole/trim polygon
    if (drawRef.current) {
      mapRef.current.removeInteraction(drawRef.current);
      drawRef.current = null;
    }
    // Use a temporary in-memory source that is NOT the overlay
    const tempSource = new VectorSource<Feature<Geometry>>();

    // Style for the sketch (polygon being drawn) - very visible
    const sketchStyle = new Style({
      fill: new Fill({ color: "rgba(255, 200, 0, 0.6)" }), // Bright yellow-orange @ 60% - highly visible for labeling
      stroke: new Stroke({ color: palette.state.selected, width: 4 }), // Orange, thick stroke
    });

    // Click to place vertices, or hold Shift for freehand.
    const draw = new EditorPolygonDraw({
      source: tempSource as unknown as VectorSource,
      style: sketchStyle, // Apply bright style to sketch
    });
    mapRef.current.addInteraction(draw);
    drawRef.current = draw;
    setIsDrawing(true);

    draw.once("drawend", (evt) => {
      const cutFeature = evt.feature as Feature<Geometry>;
      const cutGeom = cutFeature.getGeometry();
      if (cutGeom) {

        if (!geomIntersects(targetGeom, cutGeom)) {
          message.info("The shape does not touch the selected polygon, so nothing was cut.");
          if (drawRef.current) {
            mapRef.current?.removeInteraction(drawRef.current);
            drawRef.current = null;
          }
          setIsDrawing(false);
          return;
        }

        // Save history before cutting
        saveHistory();

        // Perform difference operation - works for holes, edge trimming, and no-ops if no overlap
        const diff = geomDifference(targetGeom, cutGeom);

        if (!diff) {
          console.error("geomDifference returned null/undefined - polygon would be empty");
          message.error("Failed to cut polygon. Result would be empty.");
        } else {

          const overlay = overlayLayerRef.current;
          const source = overlay?.getSource() as VectorSource<Feature<Geometry>> | null;

          // Check if result is a MultiPolygon (polygon was split into multiple pieces)
          if (diff.getType() === "MultiPolygon" && source) {
            // Split into separate Polygon features
            const newFeatures: Feature<Geometry>[] = [];
            const multiPolygon = diff as MultiPolygon;
            const polygons = multiPolygon.getPolygons();

            polygons.forEach((polygon) => {
              const newFeature = new Feature({
                geometry: polygon,
              });

              // Copy properties from original feature
              newFeature.set("label_data", target.get("label_data"));
              newFeature.set("patch_id", target.get("patch_id"));

              newFeatures.push(newFeature);
            });

            // Remove original feature
            source.removeFeature(target);

            // Mark all new features as new (for save detection)
            newFeatures.forEach((f) => f.set("is_new", true));

            // Add all new features
            source.addFeatures(newFeatures);

            // Update selection to include all new features
            if (selectRef.current) {
              const selectedCollection = selectRef.current.getFeatures();
              selectedCollection.clear();
              newFeatures.forEach((f) => selectedCollection.push(f));

              // Update selection state and feature properties
              newFeatures.forEach((f) => f.set("dt_selected", true));
              setSelection(newFeatures);
            }

            message.success(`Polygon split into ${newFeatures.length} separate pieces!`);
          } else {
          // Single polygon result - update original feature
          const originalGeometryId = target.get("geometry_id");
          target.setGeometry(diff);
          target.set("is_modified", true);
          // Set replaces_geometry_id so backend knows to soft-delete the original
          // and create the modified version (prevents dual-layer issue)
          if (originalGeometryId) {
            target.set("replaces_geometry_id", originalGeometryId);
          }
          message.success("Polygon cut successfully!");
          }

          // Clear temp source; cut feature was never added to overlay
          tempSource.clear();
        }
      }
      if (drawRef.current) {
        mapRef.current?.removeInteraction(drawRef.current);
        drawRef.current = null;
      }
      setIsDrawing(false);
    });
  }, [ensureOverlay, mapRef, saveHistory]);

  const clearAll = useCallback(() => {
    const overlay = overlayLayerRef.current;
    if (!overlay) return;
    const source = overlay.getSource() as VectorSource<Feature<Geometry>> | null;
    // Remove edited ids from hidden set stored on overlay layer for unmasking
    try {
      const layerAny = overlay as unknown as { __hiddenIds?: Set<string | number> };
      if (layerAny.__hiddenIds) layerAny.__hiddenIds.clear();
    } catch (e) {
      // ignore
    }
    source?.clear();
    if (selectRef.current) selectRef.current.getFeatures().clear();
    setSelection([]);
    // A cleared editor starts over: undo must not bring back what was removed here.
    historyRef.current = [];
    setCanUndo(false);
  }, []);

  const setOverlayVisible = useCallback((visible: boolean) => {
    const overlay = overlayLayerRef.current;
    if (!overlay) return;
    overlay.setVisible(visible);
  }, []);

  // Cleanup overlay layer on unmount
  useEffect(() => {
    const map = mapRef.current;
    return () => {
      if (!map) return;
      if (pointerMoveListenerRef.current) {
        map.un("pointermove", pointerMoveListenerRef.current);
        pointerMoveListenerRef.current = null;
      }
      if (clickListenerRef.current) {
        map.un("click", clickListenerRef.current);
        clickListenerRef.current = null;
      }
      if (drawRef.current) map.removeInteraction(drawRef.current);
      if (modifyRef.current) map.removeInteraction(modifyRef.current);
      if (selectRef.current) map.removeInteraction(selectRef.current);
      if (overlayLayerRef.current) {
        try {
          map.removeLayer(overlayLayerRef.current);
        } catch (e) {
          // ignore
        }
        overlayLayerRef.current = null;
      }
    };
  }, [mapRef]);

  return useMemo(
    () => ({
      isEditing,
      startEditing,
      stopEditing,
      selection,
      isDrawing,
      toggleDraw,
      deleteSelected,
      selectFeatures,
      clearSelection,
      clearAll,
      getOverlayLayer: () => {
        const layer = (overlayLayerRef.current as unknown as VectorLayer<VectorSource>) || null;
        return layer;
      },
      setOverlayVisible,
      mergeSelected,
      clipSelected,
      cutHoleWithDrawn,
      undo,
      undoLastPoint,
      canUndo,
      saveHistorySnapshot: saveHistory,
      resetHistory,
    }),
    [
      clearAll,
      deleteSelected,
      selectFeatures,
      clearSelection,
      isDrawing,
      isEditing,
      selection,
      startEditing,
      stopEditing,
      toggleDraw,
      setOverlayVisible,
      mergeSelected,
      clipSelected,
      cutHoleWithDrawn,
      undo,
      undoLastPoint,
      canUndo,
      saveHistory,
      resetHistory,
    ],
  );
}
