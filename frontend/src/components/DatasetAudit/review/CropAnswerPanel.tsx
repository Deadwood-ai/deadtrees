import type { ComponentProps, Ref } from "react";
import { Input, Radio, type InputRef } from "antd";
import type { AuditVerdict, PredictionLayer } from "../../../types/auditChecks";
import type { CropImageKind } from "../../../utils/auditChecks";
import { LAYER_MODES, MODE_KEYS, MODE_LABELS, needsFailureMode, type ILayerDraft, type ProblemAnswer } from "../../../utils/cropAnswers";
import BenchmarkPanel from "../benchmark/BenchmarkPanel";

export const PREDICTION_LABELS: Record<PredictionLayer, string> = { deadwood: "Deadwood prediction", forest_cover: "Tree cover prediction" };
/** The stored image of a tile with the layer's prediction over it. */
export const OVERLAY: Record<PredictionLayer, CropImageKind> = { deadwood: "deadwood_overlay", forest_cover: "forest_cover_overlay" };

const VERDICTS: { value: AuditVerdict; label: string }[] = [
	{ value: "ok", label: "1 OK" },
	{ value: "minor", label: "2 Minor" },
	{ value: "major", label: "3 Major" },
	{ value: "ambiguous", label: "4 Ambiguous" },
];

const ANSWERS: { value: ProblemAnswer; label: string }[] = [
	{ value: "yes", label: "Yes" },
	{ value: "no", label: "No" },
	{ value: "unsure", label: "?" },
];

interface CropAnswerPanelProps {
	layer: PredictionLayer;
	draft: ILayerDraft;
	onProblem: (mode: string, answer: ProblemAnswer) => void;
	onNote: (note: string) => void;
	/** the other failure mode field, which O focuses */
	noteRef: Ref<InputRef>;
	/** Enter in the other failure mode field: save and on */
	onSubmit: () => void;
	onVerdict: (verdict: AuditVerdict) => void;
	disabled: boolean;
	/** the crop's benchmark toggle and membership (member null: you cannot change it); none on the
	 * benchmark's own labeling, where saving the answer labels it */
	benchmark?: Omit<ComponentProps<typeof BenchmarkPanel>, "children" | "testId">;
}

/** One prediction layer of a crop: the benchmark panel with the answer per failure mode, one in
 * your own words, and the crop's decision on the layer. Minor and major need a failure mode. */
export default function CropAnswerPanel({ layer, draft, onProblem, onNote, noteRef, onSubmit, onVerdict, disabled, benchmark }: CropAnswerPanelProps) {
	return (
		<div className="flex flex-col gap-3" data-testid={`crop-answer-${layer}`}>
			<div className="text-sm font-semibold">{PREDICTION_LABELS[layer]}</div>
			<BenchmarkPanel member={null} onToggle={() => {}} disabled name="" {...benchmark} testId="crop-benchmark-toggle">
				<div className="flex flex-col gap-1">
					<div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Failure modes</div>
					{LAYER_MODES[layer].map((mode, i) => (
						<div key={mode} className="flex items-center justify-between gap-2 px-1.5 py-1">
							<span className="text-xs">
								{MODE_LABELS[mode]} <kbd className="text-[11px] text-gray-500">({MODE_KEYS[i].toUpperCase()})</kbd>
							</span>
							<Radio.Group
								className="flex-shrink-0 whitespace-nowrap"
								size="small"
								optionType="button"
								buttonStyle="solid"
								value={draft.problems[mode] ?? "no"}
								disabled={disabled}
								aria-label={MODE_LABELS[mode]}
								onChange={(e) => onProblem(mode, e.target.value as ProblemAnswer)}
								// ambiguous: no one can tell, so only "?" is an answer
								options={draft.verdict === "ambiguous" ? ANSWERS.map((a) => ({ ...a, disabled: a.value !== "unsure" })) : ANSWERS}
							/>
						</div>
					))}
					<label className="flex flex-col gap-1 px-1.5 py-1 text-xs">
						<span>
							Other failure mode <kbd className="text-[11px] text-gray-500">(O)</kbd>
						</span>
						<Input
							ref={noteRef}
							size="small"
							value={draft.note}
							maxLength={2000}
							placeholder="What is wrong, if none of the above"
							disabled={disabled || draft.verdict === "ambiguous"}
							onChange={(e) => onNote(e.target.value)}
							onPressEnter={onSubmit}
							onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
							data-testid="crop-other-failure-mode"
						/>
					</label>
					{needsFailureMode(draft) && (
						<div className="px-1.5 text-[11px] text-red-600" data-testid="crop-failure-mode-needed">
							{draft.verdict === "major" ? "Major" : "Minor"} needs a failure mode: pick one or describe it.
						</div>
					)}
				</div>
				<div className="flex flex-col gap-1">
					<div className="flex flex-col gap-1">
						<span className="text-xs font-medium">Decision</span>
						<Radio.Group
							size="small"
							optionType="button"
							buttonStyle="solid"
							value={draft.verdict}
							disabled={disabled}
							aria-label={`${PREDICTION_LABELS[layer]} on this crop`}
							onChange={(e) => onVerdict(e.target.value as AuditVerdict)}
							options={VERDICTS}
						/>
					</div>
					<ul className="m-0 list-disc pl-4 text-[11px] text-gray-500">
						<li>
							<b>OK</b>: no visible error
						</li>
						<li>
							<b>Minor</b>: &lt;20% of image tile is incorrect
						</li>
						<li>
							<b>Major</b>: &gt;20% of image tile is incorrect
						</li>
						<li>
							<b>Ambiguous</b>: no one can reliably tell what is right here (shrub or tree, an unusual dieback)
						</li>
					</ul>
				</div>
			</BenchmarkPanel>
		</div>
	);
}
