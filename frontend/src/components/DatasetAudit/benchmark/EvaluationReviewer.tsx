import { useState } from "react";
import { Button, Checkbox, Input, Tag } from "antd";
import { useDatasetThumbnailUrl } from "../../../hooks/useDatasetAccess";
import { useDatasetById } from "../../../hooks/useDatasets";
import type { DatasetReviewInput, IDatasetReview, IEvaluationGate, IGateOutput, EvaluationDecision } from "../../../types/auditChecks";
import { DECISION_KEYS, EVALUATION_FLAGS, EXCLUDE_REASONS, REASON_KEYS, gateText, type EvaluationFlag } from "../../../utils/auditChecks";
import { evaluationReview, type IEvaluationAnswer } from "../../../utils/auditReview";
import { useAuditShortcuts, type AuditKeyMap } from "../checks/useAuditShortcuts";
import GateImages from "../steps/GateImages";
import LabeledBy from "./LabeledBy";

const REASONS = EXCLUDE_REASONS;
const FLAG_KEYS: Record<EvaluationFlag, string> = { cog_issue: "a", thumbnail_issue: "s" };
const FLAG_FIELD: Record<EvaluationFlag, "cogIssue" | "thumbnailIssue"> = { cog_issue: "cogIssue", thumbnail_issue: "thumbnailIssue" };
const CALLS: { decision: EvaluationDecision; label: string; key: string }[] = [
	{ decision: "keep", label: "OK", key: DECISION_KEYS.keep },
	{ decision: "exclude", label: "Exclude", key: DECISION_KEYS.exclude },
];

type Draft = IEvaluationAnswer & { note: string };

const draftOf = (label: IDatasetReview | null): Draft => ({
	decision: label?.decision ?? null,
	excludeReason: label?.exclude_reason ?? null,
	cogIssue: !!label?.cog_issue,
	thumbnailIssue: !!label?.thumbnail_issue,
	note: label?.note ?? "",
});

export interface EvaluationReviewerProps {
	datasetId: number;
	/** the evaluation gate's row: its overview and native views are what the labeler sees */
	gate: IEvaluationGate | null;
	/** the dataset's label: the newest review, whoever gave it; a new answer replaces it */
	label: IDatasetReview | null;
	/** the gate's call on the dataset */
	call: IGateOutput | null;
	/** benchmark labeling: the gate's call and scores stay hidden until the dataset has a label */
	blind: boolean;
	/** stores the answer and resolves false when nothing was saved */
	onSave: (review: DatasetReviewInput) => Promise<boolean>;
	saving: boolean;
	/** more keys while it is shown, e.g. stepping between datasets */
	keys?: AuditKeyMap;
	/** only while active do its keys answer */
	active?: boolean;
	/** a random new dataset: on to another one without labeling this one */
	onSkip?: () => void;
}

/** The dataset evaluation of one dataset, as the old gold labeler asked it: the overview, the
 * evaluation gate's views at native resolution and the thumbnail; OK (1) or exclude (2), the
 * exclude reasons (Q W E R T I O) and the issues of a kept dataset (A S); Enter saves,
 * Shift+Space keeps and saves. Mount it with key={datasetId}. */
