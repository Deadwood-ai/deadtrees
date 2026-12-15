import { useMemo } from "react";
import { Checkbox, Select, Slider } from "antd";
import type { IGeorefCheck } from "../../../types/georefCheck";
import { fittedTransform, matchShifts } from "../../../utils/georefMatches";
import GeorefOffsetPlot from "./GeorefOffsetPlot";
import type { IGeorefLayerToggles, IGeorefReferenceOption } from "./useGeorefLayers";

interface GeorefMapControlsProps {
	check: IGeorefCheck;
	references: IGeorefReferenceOption[];
	provider: string | undefined;
	onProvider: (provider: string) => void;
	show: IGeorefLayerToggles;
	onShow: (show: IGeorefLayerToggles) => void;
	droneOpacity: number;
	onDroneOpacity: (opacity: number) => void;
}

const TOGGLES: { key: keyof IGeorefLayerToggles; label: string }[] = [
	{ key: "transform", label: "Fitted shift (blue +)" },
	{ key: "agreeing", label: "Matches that agree" },
	{ key: "rejected", label: "Rejected matches (grey)" },
	{ key: "lines", label: "Match lines" },
];

const compass = (east: number, north: number) => {
	const angle = (Math.atan2(east, north) * 180) / Math.PI;
	return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((angle + 360) / 45) % 8];
};

/** The georef map mode's controls: the reference, which parts to draw on the drone image, the
 * shift plot (how far and which way, which the map cannot show zoomed out) and the drone opacity. */
export default function GeorefMapControls({ check, references, provider, onProvider, show, onShow, droneOpacity, onDroneOpacity }: GeorefMapControlsProps) {
	const reference = check.reference_evidence.find((r) => r.provider === provider);
	const matches = useMemo(() => matchShifts(reference), [reference]);
	const transform = useMemo(() => fittedTransform(check, reference), [check, reference]);
	return (
		<>
			<label className="flex flex-col gap-1">
				Reference
				<Select size="small" value={provider} onChange={onProvider} options={references} popupMatchSelectWidth={false} />
			</label>
			{provider && !references.find((r) => r.value === provider)?.hasImagery && (
				<div className="text-gray-500">This reference's imagery cannot be shown; its matches are drawn.</div>
			)}
			<div className="grid grid-cols-2 gap-x-2" data-testid="audit-georef-toggles">
				{TOGGLES.map(({ key, label }) => (
					<Checkbox key={key} checked={show[key]} onChange={(e) => onShow({ ...show, [key]: e.target.checked })}>
						{label}
					</Checkbox>
				))}
			</div>
			{reference && (
				<GeorefOffsetPlot matches={matches} centre={transform?.centre ?? null} show={show}>
					{transform
						? `Fit: ${transform.centre.metres.toFixed(1)} m${transform.centre.metres >= 0.5 ? ` ${compass(transform.centre.east_m, transform.centre.north_m)}` : ""}, scale ${transform.scale.toFixed(3)}, rotation ${Math.abs(transform.rotation_deg).toFixed(1)}°.`
						: "No fit for this reference."}
					{` ${matches.length} of ${reference.matches} matches drawn.`}
				</GeorefOffsetPlot>
			)}
			<label className="flex items-center gap-2">
				Drone opacity
				<Slider className="flex-1" min={0} max={100} value={droneOpacity} onChange={onDroneOpacity} />
			</label>
			<div className="text-[11px] text-gray-500">Agreeing matches by offset: green under 7.5 m, amber under 15 m, red over.</div>
			{Object.keys(check.reference_errors).length > 0 && (
				<div className="text-[11px] text-gray-500">
					Unavailable: {Object.entries(check.reference_errors).map(([p, e]) => `${p} (${e})`).join(", ")}
				</div>
			)}
		</>
	);
}
