import type { IPatchQualityLayer, ITileReview, PredictionLayer } from "../../../types/auditChecks";
import { VERDICT_COLOR, VERDICT_WORD } from "../../../utils/auditChecks";
import { pickScoring, scoringCounts } from "../../../utils/patchQuality";
import ModelVariantSelect from "../../DatasetDetailsMap/ModelVariantSelect";
import LayerCounts from "../checks/LayerCounts";
import type { IAuditCheckView } from "../checks/auditCheckView";
import type { IShownPredictions } from "../useShownPredictions";
import TileList from "./TileList";

interface PredictionStepProps {
	layer: PredictionLayer;
	datasetId: number;
	/** the prediction labels the patch classifier scored on the dataset */
	scorings: IPatchQualityLayer[];
	/** which model's prediction the step shows, picked here or in the map's layer panel */
	predictions: IShownPredictions;
	/** the step is open: its scoring can be picked and its tiles list */
	open: boolean;
	view: IAuditCheckView;
	setView: (patch: Partial<IAuditCheckView>) => void;
	/** the dataset's tile reviews, newest first */
	tileReviews: ITileReview[];
}

const LEGEND = (["ok", "minor", "major", "ambiguous"] as const).map((v) => ({ verdict: v, word: VERDICT_WORD[v], color: VERDICT_COLOR[v] }));

/** Steps 6 and 7: the patch classifier's verdicts on a prediction layer. A drop-down picks the
 * model's prediction, as the map's layer panel does (the preferred model's counts for the
 * dataset); its counts over the tiles at least 90 % inside the AOI with each verdict's share of
 * OK + minor + major (the major share); and the tiles ranked by p major, which open on the map.
 * The layer never needs review. */
export default function PredictionStep({ layer, datasetId, scorings, predictions, open, view, setView, tileReviews }: PredictionStepProps) {
	const scoring = pickScoring(scorings, layer, predictions.shown[layer]);
	const picker = predictions.variants[layer].length > 0 && (
		<label className="flex flex-col gap-1 text-xs">
			Prediction
			<ModelVariantSelect
				variants={predictions.variants[layer]}
				value={predictions.shown[layer]}
				onChange={(labelId) => predictions.select(layer, labelId)}
				preferredId={predictions.preferred[layer]}
				testId="audit-prediction-model"
			/>
		</label>
	);
	if (!scoring) {
		return (
			<div className="flex flex-col gap-2">
				{picker}
				<span className="text-xs text-gray-500">The classifier has not scored this prediction yet.</span>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-2" data-testid={`audit-prediction-step-${layer}`}>
			{picker}
			<LayerCounts counts={scoringCounts(scoring)} caption={`over the ${scoring.inside} tiles at least 90% in the AOI`} />
			<div className="text-[11px] text-gray-500">
				No review needed: a trained image classifier judged every 51 m tile. A verdict of yours on a tile is optional and changes no count.
			</div>
			{open && (
				<>
					<div className="flex flex-wrap items-center gap-x-2 text-[11px] text-gray-600" aria-label="Tile colours">
						{LEGEND.map(({ verdict, word, color }) => (
							<span key={verdict} className="inline-flex items-center gap-1">
								<span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: color }} />
								{word}
							</span>
						))}
						<span className="text-gray-500">dashed: under 90% in the AOI</span>
					</div>
					<TileList datasetId={datasetId} scoring={scoring} tile={view.tile} onSelectTile={(tile) => setView({ tile })} reviews={tileReviews} />
				</>
			)}
		</div>
	);
}
