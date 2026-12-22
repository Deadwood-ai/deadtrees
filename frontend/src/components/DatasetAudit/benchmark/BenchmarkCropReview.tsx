import { useMemo } from "react";
import type { PredictionLayer, TileReviewInput } from "../../../types/auditChecks";
import { isLabeled, targetImage, type ITileTarget } from "../../../utils/benchmarkLabels";
import CropReviewer from "../review/CropReviewer";
import type { CropAnswer } from "../review/useCropAnswer";
import LabeledBy from "./LabeledBy";

interface BenchmarkCropReviewProps {
	/** the layer the benchmark is on */
	layer: PredictionLayer;
	/** the tile targets to step through, in order */
	targets: ITileTarget[];
	current: ITileTarget | null;
	onSelect: (target: ITileTarget) => void;
	/** stores a tile's label; false when nothing was saved */
	onSave: (target: ITileTarget, review: TileReviewInput) => Promise<boolean>;
	/** a random new tile: on to another one without labeling this one */
	onSkip?: () => void;
}

/** A layer's benchmark in the crop review, blind: the classifier's verdict shows only on tiles that
 * have a label. Each tile has one label, its newest review whoever gave it; a new answer replaces
 * it. A tile without stored pictures (a random new one) shows the API's renders. */
export default function BenchmarkCropReview({ layer, targets, current, onSelect, onSave, onSkip }: BenchmarkCropReviewProps) {
	const byTile = useMemo(() => new Map(targets.map((t) => [t.tile_id, t])), [targets]);
	const onAnswer = (tileId: number, answer: CropAnswer) => {
		const target = byTile.get(tileId);
		if (!target) return Promise.resolve(false);
		return onSave(target, { ...answer, dataset_id: target.dataset_id, tile_id: tileId, layer, prediction_label_id: target.prediction_label_id });
	};
	return (
		<CropReviewer
			crops={targets.map((t) => ({ id: t.tile_id, classifier: t.classifier }))}
			layer={layer}
			imageOf={(tileId, kind) => {
				const target = byTile.get(tileId);
				return target ? targetImage(target, kind) : null;
			}}
			mine={(tileId) => byTile.get(tileId)?.label ?? null}
			cropId={current?.tile_id ?? null}
			onSelectCrop={(tileId) => {
				const target = byTile.get(tileId);
				if (target) onSelect(target);
			}}
			onAnswer={onAnswer}
			header={current && (current.label ? <LabeledBy review={current.label} /> : <div className="text-xs text-gray-500">Labeled blind: the classifier's verdict shows once the crop has a label.</div>)}
			blind={!current || !isLabeled(current)}
			onSkip={onSkip}
			active
			disabled={false}
		/>
	);
}
