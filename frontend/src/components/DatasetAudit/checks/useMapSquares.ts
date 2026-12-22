import { useEffect, useRef, useState } from "react";
import type { Map as OLMap } from "ol";
import { unByKey } from "ol/Observable";
import Feature from "ol/Feature";
import GeoJSON from "ol/format/GeoJSON";
import VectorLayer from "ol/layer/Vector";
import VectorSource from "ol/source/Vector";
import type { Style } from "ol/style";

const format = new GeoJSON({ dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" });

/** A square on the audit map: an evaluation gate's view, or a tile the patch classifier scored. */
export interface IMapSquare<K> {
	id: K;
	geometry: GeoJSON.Polygon;
}

interface UseMapSquaresOptions<K, S extends IMapSquare<K>> {
	map: OLMap | null;
	/** the squares in display order; null shows none */
	squares: S[] | null;
	selectedId: K | null;
	/** a square's look by its position in `squares` and whether it is selected */
	style: (square: S, index: number, selected: boolean) => Style;
	onSelect: (id: K) => void;
}

interface IShownSquare<S> {
	feature: Feature;
	square: S;
	index: number;
}

/** Squares on the audit map, a click selects one. The features are built when the squares change;
 * a new selection restyles only the squares it moves between, so thousands of tiles stay quick. */
export function useMapSquares<K, S extends IMapSquare<K>>({ map, squares, selectedId, style, onSelect }: UseMapSquaresOptions<K, S>) {
	const layerRef = useRef<VectorLayer<VectorSource> | null>(null);
	const shownRef = useRef(new Map<K, IShownSquare<S>>());
	const selectedRef = useRef<K | null>(null);
	const [epoch, setEpoch] = useState(0);
	// the latest callbacks without rebuilding the layer or its features
	const latest = useRef({ style, onSelect });
	latest.current = { style, onSelect };
	const active = !!map && !!squares;

	useEffect(() => {
		if (!map || !active) return;
		const layer = new VectorLayer({ source: new VectorSource(), zIndex: 95 });
		map.addLayer(layer);
		layerRef.current = layer;
		setEpoch((e) => e + 1);
		const clickKey = map.on("singleclick", (event) => {
			const hit = map.forEachFeatureAtPixel(event.pixel, (f) => f, { layerFilter: (l) => l === layer });
			if (hit) latest.current.onSelect(hit.get("squareId") as K);
		});
		return () => {
			unByKey(clickKey);
			map.removeLayer(layer);
			layer.getSource()?.dispose();
			layer.dispose();
			layerRef.current = null;
			shownRef.current = new Map();
		};
	}, [map, active]);

	useEffect(() => {
		const source = layerRef.current?.getSource();
		if (!source || !squares) return;
		const shown = new Map<K, IShownSquare<S>>();
		source.clear();
		source.addFeatures(
			squares.map((square, index) => {
				const feature = format.readFeature(square.geometry) as Feature;
				feature.set("squareId", square.id);
				feature.setStyle(latest.current.style(square, index, square.id === selectedRef.current));
				shown.set(square.id, { feature, square, index });
				return feature;
			}),
		);
		shownRef.current = shown;
	}, [epoch, squares]);

	useEffect(() => {
		const restyle = (id: K | null, selected: boolean) => {
			const entry = id === null ? undefined : shownRef.current.get(id);
			entry?.feature.setStyle(latest.current.style(entry.square, entry.index, selected));
		};
		restyle(selectedRef.current, false);
		restyle(selectedId, true);
		selectedRef.current = selectedId;
	}, [epoch, squares, selectedId]);
}

const MARGIN = 120; // px of context around a zoomed-to square
const MIN_OPEN = 360; // px of map that must stay open between the panels to fit into it

/** Panels floating over the map's sides: `left` with whatever is left of it, `right` with whatever is right of it. */
export interface IMapCover {
	left?: Element | null;
	right?: Element | null;
}

/** Zoom the map to one square, keeping some context around it, into the part of the map the
 * panels leave open: both when that is wide enough, else beside the left one, else the whole map. */
export function zoomToSquare(map: OLMap | null, geometry: GeoJSON.Polygon | undefined, cover: IMapCover = {}) {
	if (!map || !geometry) return;
	const shape = format.readGeometry(geometry);
	const mapBox = map.getViewport()?.getBoundingClientRect();
	if (!shape || !mapBox) return;
	const left = cover.left ? Math.max(0, cover.left.getBoundingClientRect().right - mapBox.left) : 0;
	const right = cover.right ? Math.max(0, mapBox.right - cover.right.getBoundingClientRect().left) : 0;
	const fits = (l: number, r: number) => mapBox.width - l - r >= MIN_OPEN;
	const [l, r] = fits(left, right) ? [left, right] : fits(left, 0) ? [left, 0] : [0, 0];
	const pad = (covered: number) => (covered > 0 ? covered + MARGIN / 2 : MARGIN);
	map.getView().fit(shape.getExtent(), { padding: [MARGIN, pad(r), MARGIN, pad(l)], duration: 250, maxZoom: 22 });
}
