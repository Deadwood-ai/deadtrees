import { useRef, forwardRef, useImperativeHandle, useCallback, useState } from "react";
import type { Map as OLMap } from "ol";
import type TileLayerWebGL from "ol/layer/WebGLTile.js";

import { IDataset } from "../../types/dataset";
import DatasetAuditMap, { DatasetAuditMapHandle } from "./DatasetAuditMap";
import { AOIToolbarState } from "../DatasetDetailsMap/hooks/useAOIEditor";
import DatasetLayerControlPanel from "../DatasetDetailsMap/DatasetLayerControlPanel";
import { useDatasetDetailsMap } from "../../hooks/useDatasetDetailsMapProvider";
import { useDatasetLabelTypes } from "../../hooks/useDatasetLabelTypes";
import { MAP_FLOATING_TOP_CLASS } from "../../theme/mapLayout";
import { hasForestCoverPredictionOutput } from "../../utils/predictionAvailability";
import AuditCheckMap, { type IAuditCheckMapProps } from "./checks/AuditCheckMap";
import MapMeasure from "./MapMeasure";
import type { IShownPredictions } from "./useShownPredictions";

interface AuditMapWithControlsProps {
	dataset: IDataset;
	onAOIChange: (geometry: GeoJSON.MultiPolygon | GeoJSON.Polygon | null) => void;
	onToolbarStateChange: (state: AOIToolbarState) => void;
	/** the open audit section's map mode */
	checkMap: IAuditCheckMapProps;
	/** which model's prediction each layer shows, picked in the layer panel or a prediction step */
	predictions: IShownPredictions;
}

export interface AuditMapWithControlsHandle {
	// Map utilities
	refreshVectorLayers: () => void;
	zoomToExtent: (minLon: number, minLat: number, maxLon: number, maxLat: number, padding?: number) => void;
	flashLocation: (lon: number, lat: number) => void;

	// AOI editing methods
	startDrawing: () => void;
	cancelDrawing: () => void;
	startEditing: () => void;
	saveEditing: () => void;
	cancelEditing: () => void;
	addAnotherPolygon: () => void;
	deleteAOI: () => void;
	deleteSelectedPolygon: () => void;
	mergeSelectedPolygons: () => void;
	clipSelectedPolygons: () => void;
	cutSelectedPolygon: () => void;
	undoAOIChange: () => void;
}

/**
 * The audit detail view's map: the layers and their controls, the AOI editor and the open step's
 * check. Suggested edits and editing the predictions live on the Edits & flags page.
 */
