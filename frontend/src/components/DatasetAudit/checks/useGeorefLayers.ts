import { useEffect, useRef, useState } from "react";
import type { Map as OLMap } from "ol";
import Feature from "ol/Feature";
import LineString from "ol/geom/LineString";
import Point from "ol/geom/Point";
import type BaseLayer from "ol/layer/Base";
import TileLayer from "ol/layer/Tile";
import VectorLayer from "ol/layer/Vector";
import { TileWMS, XYZ } from "ol/source";
import VectorSource from "ol/source/Vector";
import { Circle, Fill, RegularShape, Stroke, Style } from "ol/style";

import { describeReference, fillTileTemplate, offsetColor, orderedReferences } from "../../../utils/georefCheck";
import { fittedTransform, matchShifts, type IGeorefTransform } from "../../../utils/georefMatches";
import type { IGeorefCheck, IGeorefReferenceEvidence, IGeorefReferenceViewer } from "../../../types/georefCheck";

/** The tile source of a keyless reference (WMS as 256 px tiles). */
function referenceSource(viewer: IGeorefReferenceViewer): XYZ | TileWMS {
	if (viewer.kind === "xyz") {
		return new XYZ({
			tileUrlFunction: ([z, x, y]) => fillTileTemplate(viewer.url, z, x, y),
			maxZoom: viewer.max_zoom,
			crossOrigin: "anonymous",
			attributions: viewer.attribution,
		});
	}
	return new TileWMS({
		url: viewer.url,
		params: { LAYERS: viewer.layers, VERSION: viewer.version, FORMAT: viewer.format, TILED: true },
		crossOrigin: "anonymous",
		attributions: viewer.attribution,
	});
}

const REJECTED = "#9ca3af";
const FIT = "#1c7ed6";
const dot = (color: string, radius: number) => new Circle({ radius, fill: new Fill({ color }), stroke: new Stroke({ color: "#fff", width: 1 }) });

/** Dot = matched spot in the drone image, line (optional) = to the same spot in the reference.
 * Agreeing matches are coloured by offset; rejected ones are grey and show where the matcher
 * disagreed with the fit, not the offset. */
function matchFeatures(reference: IGeorefReferenceEvidence | undefined, show: IGeorefLayerToggles): Feature[] {
	return matchShifts(reference)
		.filter((m) => (m.inlier ? show.agreeing : show.rejected))
		.map((m) => {
			const color = m.inlier ? offsetColor(m.metres) : REJECTED;
			const feature = new Feature(new LineString([m.from, m.to]));
			const styles = [new Style({ geometry: new Point(m.from), image: dot(color, m.inlier ? 3 : 2.5), zIndex: m.inlier ? 1 : 0 })];
			if (show.lines) styles.unshift(new Style({ stroke: new Stroke({ color, width: m.inlier ? 2 : 1 }), zIndex: m.inlier ? 1 : 0 }));
			feature.setStyle(styles);
			return feature;
		});
}

/** The fitted transform: arrows on a lattice over the drone image from a spot (+) to where the
 * transform puts it in the reference (dot, coloured by offset). Zoomed in, the reference's
 * feature should sit at the dot. */
function transformFeatures(transform: IGeorefTransform | null): Feature[] {
	return (transform?.lattice ?? []).map((s) => {
		const feature = new Feature(new LineString([s.from, s.to]));
		feature.setStyle([
			new Style({ stroke: new Stroke({ color: FIT, width: 3 }) }),
			new Style({ geometry: new Point(s.from), image: new RegularShape({ points: 4, radius: 6, radius2: 0, stroke: new Stroke({ color: FIT, width: 2 }) }) }),
			new Style({ geometry: new Point(s.to), image: dot(offsetColor(s.metres), 4) }),
		]);
		return feature;
	});
}

/** Which parts of the check the map draws. */
export interface IGeorefLayerToggles {
	transform: boolean;
	agreeing: boolean;
	rejected: boolean;
	lines: boolean;
}

export const DEFAULT_GEOREF_TOGGLES: IGeorefLayerToggles = { transform: true, agreeing: true, rejected: true, lines: false };

