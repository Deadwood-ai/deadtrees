import { useCallback, useEffect, useState } from "react";
import { useDatasetLabelTypes } from "../../hooks/useDatasetLabelTypes";
import { useModelVariantLabels } from "../../hooks/useModelVariantLabels";
import type { PredictionLayer } from "../../types/auditChecks";
import { ILabelData, type ILabel } from "../../types/labels";

/** Which model's prediction each layer shows in the Audit Review. The prediction step's drop-down
 * and the map's layer panel pick it alike, as on the dataset page; the map, the step's counts and
 * its classifier tiles follow. The preferred model's label until one is picked. */
export interface IShownPredictions {
	/** each layer's active model-prediction labels, newest first */
	variants: Record<PredictionLayer, ILabel[]>;
	preferred: Record<PredictionLayer, number | null>;
	shown: Record<PredictionLayer, number | null>;
	select: (layer: PredictionLayer, labelId: number) => void;
}

export function useShownPredictions(datasetId: number): IShownPredictions {
	const { data: deadwood } = useModelVariantLabels(datasetId, ILabelData.DEADWOOD);
	const { data: forestCover } = useModelVariantLabels(datasetId, ILabelData.FOREST_COVER);
	const preferredLabels = useDatasetLabelTypes({ datasetId });
	const [picked, setPicked] = useState<Partial<Record<PredictionLayer, number>>>({});
	useEffect(() => setPicked({}), [datasetId]);
	const select = useCallback((layer: PredictionLayer, labelId: number) => setPicked((p) => ({ ...p, [layer]: labelId })), []);
	const preferred = { deadwood: preferredLabels.deadwood.data?.id ?? null, forest_cover: preferredLabels.forestCover.data?.id ?? null };
	return {
		variants: { deadwood: deadwood ?? [], forest_cover: forestCover ?? [] },
		preferred,
		shown: { deadwood: picked.deadwood ?? preferred.deadwood, forest_cover: picked.forest_cover ?? preferred.forest_cover },
		select,
	};
}
