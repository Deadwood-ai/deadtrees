import { useEffect, useRef, type RefObject } from "react";
import type { Map as OLMap } from "ol";
import { asArray } from "ol/color";
import { Fill, Stroke, Style } from "ol/style";
import { usePatchQualityTiles } from "../../../hooks/usePatchQuality";
import type { IPatchQualityLayer, IPatchQualityTile, ITileReview } from "../../../types/auditChecks";
import { VERDICT_COLOR } from "../../../utils/auditChecks";
import { insideAoi } from "../../../utils/patchQuality";
import TilePanel from "../review/TilePanel";
import { useMapSquares, zoomToSquare } from "./useMapSquares";

/** A prediction step's classifier tiles on the map: what it shows and where your verdicts go. */
export interface IPredictionTilesProps {
	datasetId: number;
	/** the scoring the open prediction step shows; null when the classifier has not scored its layer */
	scoring: IPatchQualityLayer | null;
	/** the selected tile (IPatchQualityTile.id), whose panel is open */
	tile: string | null;
	onSelectTile: (tile: string | null) => void;
	/** the dataset's tile reviews, newest first */
	reviews: ITileReview[];
	/** answers cannot be stored (no review lease) */
	disabled: boolean;
}

const ignoreSelect = () => {};

const styles = new Map<string, Style>();

/** A tile coloured by its verdict: filled when the counts take it (at least 90 % inside the AOI),
 * else a faint dashed outline; the selected one only outlined in white, so its prediction shows. */
function tileStyle(tile: IPatchQualityTile, _: number, selected: boolean): Style {
	const inside = insideAoi(tile);
	const key = `${tile.verdict}:${inside}:${selected}`;
	let style = styles.get(key);
	if (!style) {
		const [r, g, b] = asArray(VERDICT_COLOR[tile.verdict]);
		style = new Style({
			// a near-transparent fill keeps the whole square clickable
			fill: new Fill({ color: selected || !inside ? "rgba(255,255,255,0.01)" : [r, g, b, 0.22] }),
			stroke: selected ? new Stroke({ color: "#ffffff", width: 3 }) : new Stroke({ color: [r, g, b, inside ? 0.9 : 0.45], width: inside ? 1.5 : 1, lineDash: inside ? undefined : [4, 4] }),
			zIndex: selected ? 2 : inside ? 1 : 0,
		});
		styles.set(key, style);
	}
	return style;
}

/** The scoring's tiles on the audit map coloured by the classifier's verdict; a click selects one
 * (so does the list in the step), the map zooms to it and its panel opens beside the sidebar. */
export default function PredictionTiles({ map, measuring, controls, datasetId, scoring, tile, onSelectTile, reviews, disabled }: IPredictionTilesProps & { map: OLMap | null; measuring: boolean; controls: RefObject<HTMLElement | null> }) {
	const { data: tiles } = usePatchQualityTiles(datasetId, scoring?.scoring_id);
	useMapSquares({ map, squares: scoring ? (tiles ?? null) : null, selectedId: tile, style: tileStyle, onSelect: measuring ? ignoreSelect : onSelectTile });
	const selected = tiles?.find((t) => t.id === tile) ?? null;
	// the footprint keeps its identity when the tile learns its audit tile id: the map stays where you moved it
	const footprint = selected?.geometry;
	const panelRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		zoomToSquare(map, footprint, { left: panelRef.current, right: controls.current });
	}, [map, footprint, controls]);

	if (!scoring || !tiles || !selected) return null;
	return (
		<div ref={panelRef} className="pointer-events-auto absolute bottom-6 left-3 top-24 z-50 flex w-[30rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-y-auto rounded-xl bg-white p-3 shadow-xl md:left-[calc(420px+2rem)]">
			{/* another scoring is another prediction: answers not saved on the last one are dropped */}
			<TilePanel key={scoring.scoring_id} datasetId={datasetId} scoring={scoring} tiles={tiles} tile={selected} onSelectTile={onSelectTile} reviews={reviews} disabled={disabled} />
		</div>
	);
}
