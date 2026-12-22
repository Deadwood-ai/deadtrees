import { Tag } from "antd";
import type { AuditVerdict, ITileVerdict } from "../../../types/auditChecks";
import { VERDICT_COLOR, VERDICT_WORD } from "../../../utils/auditChecks";
import { insideAoi, probability } from "../../../utils/patchQuality";

const PROBABILITIES = [
	["p_ok", "OK"],
	["p_minor", "Minor"],
	["p_major", "Major"],
	["p_ambiguous", "Ambiguous"],
] as const;

/** A verdict as a coloured tag. */
export function VerdictTag({ verdict }: { verdict: AuditVerdict }) {
	return (
		<Tag className="m-0" color={VERDICT_COLOR[verdict]}>
			{VERDICT_WORD[verdict]}
		</Tag>
	);
}

/** The patch classifier's verdict on a tile with its four probabilities (p major ranks the tiles
 * and is not calibrated), and whether the tile counts: at least 90 % of it inside the AOI. */
export default function ClassifierVerdict({ verdict }: { verdict: ITileVerdict }) {
	return (
		<div className="flex flex-col gap-1 text-xs" data-testid="classifier-verdict">
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="font-medium">Classifier</span>
				<VerdictTag verdict={verdict.verdict} />
				{!insideAoi(verdict) && <span className="text-gray-500">{Math.round(verdict.aoi_share * 100)}% in the AOI: not counted</span>}
			</div>
			<div className="flex flex-wrap gap-x-2 text-[11px] tabular-nums text-gray-600">
				{PROBABILITIES.map(([key, word]) => (
					<span key={key}>
						p {word.toLowerCase()} {probability(verdict[key])}
					</span>
				))}
			</div>
		</div>
	);
}
