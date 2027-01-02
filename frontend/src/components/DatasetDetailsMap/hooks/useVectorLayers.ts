import { useEffect, useRef, useCallback, useState } from "react";
import type { Map as OLMap } from "ol";
import VectorTileLayer from "ol/layer/VectorTile";
import { Style, Stroke } from "ol/style";
import type { FeatureLike } from "ol/Feature";
import { palette } from "../../../theme/palette";

import { createDeadwoodVectorLayer, createForestCoverVectorLayer } from "../createVectorLayer";

export interface UseVectorLayersOptions {
	/** Map instance */
	map: OLMap | null;
	/** Deadwood label ID */
	deadwoodLabelId?: number | null;
	/** Forest cover label ID */
	forestCoverLabelId?: number | null;
	/** Whether forest cover is done processing */
	isForestCoverDone?: boolean;
	/** Enable correction styling (color-coded by status) */
	showCorrectionStyling?: boolean;
	/** Filter by correction status: 'all' shows everything including deleted, 'pending' shows only pending */
	filterCorrectionStatus?: string | null;
	/** Visibility control function - called to get current visibility state */
	getDeadwoodVisible?: () => boolean;
	/** Visibility control function */
	getForestCoverVisible?: () => boolean;
	/** Layer opacity */
	opacity?: number;
}

export interface UseVectorLayersReturn {
	/** Deadwood MVT layer */
	deadwoodLayer: VectorTileLayer | null;
	/** Forest cover MVT layer */
	forestCoverLayer: VectorTileLayer | null;
	/** Selection layer for hover effects */
	selectionLayer: VectorTileLayer | null;
	/** Currently hovered label ID */
	hoveredLabelId: number | null;
	/** Set hovered label ID (for external control) */
	setHoveredLabelId: (id: number | null) => void;
	/** Refresh all vector layers */
	refresh: () => void;
	/** Set deadwood visibility */
	setDeadwoodVisible: (visible: boolean) => void;
	/** Set forest cover visibility */
	setForestCoverVisible: (visible: boolean) => void;
	/** Set layer opacity */
	setLayerOpacity: (opacity: number) => void;
}

/**
 * Hook for managing vector tile layers (deadwood + forest cover)
 * 
 * Creates and manages:
 * - Deadwood MVT layer with correction styling
 * - Forest cover MVT layer with correction styling
 * - Selection layer for hover highlighting
 * - Visibility and opacity controls
 */
