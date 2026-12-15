import type { ReactNode } from "react";
import type { IGeorefMatchShift, IGeorefShift } from "../../../utils/georefMatches";
import { offsetColor } from "../../../utils/georefCheck";
import type { IGeorefLayerToggles } from "./useGeorefLayers";

interface GeorefOffsetPlotProps {
	matches: IGeorefMatchShift[];
	/** the fitted transform's shift at the image centre */
	centre: IGeorefShift | null;
	show: IGeorefLayerToggles;
	/** the fit in words, under the plot */
	children: ReactNode;
}

const SIZE = 200;
const RANGE_M = 30; // half-width of the plot
const PASS_M = 15;

/** Plot position of a shift in metres, east right and north up; shifts past the range sit on its edge. */
function place(east: number, north: number): { x: number; y: number; beyond: boolean } {
	const length = Math.hypot(east, north);
	const k = length > RANGE_M ? RANGE_M / length : 1;
	const px = SIZE / 2 / RANGE_M;
	return { x: SIZE / 2 + east * k * px, y: SIZE / 2 - north * k * px, beyond: k < 1 };
}

/** Every drawn match as a point at its shift (east, north) in metres. Matches that agree with the
 * fit sit together at its shift (+); rejected matches scatter. Rings at 7.5 and 15 m. */
export default function GeorefOffsetPlot({ matches, centre, show, children }: GeorefOffsetPlotProps) {
	const shown = matches.filter((m) => (m.inlier ? show.agreeing : show.rejected));
	const beyond = shown.filter((m) => m.metres > RANGE_M).length;
	const ring = (metres: number) => (metres * SIZE) / 2 / RANGE_M;
	const cross = centre && show.transform ? place(centre.east_m, centre.north_m) : null;
	return (
		<figure className="m-0 flex flex-col gap-1" data-testid="audit-georef-offset-plot">
			<svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="mx-auto w-full max-w-[200px] rounded border border-gray-200 bg-white" role="img" aria-label="Shift of each match in metres">
				<line x1={SIZE / 2} y1={0} x2={SIZE / 2} y2={SIZE} stroke="#e5e7eb" />
				<line x1={0} y1={SIZE / 2} x2={SIZE} y2={SIZE / 2} stroke="#e5e7eb" />
				<circle cx={SIZE / 2} cy={SIZE / 2} r={ring(PASS_M / 2)} fill="none" stroke="#e5e7eb" />
				<circle cx={SIZE / 2} cy={SIZE / 2} r={ring(PASS_M)} fill="none" stroke="#9ca3af" strokeDasharray="4 3" />
				<text x={SIZE / 2 + ring(PASS_M) * 0.71 + 2} y={SIZE / 2 - ring(PASS_M) * 0.71 - 2} fontSize={9} fill="#6b7280">
					15 m
				</text>
				<text x={SIZE - 4} y={SIZE / 2 - 4} fontSize={9} fill="#9ca3af" textAnchor="end">
					E
				</text>
				<text x={SIZE / 2 + 4} y={10} fontSize={9} fill="#9ca3af">
					N
				</text>
				{/* the fit's shift under the matches, rejected ones next, so the agreeing matches stay on top */}
				{cross && (
					<g stroke="#1c7ed6" strokeWidth={1.5}>
						<line x1={cross.x - 9} y1={cross.y} x2={cross.x + 9} y2={cross.y} />
						<line x1={cross.x} y1={cross.y - 9} x2={cross.x} y2={cross.y + 9} />
					</g>
				)}
				{[...shown].sort((a, b) => Number(a.inlier) - Number(b.inlier)).map((m, i) => {
					const p = place(m.east_m, m.north_m);
					const color = m.inlier ? offsetColor(m.metres) : "#9ca3af";
					return <circle key={i} cx={p.x} cy={p.y} r={m.inlier ? 2.5 : 2} fill={p.beyond ? "none" : color} stroke={color} strokeWidth={p.beyond ? 1 : 0} opacity={0.8} />;
				})}
			</svg>
			<figcaption className="text-[11px] text-gray-500" data-testid="audit-georef-fit">
				Shift of each drawn match, {RANGE_M} m each way: agreeing ones gather at the fit (+), rejected ones scatter.
				{beyond > 0 ? ` ${beyond} beyond ${RANGE_M} m sit on the edge as rings.` : ""} {children}
			</figcaption>
		</figure>
	);
}
