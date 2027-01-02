import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { message, Modal } from "antd";
import { useNavigate } from "react-router-dom";
import GeoJSON from "ol/format/GeoJSON";
import type { Map as OLMap } from "ol";
import type TileLayerWebGL from "ol/layer/WebGLTile.js";
import type { Feature } from "ol";
import type { Geometry } from "ol/geom";
import type { User } from "@supabase/supabase-js";

import usePolygonEditor from "./usePolygonEditor";
import useAISegmentation from "./useAISegmentation";
import { useAreaTools, type AreaAction } from "./useAreaTools";
import { addArea } from "../utils/areaEdits";
import {
  usePredictionLabel,
  useLoadGeometriesForEditing,
  useSaveCorrections,
  buildSavePayload,
  type LayerType,
} from "./useSaveCorrections";
import { useDatasetLabelTypes } from "./useDatasetLabelTypes";
import { trackAppEvent } from "../utils/analytics";

interface UseDatasetEditingOptions {
  datasetId: number | undefined;
  user: User | null;
}

type EditDebugEvent = {
  ts: string;
  datasetId: number | undefined;
  phase: string;
  details?: Record<string, unknown>;
};


declare global {
  interface Window {
    __DT_EDIT_DEBUG_EVENTS__?: EditDebugEvent[];
    __DT_EDIT_DEBUG_ENABLED__?: boolean;
  }
}