export function useVectorLayers({
	map,
	deadwoodLabelId,
	forestCoverLabelId,
	isForestCoverDone = false,
	showCorrectionStyling = true,
	filterCorrectionStatus,
	getDeadwoodVisible,
	getForestCoverVisible,
	opacity = 1,
}: UseVectorLayersOptions): UseVectorLayersReturn {
	const deadwoodLayerRef = useRef<VectorTileLayer | null>(null);
	const forestCoverLayerRef = useRef<VectorTileLayer | null>(null);
	const selectionLayerRef = useRef<VectorTileLayer | null>(null);
	const hoveredLabelIdRef = useRef<number | null>(null);
	const [deadwoodLayer, setDeadwoodLayer] = useState<VectorTileLayer | null>(null);
	const [forestCoverLayer, setForestCoverLayer] = useState<VectorTileLayer | null>(null);

	// Set hovered label ID (triggers style update when it changes)
	const setHoveredLabelId = useCallback((id: number | null) => {
		if (hoveredLabelIdRef.current === id) return;
		hoveredLabelIdRef.current = id;
		// Force style update on selection layer
		if (selectionLayerRef.current) {
			selectionLayerRef.current.changed();
		}
	}, []);

	// Each layer is built on its own, so one label arriving (or being switched) never
	// rebuilds the other layer. Labels can arrive after the map, so the layers are also
	// kept in state: the hover and click handlers attach once a layer exists.
	useEffect(() => {
		if (!map || !deadwoodLabelId) return;

		const layer = createDeadwoodVectorLayer(deadwoodLabelId, { showCorrectionStyling, filterCorrectionStatus });
		layer.setZIndex(13);
		layer.setVisible(getDeadwoodVisible?.() ?? true);
		layer.setOpacity(opacity);
		map.addLayer(layer);
		deadwoodLayerRef.current = layer;
		setDeadwoodLayer(layer);

		// Selection layer for hover (shares source with deadwood)
		const selection = new VectorTileLayer({
			source: layer.getSource()!,
			style: (feature: FeatureLike) => {
				if (hoveredLabelIdRef.current !== null && feature.get("id") === hoveredLabelIdRef.current) {
					return new Style({
						stroke: new Stroke({ color: palette.state.hover, width: 3 }),
					});
				}
				return undefined;
			},
			renderMode: "vector",
			renderBuffer: 512,
		});
		selection.setZIndex(14);
		map.addLayer(selection);
		selectionLayerRef.current = selection;

		return () => {
			map.removeLayer(selection);
			selectionLayerRef.current = null;
			map.removeLayer(layer);
			layer.getSource()?.dispose();
			deadwoodLayerRef.current = null;
			setDeadwoodLayer(null);
		};
	// Note: the visibility getter and opacity are only read for the initial state;
	// updates are handled by the separate effects below
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [map, deadwoodLabelId, showCorrectionStyling, filterCorrectionStatus]);

	useEffect(() => {
		if (!map || !forestCoverLabelId || !isForestCoverDone) return;

		const layer = createForestCoverVectorLayer(forestCoverLabelId, { showCorrectionStyling, filterCorrectionStatus });
		layer.setZIndex(12);
		layer.setVisible(getForestCoverVisible?.() ?? true);
		layer.setOpacity(opacity);
		map.addLayer(layer);
		forestCoverLayerRef.current = layer;
		setForestCoverLayer(layer);

		return () => {
			map.removeLayer(layer);
			layer.getSource()?.dispose();
			forestCoverLayerRef.current = null;
			setForestCoverLayer(null);
		};
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [map, forestCoverLabelId, isForestCoverDone, showCorrectionStyling, filterCorrectionStatus]);

	// Visibility controls
	const setDeadwoodVisible = useCallback((visible: boolean) => {
		deadwoodLayerRef.current?.setVisible(visible);
	}, []);

	const setForestCoverVisible = useCallback((visible: boolean) => {
		forestCoverLayerRef.current?.setVisible(visible);
	}, []);

	const setLayerOpacity = useCallback((newOpacity: number) => {
		deadwoodLayerRef.current?.setOpacity(newOpacity);
		forestCoverLayerRef.current?.setOpacity(newOpacity);
	}, []);

	// Update visibility when control functions return different values
	useEffect(() => {
		if (getDeadwoodVisible && deadwoodLayerRef.current) {
			deadwoodLayerRef.current.setVisible(getDeadwoodVisible());
		}
	}, [getDeadwoodVisible]);

	useEffect(() => {
		if (getForestCoverVisible && forestCoverLayerRef.current) {
			forestCoverLayerRef.current.setVisible(getForestCoverVisible());
		}
	}, [getForestCoverVisible]);

	// Update opacity
	useEffect(() => {
		deadwoodLayerRef.current?.setOpacity(opacity);
		forestCoverLayerRef.current?.setOpacity(opacity);
	}, [opacity]);

	// Refresh layers - clear cache first to force immediate reload
	const refresh = useCallback(() => {
		const deadwoodSource = deadwoodLayerRef.current?.getSource();
		const forestCoverSource = forestCoverLayerRef.current?.getSource();

		// Clear tile cache before refresh to prevent stale tiles showing
		// alongside new data (fixes "dual layer" issue after edits)
		if (deadwoodSource) {
			deadwoodSource.clear();
			deadwoodSource.refresh();
		}
		if (forestCoverSource) {
			forestCoverSource.clear();
			forestCoverSource.refresh();
		}
	}, []);

	return {
		deadwoodLayer,
		forestCoverLayer,
		selectionLayer: selectionLayerRef.current,
		hoveredLabelId: hoveredLabelIdRef.current,
		setHoveredLabelId,
		refresh,
		setDeadwoodVisible,
		setForestCoverVisible,
		setLayerOpacity,
	};
}
