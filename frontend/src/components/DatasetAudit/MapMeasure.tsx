import { useEffect, useRef } from "react";
import { Button, Tooltip } from "antd";
import { ColumnWidthOutlined } from "@ant-design/icons";
import type { Map as OLMap } from "ol";
import type { FeatureLike } from "ol/Feature";
import ScaleLine from "ol/control/ScaleLine";
import { LineString } from "ol/geom";
import Draw from "ol/interaction/Draw";
import VectorLayer from "ol/layer/Vector";
import VectorSource from "ol/source/Vector";
import { getLength } from "ol/sphere";
import { Circle, Fill, Stroke, Style, Text } from "ol/style";

/** A ground distance: metres, with a decimal under 100 m, and kilometres from 1 km. */
export function formatDistance(metres: number): string {
	if (metres >= 1000) return `${(metres / 1000).toFixed(2)} km`;
	return `${metres < 100 ? metres.toFixed(1) : Math.round(metres)} m`;
}

const DARK = "rgba(15, 23, 42, 0.85)";
const pointStyle = new Style({
	image: new Circle({ radius: 4, fill: new Fill({ color: "#ffffff" }), stroke: new Stroke({ color: DARK, width: 1.5 }) }),
});

/** The measured line, dashed white on dark, with its length on the ground at its middle; the
 * cursor while drawing is a point. */
function measureStyle(feature: FeatureLike): Style[] {
	const geometry = feature.getGeometry();
	if (!(geometry instanceof LineString)) return [pointStyle];
	return [
		new Style({ stroke: new Stroke({ color: DARK, width: 4 }) }),
		new Style({
			stroke: new Stroke({ color: "#ffffff", width: 2, lineDash: [6, 4] }),
			text: new Text({
				// the view is EPSG:3857: getLength measures on the sphere, not in its stretched metres
				text: formatDistance(getLength(geometry)),
				font: "600 13px sans-serif",
				fill: new Fill({ color: "#ffffff" }),
				backgroundFill: new Fill({ color: DARK }),
				padding: [2, 6, 2, 6],
				offsetY: -16,
				overflow: true,
			}),
		}),
	];
}

interface MapMeasureProps {
	map: OLMap | null;
	measuring: boolean;
	onMeasuringChange: (measuring: boolean) => void;
	/** while the area of interest is drawn or edited, its clicks are its own */
	disabled: boolean;
}

/** The audit map's scale and a ruler beside it, left of the zoom buttons: with the ruler on, two
 * clicks measure the distance between them on the ground. A new measurement replaces the last;
 * the ruler again or Escape ends measuring. */
export default function MapMeasure({ map, measuring, onMeasuringChange, disabled }: MapMeasureProps) {
	const scaleRef = useRef<HTMLDivElement>(null);
	const onChangeRef = useRef(onMeasuringChange);
	onChangeRef.current = onMeasuringChange;

	useEffect(() => {
		if (!map || !scaleRef.current) return;
		const scale = new ScaleLine({ target: scaleRef.current, className: "dt-map-scale-control", minWidth: 80, units: "metric" });
		map.addControl(scale);
		return () => {
			map.removeControl(scale);
		};
	}, [map]);

	useEffect(() => {
		if (!map || !measuring) return;
		const source = new VectorSource();
		const layer = new VectorLayer({ source, style: measureStyle, zIndex: 120 });
		const draw = new Draw({ source, type: "LineString", maxPoints: 2, style: measureStyle });
		draw.on("drawstart", () => source.clear());
		map.addLayer(layer);
		map.addInteraction(draw);
		const viewport = map.getViewport();
		if (viewport) viewport.style.cursor = "crosshair";
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onChangeRef.current(false);
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
			if (viewport) viewport.style.cursor = "";
			map.removeInteraction(draw);
			map.removeLayer(layer);
			layer.dispose();
		};
	}, [map, measuring]);

	useEffect(() => {
		if (disabled && measuring) onChangeRef.current(false);
	}, [disabled, measuring]);

	return (
		<div className="dt-map-measure pointer-events-auto absolute bottom-3 right-[60px] z-40 flex items-end gap-2">
			<div ref={scaleRef} />
			<Tooltip title={measuring ? "Stop measuring (Esc)" : "Measure a distance: click two points"} placement="topRight">
				<Button
					aria-label="Measure a distance"
					aria-pressed={measuring}
					type={measuring ? "primary" : "default"}
					icon={<ColumnWidthOutlined />}
					disabled={disabled}
					onClick={() => onMeasuringChange(!measuring)}
					className="!h-9 !w-9 !rounded-xl shadow-[0_10px_24px_rgba(15,23,42,0.16)]"
				/>
			</Tooltip>
		</div>
	);
}