export default function EvaluationReviewer({ datasetId, gate, label, call, blind, onSave, saving, keys = {}, active = true, onSkip }: EvaluationReviewerProps) {
	const [draft, setDraft] = useState<Draft>(draftOf(label));
	const [problem, setProblem] = useState<string | null>(null);
	const revealed = !blind || !!label;

	const save = async (next: Draft) => {
		const answer = evaluationReview(next, datasetId, next.note);
		const missing = !answer ? "Pick OK (1) or exclude (2)" : answer.problems.length ? "Excluding needs a reason" : null;
		if (missing || !answer) {
			setProblem(missing);
			return false;
		}
		setProblem(null);
		return onSave(answer.review);
	};
	const change = (next: Partial<Draft>) => {
		setDraft((d) => ({ ...d, ...next }));
		setProblem(null);
	};
	const decide = (decision: EvaluationDecision) =>
		change(decision === "keep" ? { decision, excludeReason: null } : { decision, cogIssue: false, thumbnailIssue: false });
	const pickReason = (code: string) => change({ decision: "exclude", excludeReason: code, cogIssue: false, thumbnailIssue: false });
	// an issue belongs to a kept dataset
	const toggleFlag = (flag: EvaluationFlag) =>
		setDraft((d) => ({ ...d, [FLAG_FIELD[flag]]: !d[FLAG_FIELD[flag]], decision: "keep", excludeReason: null }));

	useAuditShortcuts(
		saving
			? keys
			: {
					...keys,
					...Object.fromEntries(CALLS.map((c) => [c.key, () => decide(c.decision)])),
					...Object.fromEntries(REASONS.map((r, i) => [REASON_KEYS[i], () => pickReason(r.code)])),
					...Object.fromEntries(EVALUATION_FLAGS.map((f) => [FLAG_KEYS[f.flag], () => toggleFlag(f.flag)])),
					Enter: () => void save(draft),
					"shift+ ": () => void save({ ...draft, decision: "keep", excludeReason: null }),
				},
		active,
	);

	return (
		<div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_380px]" data-testid="benchmark-evaluation">
			<DatasetImages datasetId={datasetId} gate={gate} showScores={revealed} />
			<aside className="flex min-w-0 flex-col gap-3 text-sm">
				<div>
					<div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Call</div>
					<div className="flex flex-wrap gap-1">
						{CALLS.map((c) => (
							<Button key={c.decision} size="small" type={draft.decision === c.decision ? "primary" : "default"} danger={c.decision === "exclude" && draft.decision === "exclude"} onClick={() => decide(c.decision)}>
								<kbd className="mr-1">{c.key}</kbd>
								{c.label}
							</Button>
						))}
					</div>
				</div>
				<div>
					<div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Exclude because</div>
					<div className="flex flex-wrap gap-1">
						{REASONS.map((r, i) => (
							<Tag.CheckableTag key={r.code} checked={draft.excludeReason === r.code} onChange={() => pickReason(r.code)}>
								<kbd className="mr-1">{REASON_KEYS[i].toUpperCase()}</kbd>
								{r.label}
							</Tag.CheckableTag>
						))}
					</div>
				</div>
				<div>
					<div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Issues</div>
					<div className="flex flex-wrap gap-2">
						{EVALUATION_FLAGS.map((f) => (
							<Checkbox key={f.flag} checked={!!draft[FLAG_FIELD[f.flag]]} disabled={draft.decision === "exclude"} onChange={() => toggleFlag(f.flag)}>
								<kbd className="mr-1">{FLAG_KEYS[f.flag].toUpperCase()}</kbd>
								{f.label}
							</Checkbox>
						))}
					</div>
				</div>
				<Input.TextArea rows={2} placeholder="Optional note" aria-label="Note" value={draft.note} maxLength={2000} onChange={(e) => change({ note: e.target.value })} />
				{onSkip && (
					<Button block disabled={saving} onClick={onSkip} data-testid="benchmark-skip">
						Skip (K)
					</Button>
				)}
				<Button type="primary" block disabled={saving} loading={saving} onClick={() => void save(draft)}>
					Save → next <kbd className="ml-1">Enter</kbd>
				</Button>
				{problem && <div className="text-xs text-red-600">{problem}</div>}
				{label && <LabeledBy review={label} />}
				{revealed ? (
					<div className="flex flex-col gap-1" data-testid="benchmark-reveal">
						<div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Evaluation gate</div>
						<div className="text-xs">{call ? gateText(call) : "The evaluation gate has not scored this dataset."}</div>
					</div>
				) : (
					<div className="text-[11px] text-gray-500">Labeled blind: the evaluation gate's call and scores show once the dataset has a label.</div>
				)}
				<div className="text-[11px] text-gray-500">
					<kbd>Shift</kbd>+<kbd>Space</kbd> keep and save · <kbd>←</kbd> <kbd>→</kbd> datasets
				</div>
			</aside>
		</div>
	);
}

/** The overview large, the gate's views at native resolution beside it and the website thumbnail below. */
function DatasetImages({ datasetId, gate, showScores }: { datasetId: number; gate: IEvaluationGate | null; showScores: boolean }) {
	const { data: dataset } = useDatasetById(datasetId);
	const thumbnailUrl = useDatasetThumbnailUrl(dataset);
	if (!gate) return <div className="flex items-center justify-center rounded bg-gray-100 p-8 text-sm text-gray-500">The evaluation gate has not scored this dataset yet.</div>;
	return (
		<div className="flex min-w-0 flex-col gap-2" data-testid="benchmark-evaluation-images">
			<GateImages gate={gate} showScores={showScores} wide />
			{thumbnailUrl && (
				<figure className="relative m-0 aspect-square w-1/5 overflow-hidden rounded bg-black">
					<img src={thumbnailUrl} alt="Thumbnail (website)" className="h-full w-full object-contain" />
					<figcaption className="absolute left-1.5 top-1.5 rounded bg-black/60 px-1.5 text-[11px] text-white">Thumbnail (website)</figcaption>
				</figure>
			)}
		</div>
	);
}
