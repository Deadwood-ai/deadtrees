import { useRef, useState } from "react";
import type { InputRef } from "antd";
import type { AuditVerdict, ITileReview, PredictionLayer, TileReviewInput } from "../../../types/auditChecks";
import { LAYER_MODES, MODE_KEYS, draftReview, needsFailureMode, savedLayer, toggledProblem, withNote, withProblem, withVerdict, type ILayerDraft, type ProblemAnswer } from "../../../utils/cropAnswers";
import type { AuditKeyMap } from "../checks/useAuditShortcuts";

export type CropAnswer = Pick<TileReviewInput, "verdict" | "problems" | "note">;

interface UseCropAnswerOptions<K> {
	layer: PredictionLayer;
	/** the crop on screen; null before one is picked */
	crop: K | null;
	/** the answer a crop has on the layer (its newest review), else null */
	saved: (crop: K) => Pick<ITileReview, "verdict" | "problems" | "note"> | null;
	/** where a crop without an answer starts */
	suggested: (crop: K) => ILayerDraft;
	/** stores the answer on a crop, ticked for the layer's benchmark or not; false when nothing was saved */
	onAnswer: (crop: K, answer: CropAnswer, inBenchmark: boolean) => Promise<boolean>;
	disabled: boolean;
}

const BLANK: ILayerDraft = { verdict: "ok", problems: {}, note: "" };

/** Your answer on the crop on screen while you work on it: what you changed (kept per crop when you
 * step away), else what was saved, else the suggestion; storing it; and the answer keys: 1 2 3 4
 * decision, A S D F G H a failure mode yes or no, O the other failure mode. `panel` is what the
 * answer panel (CropAnswerPanel) needs. */
export function useCropAnswer<K>({ layer, crop, saved, suggested, onAnswer, disabled }: UseCropAnswerOptions<K>) {
	const [edits, setEdits] = useState<Map<K, ILayerDraft>>(new Map());
	const [saving, setSaving] = useState(false);
	const noteField = useRef<InputRef>(null);

	const draftOf = (k: K): ILayerDraft => {
		const review = saved(k);
		return edits.get(k) ?? (review ? savedLayer(review, layer) : suggested(k));
	};
	const draft = crop !== null ? draftOf(crop) : null;
	const edit = (change: (d: ILayerDraft) => ILayerDraft) => {
		if (crop === null || !draft || disabled) return;
		setEdits((m) => new Map(m).set(crop, change(draft)));
	};

	/** Stores the crop's answer; false when nothing was saved (minor or major without a failure mode). */
	const store = async (inBenchmark = false) => {
		if (crop === null || !draft || disabled || saving || needsFailureMode(draft)) return false;
		setSaving(true);
		const stored = await onAnswer(crop, draftReview(draft, layer), inBenchmark).finally(() => setSaving(false));
		if (stored)
			setEdits((m) => {
				const rest = new Map(m);
				rest.delete(crop);
				return rest;
			});
		return stored;
	};

	const verdictKey = (verdict: AuditVerdict) => () => edit((d) => withVerdict(d, verdict, layer));
	const keys: AuditKeyMap = {
		// A S D F G H: the layer's failure modes in list order
		...Object.fromEntries(LAYER_MODES[layer].map((mode, i) => [MODE_KEYS[i], () => edit((d) => toggledProblem(d, mode))])),
		// the field takes the next keys; Escape leaves it
		o: () => noteField.current?.focus(),
		"1": verdictKey("ok"),
		"2": verdictKey("minor"),
		"3": verdictKey("major"),
		"4": verdictKey("ambiguous"),
	};

	return {
		draft,
		/** you changed the crop's answer and did not save it yet */
		edited: (k: K) => edits.has(k),
		store,
		saving,
		keys,
		panel: {
			layer,
			draft: draft ?? BLANK,
			onProblem: (mode: string, answer: ProblemAnswer) => edit((d) => withProblem(d, mode, answer)),
			onNote: (note: string) => edit((d) => withNote(d, note)),
			onVerdict: (verdict: AuditVerdict) => edit((d) => withVerdict(d, verdict, layer)),
			noteRef: noteField,
			disabled: disabled || saving,
		},
	};
}
