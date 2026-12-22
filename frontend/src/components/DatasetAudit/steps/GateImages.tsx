import { auditImageUrl } from "../../../api/auditImages";
import { useAuditImageAccess } from "../../../hooks/useAuditChecks";
import type { IEvaluationGate } from "../../../types/auditChecks";
import { gateScore } from "../../../utils/auditChecks";

interface GateImagesProps {
	gate: IEvaluationGate;
	/** each native view's score on its image; off while a benchmark labeler answers blind */
	showScores: boolean;
	/** the overview beside the views (benchmark labeling) instead of above them (the audit's sidebar) */
	wide?: boolean;
}

/** What the evaluation gate looked at: the overview it placed its views on and the views at native
 * resolution, numbered as the crops on the map. The 24 m patches have no stored image. */
export default function GateImages({ gate, showScores, wide = false }: GateImagesProps) {
	const { data: grant } = useAuditImageAccess();
	const natives = gate.views.filter((v) => v.kind === "native" && v.image);
	const img = (key: string, path: string, caption: string, className: string) => (
		<figure key={key} className={`relative m-0 overflow-hidden rounded bg-black ${className}`}>
			{grant && <img src={auditImageUrl(grant, { storage_path: path })} alt={caption} className="h-full w-full object-contain" />}
			<figcaption className="absolute left-1 top-1 rounded bg-black/60 px-1 text-[11px] text-white">{caption}</figcaption>
		</figure>
	);
	return (
		<div className={wide ? "grid min-w-0 grid-cols-[3fr_2fr] gap-2" : "flex flex-col gap-1.5"} data-testid="gate-images">
			{img("overview", gate.overview_path, "Overview", "aspect-square")}
			<div className={`grid content-start gap-1.5 ${wide ? "grid-cols-2" : "grid-cols-4"}`}>
				{natives.map((v, i) => img(v.image!, v.image!, showScores ? `${i + 1} · ${gateScore(v.score)}` : String(i + 1), "aspect-square"))}
			</div>
		</div>
	);
}
