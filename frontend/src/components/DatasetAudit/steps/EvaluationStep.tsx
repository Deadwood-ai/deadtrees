import { Form, Image, Input, Radio, Tag } from "antd";
import type { EvaluationDecision, IEvaluationGate, IGateOutput } from "../../../types/auditChecks";
import { DECISION_KEYS, EXCLUDE_REASONS, REASON_KEYS, gateText } from "../../../utils/auditChecks";
import { evaluationReview, type IReviewDraft } from "../../../utils/auditReview";
import BenchmarkToggle from "../benchmark/BenchmarkToggle";
import { useAuditShortcuts } from "../checks/useAuditShortcuts";
import ChoiceRow, { YES_NO } from "./ChoiceRow";
import CogFacts, { type CogFactsProps } from "./CogFacts";
import GateImages from "./GateImages";

interface EvaluationStepProps {
	datasetId: number;
	/** the evaluation gate's row, when the stage has run */
	gate: IEvaluationGate | null | undefined;
	/** the gate's call under its rules (audit.dataset_outcomes.evaluation_gate) */
	call: IGateOutput | null | undefined;
	cog: CogFactsProps;
	thumbnailUrl: string | null;
	/** the keys answer while the step is open: 1 2 the decision, Q W E R T I O the reason, B the benchmark */
	active: boolean;
}

const DECISIONS: { label: string; value: EvaluationDecision }[] = [
	{ label: `OK (${DECISION_KEYS.keep})`, value: "keep" },
	{ label: `Exclude (${DECISION_KEYS.exclude})`, value: "exclude" },
];

/** A small heading inside a step. */
export const StepHeading = ({ children }: { children: string }) => (
	<div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{children}</div>
);

/** Step 1: the map image (COG) and the thumbnail, each with its facts and an issue (yes or no),
 * then what the evaluation gate saw and said (keep, or a person reviews; it never excludes) and the
 * dataset's decision: OK or Exclude. Both issues are output values, independent of the
 * decision; the form starts with the current values and Save stores what you change. Operators add the
 * dataset to the dataset evaluation benchmark here, labeled with the decision. Keys while it is
 * open: 1 OK, 2 Exclude, Q W E R T I O an exclude reason (and Exclude), B the benchmark. */
export default function EvaluationStep({ datasetId, gate, call, cog, thumbnailUrl, active }: EvaluationStepProps) {
	const form = Form.useFormInstance<IReviewDraft>();
	const decision = Form.useWatch("decision", form);
	useAuditShortcuts(
		{
			...Object.fromEntries(DECISIONS.map((d) => [DECISION_KEYS[d.value], () => form.setFieldsValue({ decision: d.value })])),
			...Object.fromEntries(
				EXCLUDE_REASONS.map((r, i) => [REASON_KEYS[i], () => form.setFieldsValue({ decision: "exclude", excludeReason: r.code })]),
			),
		},
		active,
	);
	/** The dataset's label in the benchmark: your decision as on the page. */
	const label = () => {
		const draft = form.getFieldsValue(true) as IReviewDraft;
		const answer = evaluationReview(draft, datasetId, draft.evaluationNote);
		return answer ? { review: answer.review, problem: answer.problems[0] } : { problem: "Pick OK or Exclude first: it is the dataset's label in the benchmark." };
	};

	return (
		<div className="flex flex-col gap-3" data-testid="audit-evaluation-step">
			<section data-testid="audit-cog">
				<StepHeading>Map image (COG)</StepHeading>
				<CogFacts {...cog} />
				<ChoiceRow label="COG issue">
					<Form.Item name="cogIssue" noStyle>
						<Radio.Group options={YES_NO} optionType="button" buttonStyle="solid" size="small" aria-label="COG issue" />
					</Form.Item>
				</ChoiceRow>
			</section>

			<section data-testid="audit-thumbnail">
				<StepHeading>Thumbnail</StepHeading>
				{thumbnailUrl ? (
					<Image src={thumbnailUrl} alt="Dataset thumbnail" width={72} height={72} style={{ objectFit: "cover" }} className="rounded border" />
				) : (
					<div className="text-xs text-gray-500">No thumbnail yet</div>
				)}
				<ChoiceRow label="Thumbnail issue">
					<Form.Item name="thumbnailIssue" noStyle>
						<Radio.Group options={YES_NO} optionType="button" buttonStyle="solid" size="small" aria-label="Thumbnail issue" />
					</Form.Item>
				</ChoiceRow>
			</section>

			<section data-testid="audit-evaluation-gate">
				<StepHeading>Evaluation gate</StepHeading>
				<div className="mb-1.5 flex flex-col gap-0.5 text-xs text-gray-700">
					{call ? <b>{gateText(call)}.</b> : "The evaluation gate has not run yet."}
					{call && (
						<span className="text-gray-500">
							Model {call.model_version}, {new Date(call.scored_at).toLocaleDateString()}
						</span>
					)}
				</div>
				{gate && <GateImages gate={gate} showScores />}
			</section>

			<section data-testid="audit-evaluation-decision">
				<StepHeading>Decision</StepHeading>
				<BenchmarkToggle datasetId={datasetId} label={label} active={active}>
					<div className="flex flex-col gap-1.5">
						<ChoiceRow label="Decision">
							<Form.Item name="decision" noStyle>
								<Radio.Group options={DECISIONS} optionType="button" buttonStyle="solid" size="small" aria-label="Decision" />
							</Form.Item>
						</ChoiceRow>
						{decision === "exclude" && (
							<Form.Item name="excludeReason" className="mb-0">
								<ExcludeReasons />
							</Form.Item>
						)}
						<Form.Item name="evaluationNote" className="mb-0">
							<Input size="small" maxLength={2000} aria-label="Note on the decision" placeholder="Note (optional)" />
						</Form.Item>
					</div>
				</BenchmarkToggle>
			</section>

		</div>
	);
}

/** The exclude reasons as a single choice; a Form.Item passes value and onChange. */
function ExcludeReasons({ value, onChange }: { value?: string | null; onChange?: (code: string) => void }) {
	return (
		<div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Why exclude">
			{EXCLUDE_REASONS.map((r, i) => (
				<Tag.CheckableTag key={r.code} checked={value === r.code} onChange={() => onChange?.(r.code)}>
					{r.label} ({REASON_KEYS[i].toUpperCase()})
				</Tag.CheckableTag>
			))}
		</div>
	);
}