export interface IGeorefReferenceOption {
	value: string;
	label: string;
	/** false when only the matches can be drawn */
	hasImagery: boolean;
}

/** Every reference with imagery to show or matches to draw, the ones that measured an offset first. */
export function georefReferenceOptions(check: IGeorefCheck): IGeorefReferenceOption[] {
	return orderedReferences(check)
		.filter((r) => check.metadata.references?.[r.provider]?.viewer || r.sample_pairs.length > 0)
		.map((r) => {
			const offset = r.p90_m === null ? "" : ` · ${r.p90_m.toFixed(1)} m`;
			return {
				value: r.provider,
				label: `${describeReference(check, r.provider)} · ${r.inliers} matches${offset}`,
				hasImagery: !!check.metadata.references?.[r.provider]?.viewer,
			};
		});
}

interface UseGeorefLayersOptions {
	map: OLMap | null;
	orthoLayer: BaseLayer | null;
	check: IGeorefCheck | null;
	provider: string | undefined;
	show: IGeorefLayerToggles;
	/** drone image opacity, 0-100, while the reference shows under it */
	droneOpacity: number;
}

/** Georeferencing mode on the audit map: the chosen reference under the drone image, its fitted
 * transform and matches on top. Everything is removed and the drone opacity restored on exit. */
export function useGeorefLayers({ map, orthoLayer, check, provider, show, droneOpacity }: UseGeorefLayersOptions) {
	const active = !!map && !!check;
	const layersRef = useRef<{ reference: TileLayer<XYZ | TileWMS>; transform: VectorLayer<VectorSource>; matches: VectorLayer<VectorSource> } | null>(null);
	// bumps when the layers are rebuilt, so the effects below apply to the new ones
	const [epoch, setEpoch] = useState(0);

	useEffect(() => {
		if (!map || !active) return;
		const layers = {
			reference: new TileLayer<XYZ | TileWMS>({ preload: 0 }),
			matches: new VectorLayer({ source: new VectorSource(), zIndex: 90 }),
			transform: new VectorLayer({ source: new VectorSource(), zIndex: 91 }),
		};
		const all = map.getLayers();
		const orthoIndex = orthoLayer ? all.getArray().indexOf(orthoLayer) : -1;
		// the reference sits right under the drone image, the matches and transform above everything
		all.insertAt(orthoIndex >= 0 ? orthoIndex : all.getLength(), layers.reference);
		map.addLayer(layers.matches);
		map.addLayer(layers.transform);
		layersRef.current = layers;
		setEpoch((e) => e + 1);
		return () => {
			for (const layer of [layers.reference, layers.matches, layers.transform]) {
				map.removeLayer(layer);
				layer.getSource()?.dispose();
				layer.dispose();
			}
			layersRef.current = null;
			orthoLayer?.setOpacity(1);
		};
	}, [map, orthoLayer, active]);

	useEffect(() => {
		const layers = layersRef.current;
		if (!layers || !check) return;
		const viewer = provider ? check.metadata.references?.[provider]?.viewer : null;
		const previous = layers.reference.getSource();
		layers.reference.setSource(viewer ? referenceSource(viewer) : null);
		previous?.dispose();
	}, [epoch, check, provider]);

	const reference = check?.reference_evidence.find((r) => r.provider === provider);
	useEffect(() => {
		const source = layersRef.current?.matches.getSource();
		if (!source) return;
		source.clear();
		source.addFeatures(matchFeatures(reference, show));
	}, [epoch, reference, show]);

	useEffect(() => {
		const layers = layersRef.current;
		if (!layers || !check) return;
		const source = layers.transform.getSource()!;
		source.clear();
		source.addFeatures(transformFeatures(fittedTransform(check, reference)));
	}, [epoch, check, reference]);

	useEffect(() => {
		layersRef.current?.transform.setVisible(show.transform);
	}, [epoch, show.transform]);

	useEffect(() => {
		if (layersRef.current) orthoLayer?.setOpacity(droneOpacity / 100);
	}, [epoch, orthoLayer, droneOpacity]);
}