const AuditMapWithControls = forwardRef<AuditMapWithControlsHandle, AuditMapWithControlsProps>(
	({ dataset, onAOIChange, onToolbarStateChange, checkMap, predictions }, ref) => {
		const mapRef = useRef<DatasetAuditMapHandle>(null);

		// Get layer control state from context
		const {
			layerControl,
			setMapStyle,
			setShowForestCover,
			setShowDeadwood,
			setShowDroneImagery,
			setShowAOI,
			setLayerOpacity,
		} = useDatasetDetailsMap();

		// Check if labels exist
		const { deadwood, forestCover } = useDatasetLabelTypes({
			datasetId: dataset?.id,
			enabled: !!dataset?.id,
		});

		const hasDeadwood = !!deadwood.data?.id;
		const hasForestCover = !!forestCover.data?.id && hasForestCoverPredictionOutput(dataset);

		// Expose methods to parent - delegate to mapRef
		useImperativeHandle(ref, () => ({
			// Map utilities
			refreshVectorLayers: () => mapRef.current?.refreshVectorLayers(),
			zoomToExtent: (minLon: number, minLat: number, maxLon: number, maxLat: number, padding?: number) =>
				mapRef.current?.zoomToExtent(minLon, minLat, maxLon, maxLat, padding),
			flashLocation: (lon: number, lat: number) => mapRef.current?.flashLocation(lon, lat),

			// AOI editing methods
			startDrawing: () => mapRef.current?.startDrawing(),
			cancelDrawing: () => mapRef.current?.cancelDrawing(),
			startEditing: () => mapRef.current?.startEditing(),
			saveEditing: () => mapRef.current?.saveEditing(),
			cancelEditing: () => mapRef.current?.cancelEditing(),
			addAnotherPolygon: () => mapRef.current?.addAnotherPolygon(),
			deleteAOI: () => mapRef.current?.deleteAOI(),
			deleteSelectedPolygon: () => mapRef.current?.deleteSelectedPolygon(),
			mergeSelectedPolygons: () => mapRef.current?.mergeSelectedPolygons(),
			clipSelectedPolygons: () => mapRef.current?.clipSelectedPolygons(),
			cutSelectedPolygon: () => mapRef.current?.cutSelectedPolygon(),
			undoAOIChange: () => mapRef.current?.undoAOIChange(),
		}), []);

		// The OpenLayers map and drone layer for the check modes; the state only signals readiness.
		const olMapRef = useRef<OLMap | null>(null);
		const orthoLayerRef = useRef<TileLayerWebGL | null>(null);
		const [checkLayersReady, setCheckLayersReady] = useState(0);

		const handleMapReady = useCallback((map: OLMap) => {
			olMapRef.current = map;
			setCheckLayersReady((n) => n + 1);
		}, []);

		const handleOrthoLayerReady = useCallback((layer: TileLayerWebGL) => {
			orthoLayerRef.current = layer;
			setCheckLayersReady((n) => n + 1);
		}, []);

		// the layer panel floats over the map's right side: a zoomed-to tile stays clear of it
		const controlsRef = useRef<HTMLDivElement>(null);

		// while measuring, a click on the map is a measure point, not a popover or a crop
		const [measuring, setMeasuring] = useState(false);
		const [aoiActive, setAoiActive] = useState(false);
		const handleToolbarStateChange = useCallback(
			(state: AOIToolbarState) => {
				setAoiActive(state.isDrawing || state.isEditing);
				onToolbarStateChange(state);
			},
			[onToolbarStateChange],
		);

		return (
			<div className="relative h-full w-full flex-1">
				<div ref={controlsRef} className={`absolute right-4 ${MAP_FLOATING_TOP_CLASS} z-50 pointer-events-auto`}>
					<DatasetLayerControlPanel
						mapStyle={layerControl.mapStyle}
						onMapStyleChange={setMapStyle}
						showForestCover={layerControl.showForestCover}
						setShowForestCover={setShowForestCover}
						showDeadwood={layerControl.showDeadwood}
						setShowDeadwood={setShowDeadwood}
						showDroneImagery={layerControl.showDroneImagery}
						setShowDroneImagery={setShowDroneImagery}
						showAOI={layerControl.showAOI}
						setShowAOI={setShowAOI}
						hasForestCover={hasForestCover}
						hasDeadwood={hasDeadwood}
						hasAOI={true}
						canAudit
						deadwoodVariants={predictions.variants.deadwood}
						forestVariants={predictions.variants.forest_cover}
						selectedDeadwoodLabelId={predictions.shown.deadwood}
						onDeadwoodVariantChange={(id) => predictions.select("deadwood", id)}
						selectedForestLabelId={predictions.shown.forest_cover}
						onForestVariantChange={(id) => predictions.select("forest_cover", id)}
						preferredDeadwoodLabelId={predictions.preferred.deadwood}
						preferredForestLabelId={predictions.preferred.forest_cover}
						opacity={layerControl.layerOpacity}
						setOpacity={setLayerOpacity}
						isLoggedIn={true}
					/>
				</div>

				{/* The open section's check on the map */}
				{checkLayersReady > 0 && (
					<AuditCheckMap
						key={`${dataset.id}:${checkMap.section?.id ?? "none"}`}
						map={olMapRef.current}
						orthoLayer={orthoLayerRef.current}
						measuring={measuring}
						controls={controlsRef}
						{...checkMap}
					/>
				)}
				{checkLayersReady > 0 && <MapMeasure map={olMapRef.current} measuring={measuring} onMeasuringChange={setMeasuring} disabled={aoiActive} />}

				<DatasetAuditMap
					ref={mapRef}
					data={dataset}
					onMapReady={handleMapReady}
					onOrthoLayerReady={handleOrthoLayerReady}
					labelIds={predictions.shown}
					enableAOIEditing
					onAOIChange={onAOIChange}
					onToolbarStateChange={handleToolbarStateChange}
					isMeasuring={measuring}
				/>
			</div>
		);
	}
);

AuditMapWithControls.displayName = "AuditMapWithControls";

export default AuditMapWithControls;
export type { AOIToolbarState };
