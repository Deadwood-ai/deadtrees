import { useEffect, useMemo, useState, type RefObject } from "react";
import { Button, Checkbox } from "antd";
import { LeftOutlined, RightOutlined } from "@ant-design/icons";
import type { Map as OLMap } from "ol";
import type BaseLayer from "ol/layer/Base";
import { Fill, Stroke, Style, Text } from "ol/style";
import type { IAuditCheckEvidence, IAuditTile } from "../../../types/auditChecks";
import type { IGeorefCheck } from "../../../types/georefCheck";
import { stepCrop, type IAuditSectionDef } from "../../../utils/auditChecks";
import CropImage from "../review/CropImage";
import { DEFAULT_GEOREF_TOGGLES, georefReferenceOptions, useGeorefLayers } from "./useGeorefLayers";
import GeorefMapControls from "./GeorefMapControls";
import { useMapSquares, zoomToSquare } from "./useMapSquares";
import { useSectionLayers } from "./useSectionLayers";
import { gateViewImage } from "./auditCheckView";
import PredictionTiles, { type IPredictionTilesProps } from "./PredictionTiles";

/** What the audit map needs to show the open section's check. */
export interface IAuditCheckMapProps {
	section: IAuditSectionDef | null;
	georefCheck: IGeorefCheck | null;
	/** the open section's check results, when its check has run */
	evidence: IAuditCheckEvidence | undefined;
	cropId: number | null;
	onSelectCrop: (cropId: number) => void;
	/** a prediction step's classifier tiles, the selected one and where its verdicts go */
	tiles: IPredictionTilesProps;
}

interface AuditCheckMapProps extends IAuditCheckMapProps {
	map: OLMap | null;
	orthoLayer: BaseLayer | null;
	/** the map's clicks are measure points */
	measuring: boolean;
	/** the layer panel floating over the map's right side */
	controls: RefObject<HTMLElement | null>;
}

const ignoreSelect = () => {};

const CROP_COLOR = "#7fd3e6";

/** An evaluation gate's view: a square numbered as in the step, white while selected. */
function cropStyle(_: IAuditTile, index: number, selected: boolean) {
	const color = selected ? "#ffffff" : CROP_COLOR;
	return new Style({
		// a near-transparent fill keeps the whole square clickable
		fill: new Fill({ color: selected ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.01)" }),
		stroke: new Stroke({ color, width: selected ? 4 : 2 }),
		text: new Text({
			text: String(index + 1),
			font: "bold 14px system-ui, sans-serif",
			fill: new Fill({ color: "#fff" }),
			stroke: new Stroke({ color: "rgba(0,0,0,0.6)", width: 3 }),
		}),
	});
}

/** Puts the audit map into the open section's mode (reference, fitted shift and matches, the
 * evaluation gate's views, or the classifier's tiles) and shows the mode's controls. The controls'
 * settings live here and start afresh with each section (the parent keys this by section). */
export default function AuditCheckMap({ map, orthoLayer, measuring, controls, section, georefCheck, evidence, cropId, onSelectCrop, tiles }: AuditCheckMapProps) {
	const mode = section?.map ?? null;
	const [provider, setProvider] = useState<string>();
	const [georefShow, setGeorefShow] = useState(DEFAULT_GEOREF_TOGGLES);
	const [droneOpacity, setDroneOpacity] = useState(60);
	const [showGateView, setShowGateView] = useState(false);

	const georef = mode?.kind === "georef" ? georefCheck : null;
	const references = useMemo(() => (georef ? georefReferenceOptions(georef) : []), [georef]);
	const shownProvider = provider ?? references[0]?.value;
	// keyed on the rows, not the evidence object: an answer must not rebuild the squares or move the map
	const views = evidence?.tiles;
	const crops = useMemo(() => (mode?.kind === "crops" && views?.length ? views : null), [mode?.kind, views]);

	useSectionLayers(section?.shows ?? null);
	useGeorefLayers({ map, orthoLayer, check: georef, provider: shownProvider, show: georefShow, droneOpacity });
	useMapSquares({ map, squares: crops, selectedId: cropId, style: cropStyle, onSelect: measuring ? ignoreSelect : onSelectCrop });

	const index = crops ? crops.findIndex((c) => c.id === cropId) : -1;
	useEffect(() => {
		if (index >= 0) zoomToSquare(map, crops?.[index].geometry);
	}, [map, crops, index]);

	const step = (by: 1 | -1) => {
		const next = stepCrop(crops ?? [], cropId, by);
		if (next !== null) onSelectCrop(next);
	};

	if (!section || !mode) return null;
	if (mode.kind === "tiles") return <PredictionTiles map={map} measuring={measuring} controls={controls} {...tiles} />;
	const image = gateViewImage(evidence, cropId);
	return (
		<div className="pointer-events-auto absolute bottom-6 left-3 z-50 flex max-h-[70vh] w-72 flex-col gap-2 overflow-y-auto rounded-xl bg-white/95 p-3 text-xs shadow-lg backdrop-blur-sm md:left-[calc(420px+2rem)]">
			<div className="text-sm font-semibold">
				Map mode: {section.title}
				{mode.kind === "crops" ? " crops" : ""}
			</div>
			{mode.kind === "georef" && !georef && <div className="text-gray-500">No georeferencing check to show.</div>}
			{georef && (
				<GeorefMapControls
					check={georef}
					references={references}
					provider={shownProvider}
					onProvider={setProvider}
					show={georefShow}
					onShow={setGeorefShow}
					droneOpacity={droneOpacity}
					onDroneOpacity={setDroneOpacity}
				/>
			)}
			{mode.kind === "crops" && !crops && <div className="text-gray-500">This check has no stored crops yet.</div>}
			{crops && (
				<div className="flex items-center justify-between">
					<Button size="small" icon={<LeftOutlined />} aria-label="Previous crop" onClick={() => step(-1)} />
					<span>{index >= 0 ? `Crop ${index + 1} of ${crops.length}` : `${crops.length} crops · click one`}</span>
					<Button size="small" icon={<RightOutlined />} aria-label="Next crop" onClick={() => step(1)} />
				</div>
			)}
			{mode.kind === "crops" && (
				<Checkbox className="border-t border-gray-100 pt-2" checked={showGateView} onChange={(e) => setShowGateView(e.target.checked)}>
					Show what the gate saw
				</Checkbox>
			)}
			{mode.kind === "crops" &&
				showGateView &&
				(image ? <CropImage image={image} /> : <div className="text-gray-500">{cropId !== null ? "No stored image for this crop." : "No stored overview; pick a crop."}</div>)}
		</div>
	);
}
