import { Button, message } from "antd";
import { CloseOutlined, LeftOutlined, RightOutlined } from "@ant-design/icons";
import { freezeTile } from "../../../api/auditImages";
import { useSaveTileReview } from "../../../hooks/useAuditChecks";
import { useEnsureTile } from "../../../hooks/usePatchQuality";
import type { IPatchQualityLayer, IPatchQualityTile, ITileReview } from "../../../types/auditChecks";
import { LAYER_LABELS, VERDICT_WORD, stepCrop } from "../../../utils/auditChecks";
import { needsFailureMode, suggestedLayer } from "../../../utils/cropAnswers";
import { newestTileReview, renderedImage } from "../../../utils/patchQuality";
import { useBenchmarkToggle } from "../benchmark/useBenchmarkToggle";
import { useAuditShortcuts } from "../checks/useAuditShortcuts";
import ClassifierVerdict from "./ClassifierVerdict";
import CropAnswerPanel, { OVERLAY, PREDICTION_LABELS } from "./CropAnswerPanel";
import CropImages from "./CropImages";
import { useCropAnswer, type CropAnswer } from "./useCropAnswer";
import { usePredictionOpacity } from "./usePredictionOpacity";

interface TilePanelProps {
	datasetId: number;
	/** the prediction label the tiles were scored on */
	scoring: IPatchQualityLayer;
	/** the scoring's tiles, the highest p_major first */
	tiles: IPatchQualityTile[];
	tile: IPatchQualityTile;
	/** another tile, or none (the panel closes) */
	onSelectTile: (tile: string | null) => void;
	/** the dataset's tile reviews, newest first */
	reviews: ITileReview[];
	disabled: boolean;
}

const when = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** One classifier tile of a prediction step: the classifier's verdict and probabilities, the tile
 * and its prediction as the API renders them, and your verdict, optional: it is stored at once as
 * a tile review of the prediction and changes no count. Operators put the tile into the layer's
 * benchmark (B), labeled with your verdict; its pictures are frozen first.
 * Keys: ← → tiles by p major, 1 2 3 4 decision, A S D F G H failure modes, O other, Enter save
 * and next, B benchmark, - + prediction opacity, Escape close. */
export default function TilePanel({ datasetId, scoring, tiles, tile, onSelectTile, reviews, disabled }: TilePanelProps) {
	const layer = scoring.layer;
	const { mutateAsync: saveReview } = useSaveTileReview();
	const ensureTile = useEnsureTile(datasetId);
	const benchmark = useBenchmarkToggle(layer, datasetId);
	const { opacity, weaker, stronger } = usePredictionOpacity();
	const byId = (id: string) => tiles.find((t) => t.id === id);
	const reviewOf = (t: IPatchQualityTile | undefined) => (t ? newestTileReview(reviews, t.tile_id, layer, scoring.label_id) : null);
	const review = reviewOf(tile);

	const onAnswer = async (id: string, answer: CropAnswer, inBenchmark: boolean) => {
		const target = byId(id);
		if (!target) return false;
		try {
			const tileId = await ensureTile(target);
			// the benchmark keeps the pictures the tile is labeled on, whatever the predictions become
			if (inBenchmark) {
				const labelIds = [scoring.label_id, scoring.context_label_id].filter((l): l is number => l !== null);
				await freezeTile({ dataset_id: datasetId, tile_id: tileId, label_ids: labelIds });
			}
			await saveReview({ ...answer, dataset_id: datasetId, tile_id: tileId, layer, prediction_label_id: scoring.label_id, in_benchmark: inBenchmark });
			return true;
		} catch {
			message.error(inBenchmark ? "The tile was not added to the benchmark. Please try again." : "Your tile verdict was not saved. Please try again.");
			return false;
		}
	};
	const answer = useCropAnswer({
		layer,
		crop: tile.id,
		saved: (id) => reviewOf(byId(id)),
		// your verdict starts from the classifier's
		suggested: (id) => suggestedLayer(byId(id)?.verdict ?? null, layer),
		onAnswer,
		disabled,
	});
	const { draft, saving } = answer;

	const step = (by: 1 | -1) => onSelectTile(stepCrop(tiles, tile.id, by));
	const saveAndNext = async () => {
		if (await answer.store()) step(1);
	};
	// a tile without an audit tile is in no benchmark; the toggle makes one first
	const member = benchmark ? tile.tile_id !== null && benchmark.isMember(tile.tile_id) : null;
	const toggleBenchmark = async () => {
		if (!benchmark || benchmark.pending || disabled) return;
		try {
			const tileId = await ensureTile(tile);
			await benchmark.toggle(tileId, () => answer.store(true));
		} catch {
			message.error("The tile could not be added to the benchmark. Please try again.");
		}
	};

	useAuditShortcuts(
		{
			ArrowRight: () => step(1),
			ArrowLeft: () => step(-1),
			"-": weaker,
			"+": stronger,
			"=": stronger,
			...answer.keys,
			Enter: () => void saveAndNext(),
			b: benchmark ? () => void toggleBenchmark() : undefined,
			Escape: () => onSelectTile(null),
		},
		true,
	);

	return (
		<div className="flex flex-col gap-2" data-testid="tile-panel">
			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 text-sm font-semibold">
					<Button size="small" icon={<LeftOutlined />} aria-label="Previous tile" onClick={() => step(-1)} />
					<span data-testid="tile-position">
						Tile {tiles.indexOf(tile) + 1} of {tiles.length}
					</span>
					<Button size="small" icon={<RightOutlined />} aria-label="Next tile" onClick={() => step(1)} />
				</div>
				<Button size="small" type="text" icon={<CloseOutlined />} aria-label="Close the tile" onClick={() => onSelectTile(null)} />
			</div>
			<ClassifierVerdict verdict={tile} />
			<div className="flex h-56 shrink-0">
				<CropImages
					raw={renderedImage(datasetId, tile, "raw", null)}
					prediction={renderedImage(datasetId, tile, OVERLAY[layer], scoring.label_id)}
					predictionLabel={PREDICTION_LABELS[layer]}
					sideBySide
					showPrediction
					opacity={opacity}
					resetKey={tile.id}
				/>
			</div>
			{review && (
				<div className="text-[11px] text-gray-500" data-testid="tile-review">
					{`Verdict ${VERDICT_WORD[review.verdict]} by ${(review.reviewer_email ?? "a reviewer").split("@")[0]} on ${when(review.created_at)}${review.in_benchmark ? ", in the benchmark" : ""}. A new one replaces it.`}
				</div>
			)}
			<CropAnswerPanel
				{...answer.panel}
				onSubmit={() => void saveAndNext()}
				benchmark={{
					member,
					onToggle: () => void toggleBenchmark(),
					disabled: disabled || saving || !!benchmark?.pending,
					name: `${LAYER_LABELS[layer].toLowerCase()} benchmark`,
				}}
			/>
			<Button type="primary" block loading={saving} disabled={disabled || (!!draft && needsFailureMode(draft))} onClick={() => void saveAndNext()} data-testid="tile-save">
				Save and next (Enter)
			</Button>
			<div className="text-[11px] text-gray-500">← → tiles by p major · 1 2 3 4 decision · A S D F G H failure modes · O other · {benchmark ? "B benchmark · " : ""}- + prediction opacity · Esc close</div>
		</div>
	);
}