export function useDatasetEditing({ datasetId, user }: UseDatasetEditingOptions) {
  const navigate = useNavigate();
  const geoJson = useMemo(() => new GeoJSON(), []);

  const emitDebugEvent = useCallback((phase: string, details?: Record<string, unknown>) => {
    if (typeof window === "undefined") return;
    const event: EditDebugEvent = {
      ts: new Date().toISOString(),
      datasetId,
      phase,
      details,
    };
    if (!window.__DT_EDIT_DEBUG_EVENTS__) {
      window.__DT_EDIT_DEBUG_EVENTS__ = [];
    }
    window.__DT_EDIT_DEBUG_EVENTS__.push(event);
    // Keep bounded history
    if (window.__DT_EDIT_DEBUG_EVENTS__.length > 500) {
      window.__DT_EDIT_DEBUG_EVENTS__.shift();
    }
    if (import.meta.env.DEV || window.__DT_EDIT_DEBUG_ENABLED__) {
      console.debug(`[DT_EDIT_DEBUG] ${JSON.stringify(event)}`);
    }
  }, [datasetId]);

  // State
  const [isEditing, setIsEditing] = useState(false);
  const [editingLayerType, setEditingLayerType] = useState<LayerType | null>(null);
  const [initialFeatures, setInitialFeatures] = useState<Feature<Geometry>[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // Refs
  const mapRef = useRef<OLMap | null>(null);
  const orthoLayerRef = useRef<TileLayerWebGL | null>(null);
  const hasLoadedFeatures = useRef(false);
  // When the current editing session started. Polygons loaded before it are not used: the cache can
  // still hold the polygons from before the last save, or polygons a cancelled session changed in
  // place, and saving against those reports conflicts or stores polygons twice.
  const editStartedAt = useRef(0);
  // A second save while one runs (double click, or Save plus Ctrl/Cmd+S) would store the
  // same polygons twice, so it is ignored.
  const saveInFlight = useRef(false);

  // Hooks for data
  const { deadwood: deadwoodLabel, forestCover: forestCoverLabel } = useDatasetLabelTypes({
    datasetId,
    enabled: !!datasetId,
  });

  const { data: predictionLabel } = usePredictionLabel(datasetId, editingLayerType);
  const { data: loadedGeometries, dataUpdatedAt: geometriesLoadedAt } = useLoadGeometriesForEditing(
    predictionLabel?.id,
    editingLayerType,
  );
  const saveCorrections = useSaveCorrections();

  // Editor hooks
  const editor = usePolygonEditor({
    mapRef: mapRef as React.MutableRefObject<OLMap | null>,
    layerType: editingLayerType,
  });
  const ai = useAISegmentation({
    mapRef: mapRef as React.MutableRefObject<OLMap | null>,
    getOrthoLayer: () => orthoLayerRef.current ?? undefined,
    getTargetVectorSource: () => editor.getOverlayLayer()?.getSource() ?? undefined,
    onBeforeAddFeatures: editor.saveHistorySnapshot,
    onFinish: editor.selectFeatures,
  });
  const disableAI = ai.disable;
  const areaTools = useAreaTools({
    mapRef: mapRef as React.MutableRefObject<OLMap | null>,
    getTargetSource: () => editor.getOverlayLayer()?.getSource(),
    onBeforeChange: editor.saveHistorySnapshot,
    findInArea: ai.findInArea,
  });
  const { cancel: cancelAreaTool, discardPreview } = areaTools;

  // Text for "Find in area"; follows the layer until the user types their own.
  const [findPrompt, setFindPrompt] = useState("");
  // Polygons copied from the other layer, merged in once that layer has loaded.
  const pendingCopyRef = useRef<Geometry[]>([]);
  const findPromptText = findPrompt || (editingLayerType === "deadwood" ? "dead tree" : "tree");

  // Only one tool works the map at a time: starting one ends the others (an AI outline is kept
  // as it is), so clicks never place vertices for two tools at once.
  const toggleDraw = useCallback(() => {
    if (editor.isDrawing) {
      editor.toggleDraw(false);
      return;
    }
    if (ai.isActive) ai.finish();
    cancelAreaTool();
    editor.toggleDraw(true);
  }, [ai, cancelAreaTool, editor]);

  const toggleAI = useCallback(() => {
    // While the AI works, its result would be dropped; the key waits for it.
    if (ai.isProcessing) return;
    if (ai.isActive) {
      ai.finish();
      return;
    }
    editor.toggleDraw(false);
    cancelAreaTool();
    discardPreview();
    editor.clearSelection();
    ai.enable();
  }, [ai, cancelAreaTool, discardPreview, editor]);

  const startAreaTool = useCallback((kind: AreaAction) => {
    if (ai.isProcessing) return;
    if (ai.isActive) ai.finish();
    editor.toggleDraw(false);
    areaTools.start(kind, kind === "find" ? findPromptText : "");
  }, [ai, areaTools, editor, findPromptText]);

  const cutHole = useCallback(() => {
    if (ai.isActive) ai.finish();
    cancelAreaTool();
    editor.cutHoleWithDrawn();
  }, [ai, cancelAreaTool, editor]);

  /** Deletes the selection; in AI mode it deletes the outline being shaped. */
  const deleteSelected = useCallback(() => {
    if (ai.isActive) {
      if (!ai.hasOutline) return;
      ai.finish(); // selects the outline
    }
    editor.deleteSelected();
  }, [ai, editor]);

  /** Esc: stops the running tool and keeps what it made; with no tool running, clears the selection. */
  const stopCurrentTool = useCallback(() => {
    if (ai.isActive) {
      ai.finish();
    } else if (editor.isDrawing) {
      editor.toggleDraw(false);
    } else if (areaTools.action) {
      cancelAreaTool();
    } else if (!areaTools.preview) {
      editor.clearSelection();
    }
  }, [ai, areaTools.action, areaTools.preview, cancelAreaTool, editor]);

  // Derived state
  const hasDeadwood = !!deadwoodLabel.data?.id;
  const hasForestCover = !!forestCoverLabel.data?.id;

  // Map ready callbacks
  const handleMapReady = useCallback((map: OLMap) => {
    mapRef.current = map;
  }, []);

  const handleOrthoLayerReady = useCallback((layer: TileLayerWebGL) => {
    orthoLayerRef.current = layer;
  }, []);

  // Start editing
  const handleStartEditing = useCallback(
    (layerType: LayerType) => {
      emitDebugEvent("start-editing:requested", {
        layerType,
        hasUser: !!user,
        hasMap: !!mapRef.current,
        hasDeadwood,
        hasForestCover,
      });
      if (!user) {
        message.info("Please login to edit predictions");
        navigate("/sign-in");
        return;
      }
      editStartedAt.current = Date.now();
      setEditingLayerType(layerType);
      setIsEditing(true);
      if (datasetId) {
        trackAppEvent("edit_started", {
          dataset_id: datasetId,
          layer_type: layerType,
        });
      }
      editor.startEditing();
      const overlaySource = editor.getOverlayLayer()?.getSource();
      emitDebugEvent("start-editing:after-editor-start", {
        layerType,
        hasMap: !!mapRef.current,
        hasOverlayLayer: !!editor.getOverlayLayer(),
        hasOverlaySource: !!overlaySource,
        overlayFeatureCount: overlaySource?.getFeatures()?.length ?? null,
      });
    },
    [datasetId, user, navigate, editor, emitDebugEvent, hasDeadwood, hasForestCover]
  );

  /** Ends AI, area drawing and any search preview; unlocks the map. */
  const stopTools = useCallback(() => {
    disableAI();
    cancelAreaTool();
    discardPreview();
  }, [disableAI, cancelAreaTool, discardPreview]);

  /** Whether the editor holds changes that a save would store. */
  const hasUnsavedChanges = useCallback(() => {
    const current = editor.getOverlayLayer()?.getSource()?.getFeatures() ?? [];
    const { deletions, additions } = buildSavePayload(initialFeatures, current, geoJson);
    return deletions.length > 0 || additions.length > 0;
  }, [editor, initialFeatures, geoJson]);

  // Cancel editing
  const cancelEditingNow = useCallback(() => {
    if (datasetId && editingLayerType) {
      trackAppEvent("edit_cancelled", {
        dataset_id: datasetId,
        layer_type: editingLayerType,
      });
    }
    stopTools();
    editor.stopEditing();
    editor.getOverlayLayer()?.getSource()?.clear();
    setIsEditing(false);
    setEditingLayerType(null);
    setInitialFeatures([]);
    message.info("Editing cancelled");
  }, [datasetId, editingLayerType, editor, stopTools]);

  /** Cancel asks first when there is unsaved work; cancelling drops it for good. */
  const handleCancelEditing = useCallback(() => {
    if (!hasUnsavedChanges()) {
      cancelEditingNow();
      return;
    }
    Modal.confirm({
      title: "Discard your unsaved changes?",
      content: "Polygons you drew, changed or deleted since the last save will be lost.",
      okText: "Discard changes",
      okButtonProps: { danger: true },
      cancelText: "Keep editing",
      onOk: cancelEditingNow,
    });
  }, [cancelEditingNow, hasUnsavedChanges]);

  // Closing or reloading the tab with unsaved work asks the browser to confirm.
  useEffect(() => {
    if (!isEditing) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedChanges()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isEditing, hasUnsavedChanges]);

  /**
   * Saves the active layer's changes and keeps editing. Returns false when the save failed or
   * another save is still running, true when it was saved or there was nothing to save.
   */
  const saveCurrentLayer = useCallback(async ({ quiet = false } = {}): Promise<boolean> => {
    if (!predictionLabel || !editingLayerType || !user?.id || !datasetId) return false;
    // A double click on Save, or Save plus Ctrl/Cmd+S, must not send the same additions twice.
    if (saveInFlight.current) return false;

    saveInFlight.current = true;
    setIsSaving(true);
    try {
      const currentFeatures = editor.getOverlayLayer()?.getSource()?.getFeatures() || [];
      emitDebugEvent("save:before-diff", {
        labelId: predictionLabel.id,
        layerType: editingLayerType,
        initialCount: initialFeatures.length,
        currentCount: currentFeatures.length,
        hasOverlayLayer: !!editor.getOverlayLayer(),
        hasOverlaySource: !!editor.getOverlayLayer()?.getSource(),
      });
      const { deletions, additions } = buildSavePayload(initialFeatures, currentFeatures, geoJson);
      emitDebugEvent("save:after-diff", {
        deletions: deletions.length,
        additions: additions.length,
      });

      if (deletions.length === 0 && additions.length === 0) {
        if (!quiet) message.info("No changes to save");
        return true;
      }

      const result = await saveCorrections.mutateAsync({
        datasetId,
        labelId: predictionLabel.id,
        layerType: editingLayerType,
        deletions,
        additions,
      });
      emitDebugEvent("save:rpc-result", {
        success: result.success,
        message: result.message,
        conflictCount: result.conflict_ids?.length ?? 0,
      });

      if (!result.success) {
        if (result.conflict_ids && result.conflict_ids.length > 0) {
          message.error(
            `Conflict on ${result.conflict_ids.length} polygons: another save changed them. Cancel and reopen the editor to load the latest version.`,
          );
        } else {
          message.error(result.message);
        }
        return false;
      }

      message.success("Corrections saved successfully!");
      trackAppEvent("edit_saved", {
        dataset_id: datasetId,
        layer_type: editingLayerType,
      });
      setRefreshKey((k) => k + 1);
      return true;
    } catch (error) {
      console.error("Failed to save corrections:", error);
      const errorMsg = error instanceof Error ? error.message : "unknown";
      emitDebugEvent("save:error", { message: errorMsg });

      if (errorMsg.includes("Session expired") || errorMsg.includes("JWT")) {
        message.error("Your session expired. Please sign in again and retry.");
      } else {
        message.error("Failed to save corrections");
      }
      return false;
    } finally {
      saveInFlight.current = false;
      setIsSaving(false);
    }
  }, [predictionLabel, editingLayerType, user?.id, datasetId, editor, initialFeatures, geoJson, saveCorrections, emitDebugEvent]);

  // Save edits and leave editing
  const handleSaveEdits = useCallback(async () => {
    if (!(await saveCurrentLayer())) return;
    stopTools();
    editor.stopEditing();
    editor.getOverlayLayer()?.getSource()?.clear();
    setIsEditing(false);
    setEditingLayerType(null);
    setInitialFeatures([]);
  }, [saveCurrentLayer, stopTools, editor]);

  /**
   * Switches the session to the other prediction layer: saves the active one first, then loads
   * the other. `copy` polygons are merged into the new layer as one undo step.
   */
  const switchLayer = useCallback(async (target: LayerType, copy: Geometry[] = []) => {
    if (!isEditing || isSaving || target === editingLayerType) return;
    if (ai.isProcessing) {
      message.info("Wait for the AI to finish before switching layers.");
      return;
    }
    if (target === "deadwood" ? !hasDeadwood : !hasForestCover) {
      message.info(`This dataset has no ${target === "deadwood" ? "deadwood" : "tree cover"} layer.`);
      return;
    }
    if (!(await saveCurrentLayer({ quiet: true }))) return;
    stopTools();
    pendingCopyRef.current = copy;
    hasLoadedFeatures.current = false;
    // The other layer counts as a new editing session: only a list fetched from now on is edited.
    editStartedAt.current = Date.now();
    // Start the new layer clean: no features, selection or undo steps from the old one.
    editor.clearAll();
    setInitialFeatures([]);
    setFindPrompt("");
    setEditingLayerType(target);
  }, [isEditing, isSaving, editingLayerType, hasDeadwood, hasForestCover, ai.isProcessing, saveCurrentLayer, stopTools, editor]);

  /** Copies the selected polygons into the other layer and switches to it. */
  const copySelectionToOtherLayer = useCallback(() => {
    const copies = editor.selection.map((f) => f.getGeometry()?.clone()).filter((g): g is Geometry => !!g);
    if (copies.length === 0 || !editingLayerType) {
      message.info("Select the polygons to copy first.");
      return;
    }
    void switchLayer(editingLayerType === "deadwood" ? "forest_cover" : "deadwood", copies);
  }, [editor.selection, editingLayerType, switchLayer]);

  // Load geometries into editor when editing starts
  useEffect(() => {
    if (
      isEditing &&
      loadedGeometries &&
      geometriesLoadedAt >= editStartedAt.current &&
      editingLayerType &&
      mapRef.current &&
      !hasLoadedFeatures.current
    ) {
      emitDebugEvent("load-geometries:effect-enter", {
        layerType: editingLayerType,
        loadedCount: loadedGeometries.length,
        hasMap: !!mapRef.current,
        hasLoadedFeatures: hasLoadedFeatures.current,
        hasOverlayLayer: !!editor.getOverlayLayer(),
        hasOverlaySource: !!editor.getOverlayLayer()?.getSource(),
      });

      // Clone features for diff calculation
      const clonedFeatures = loadedGeometries.map((f) => {
        const clone = f.clone();
        clone.set("geometry_id", f.get("geometry_id"));
        clone.set("updated_at", f.get("updated_at"));
        return clone;
      });

      // Load into editor overlay
      const overlaySource = editor.getOverlayLayer()?.getSource();
      if (overlaySource) {
        hasLoadedFeatures.current = true;
        // Only with the polygons on the layer: a save counts every one missing there as deleted.
        setInitialFeatures(clonedFeatures);
        // Polygons drawn while the list was still loading are kept; they are saved as additions.
        const drawnWhileLoading = overlaySource
          .getFeatures()
          .filter((f) => f.get("is_new") === true && f.get("dt_role") !== "bbox");
        // They stay on the layer rather than being cleared and added back: removing them would end
        // an AI outline that is still being refined.
        overlaySource
          .getFeatures()
          .filter((f) => !drawnWhileLoading.includes(f))
          .forEach((f) => overlaySource.removeFeature(f));
        overlaySource.addFeatures(loadedGeometries);
        editor.resetHistory();
        const copies = pendingCopyRef.current;
        pendingCopyRef.current = [];
        if (copies.length > 0) {
          editor.saveHistorySnapshot();
          for (const geometry of copies) {
            const edit = addArea(overlaySource.getFeatures() as Feature<Geometry>[], geometry);
            edit.removed.forEach((f) => overlaySource.removeFeature(f));
            overlaySource.addFeatures(edit.added);
          }
          message.success(`Copied ${copies.length} polygons. Save to keep them.`);
        }
        emitDebugEvent("load-geometries:overlay-populated", {
          loadedCount: loadedGeometries.length,
          overlayCount: overlaySource.getFeatures().length,
        });
      } else {
        emitDebugEvent("load-geometries:overlay-missing-window", {
          loadedCount: loadedGeometries.length,
          note: "Overlay source missing; polygons not loaded into the editor",
        });
      }
    }
    if (!isEditing) {
      hasLoadedFeatures.current = false;
      emitDebugEvent("load-geometries:editing-stopped");
    }
  }, [isEditing, loadedGeometries, geometriesLoadedAt, editingLayerType, editor, emitDebugEvent]);

  // Keyboard shortcuts
  useEffect(() => {
    if (!isEditing) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isTextField(e.target)) return;

      // Undo: Ctrl/Cmd+Z. While drawing it takes back the last vertex.
      if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        if (editor.undoLastPoint()) return;
        if (editor.canUndo) editor.undo();
        return;
      }

      // Save: Ctrl/Cmd+S
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        handleSaveEdits();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "Escape") {
        stopCurrentTool();
        return;
      }

      switch (e.key.toLowerCase()) {
        case "1":
          e.preventDefault();
          void switchLayer("deadwood");
          break;
        case "2":
          e.preventDefault();
          void switchLayer("forest_cover");
          break;
        case "q":
          e.preventDefault();
          startAreaTool("add");
          break;
        case "e":
          e.preventDefault();
          startAreaTool("remove");
          break;
        case "f":
          e.preventDefault();
          startAreaTool("find");
          break;
        case "t":
          if (editor.selection?.length > 0) {
            e.preventDefault();
            copySelectionToOtherLayer();
          }
          break;
        case "s":
          e.preventDefault();
          toggleAI();
          break;
        case "a":
          e.preventDefault();
          toggleDraw();
          break;
        case "c":
          if (editor.selection?.length === 1) {
            e.preventDefault();
            cutHole();
          }
          break;
        case "d":
        case "delete":
        case "backspace":
          if (editor.selection?.length > 0 || ai.hasOutline) {
            e.preventDefault();
            deleteSelected();
          }
          break;
        case "g":
          if (editor.selection?.length === 2) {
            e.preventDefault();
            editor.mergeSelected();
          }
          break;
        case "x":
          if (editor.selection?.length === 2) {
            e.preventDefault();
            editor.clipSelected();
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isEditing, editor, ai, switchLayer, copySelectionToOtherLayer, handleSaveEdits, stopCurrentTool, startAreaTool, toggleAI, toggleDraw, cutHole, deleteSelected]);

  return {
    // State
    isEditing,
    editingLayerType,
    isSaving,
    refreshKey,

    // Layer availability
    hasDeadwood,
    hasForestCover,

    // Editor instances
    editor,
    ai,
    areaTools,
    findPrompt: findPromptText,
    setFindPrompt,

    // Callbacks
    handleMapReady,
    handleOrthoLayerReady,
    handleStartEditing,
    handleCancelEditing,
    handleSaveEdits,
    switchLayer,
    copySelectionToOtherLayer,
    tools: { toggleDraw, toggleAI, startAreaTool, cutHole, deleteSelected, stopCurrentTool },
  };
}

/** Typing in a text field must not trigger editor keys; a focused button, radio or switch must. */
function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return !["radio", "checkbox", "button", "submit", "reset", "range", "color"].includes(target.type);
}
