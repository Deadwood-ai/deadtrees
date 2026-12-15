import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Segmented, Slider, Tag } from "antd";
import { CheckOutlined, LeftOutlined, RightOutlined } from "@ant-design/icons";
import type { IShownImage, ITileReview, ITileVerdict, PredictionLayer } from "../../../types/auditChecks";
import type { CropImageKind } from "../../../utils/auditChecks";
import { VERDICT_COLOR, stepCrop } from "../../../utils/auditChecks";
import { LAYER_MODES, MODE_KEYS, needsFailureMode, suggestedLayer } from "../../../utils/cropAnswers";
import { useAuditShortcuts } from "../checks/useAuditShortcuts";
import ClassifierVerdict from "./ClassifierVerdict";
import CropAnswerPanel, { OVERLAY, PREDICTION_LABELS } from "./CropAnswerPanel";
import CropImage from "./CropImage";
import CropImages from "./CropImages";
import { useCropAnswer, type CropAnswer } from "./useCropAnswer";
import { usePredictionOpacity } from "./usePredictionOpacity";

/** A crop to review, in review order. */
export interface ICropReviewItem {
	id: number;
	/** the patch classifier's verdict on the tile; null where it did not score it */
	classifier: ITileVerdict | null;
}

export interface CropReviewerProps {
	crops: ICropReviewItem[];
	/** the prediction layer you answer on each crop: the benchmark's */
	layer: PredictionLayer;
	/** the crop's picture: raw, or the layer's prediction over it */
	imageOf: (cropId: number, kind: CropImageKind) => IShownImage | null;
	/** the answer a tile has on the layer: its benchmark label */
	mine: (cropId: number) => Pick<ITileReview, "verdict" | "problems" | "note"> | null;
	cropId: number | null;
	onSelectCrop: (cropId: number) => void;
	/** stores the answer on one tile; false when nothing was saved */
	onAnswer: (cropId: number, answer: CropAnswer) => Promise<boolean>;
	/** above the images, e.g. who labeled the crop */
	header?: ReactNode;
	/** the keys work: the reviewer is on screen */
	active: boolean;
	disabled: boolean;
	/** the classifier stays hidden until you answer: the benchmark labels blind */
	blind?: boolean;
	/** a random new benchmark tile: on to another one without labeling this one */
	onSkip?: () => void;
}

const NO_CALL = "#d1d5db";

/** The benchmark's crop review: a crop large with its prediction, the strip of all crops, the
 * classifier's verdict (once the crop has a label) and your answer per failure mode.
 * Keys: ← → crops, Tab next without your answer, T raw or prediction, V side by side,
 * - + prediction opacity (also [ ]), A S D F G H a failure mode yes or no, O the other failure
 * mode, 1 2 3 4 decision, Enter save and on. */
export default function CropReviewer(props: CropReviewerProps) {
	const { crops, layer, imageOf, mine, cropId, onSelectCrop, onAnswer, header, active, disabled, blind, onSkip } = props;
	const [sideBySide, setSideBySide] = useState(true);
	const [showPrediction, setShowPrediction] = useState(true);
	const { opacity, setOpacity, weaker, stronger } = usePredictionOpacity();

	const index = crops.findIndex((c) => c.id === cropId);
	const crop = index >= 0 ? crops[index] : null;
	const answered = (id: number) => !!mine(id);
	// a new label starts blank: the benchmark labels blind
	const answer = useCropAnswer({ layer, crop: crop?.id ?? null, saved: mine, suggested: () => suggestedLayer(null, layer), onAnswer, disabled });
	const { draft, edited, saving } = answer;

	const goTo = (id: number | null) => {
		if (id === null) return;
		onSelectCrop(id);
	};
	const step = (by: 1 | -1) => goTo(stepCrop(crops, cropId, by));
	/** The next crop without your answer after this one, or null when you answered all. */
	const nextOpen = (): number | null => {
		const from = Math.max(0, crops.findIndex((c) => c.id === cropId));
		for (let n = 1; n <= crops.length; n++) {
			const c = crops[(from + n) % crops.length];
			if (c.id !== cropId && !answered(c.id)) return c.id;
		}
		return null;
	};
	/** Where Save and Enter go: the next crop without your answer, else (reviewing a benchmark's
	 * labels) the next crop in the list, stopping at the last. */
	const nextAfter = (): number | null => nextOpen() ?? crops[index + 1]?.id ?? null;

	/** Saves a crop's answer and goes to the next crop (see nextAfter). */
	const save = async () => {
		if (!(await answer.store())) return;
		goTo(nextAfter());
	};
	/** A crop's colour in the strip: your answer, else the classifier's verdict. Blind: nothing before your answer. */
	const stripColor = (id: number): string => {
		const own = mine(id);
		if (own) return VERDICT_COLOR[own.verdict];
		const call = blind ? null : crops.find((c) => c.id === id)?.classifier?.verdict;
		return call ? VERDICT_COLOR[call] : NO_CALL;
	};
	// one crop alone (a random benchmark tile) has nothing to step through
	const several = crops.length > 1;
	// Enter saves a crop you have not answered or changed since; on an answered one it goes on
	const enter = () => {
		if (crop && (!answered(crop.id) || edited(crop.id))) return void save();
		goTo(nextAfter());
	};

	useAuditShortcuts(
		{
			ArrowRight: () => step(1),
			ArrowLeft: () => step(-1),
			Tab: () => goTo(nextOpen()),
			// from side by side T shows the prediction alone, then switches raw and prediction
			t: () => {
				setShowPrediction((p) => (sideBySide ? true : !p));
				setSideBySide(false);
			},
			v: () => setSideBySide((s) => !s),
			// - and + work on every layout; [ and ] need AltGr or Option on German keyboards
			"-": weaker,
			"+": stronger,
			"=": stronger,
			"[": weaker,
			"]": stronger,
			...answer.keys,
			Enter: enter,
		},
		active && !!crop,
	);
	// before a crop is picked, any of the crop keys starts with the first one
	useAuditShortcuts({ Enter: () => goTo(crops[0]?.id ?? null), ArrowRight: () => goTo(crops[0]?.id ?? null) }, active && !crop);

	return (
		<div className="flex h-full min-h-0 w-full gap-3" data-testid="crop-reviewer">
			<div className="flex min-w-0 flex-1 flex-col gap-2">
				{header}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-sm font-semibold">
						{several && (
							<>
								<Button size="small" icon={<LeftOutlined />} aria-label="Previous crop" onClick={() => step(-1)} />
								<span data-testid="crop-position">{crop ? `Crop ${index + 1} of ${crops.length}` : `${crops.length} crops`}</span>
								<Button size="small" icon={<RightOutlined />} aria-label="Next crop" onClick={() => step(1)} />
							</>
						)}
						{crop && answered(crop.id) && !edited(crop.id) && (
							<Tag className="m-0 font-normal" color="blue" icon={<CheckOutlined />}>
								answered
							</Tag>
						)}
					</div>
					<div className="flex flex-wrap items-center gap-1.5">
						{/* first and always in place (hidden on the raw image), so the buttons never move */}
						<label
							className={`flex items-center gap-1.5 text-xs text-gray-600 ${sideBySide || showPrediction ? "" : "invisible"}`}
							title="How strongly the prediction shows over the raw image (- and +)"
						>
							Prediction
							<Slider
								className="!my-0 w-24"
								min={0}
								max={100}
								step={10}
								// the arrow keys stay with the crops
								keyboard={false}
								value={Math.round(opacity * 100)}
								onChange={(v) => setOpacity(v / 100)}
								tooltip={{ formatter: (v) => `${v}%` }}
								aria-label="Prediction opacity"
								data-testid="crop-prediction-opacity"
							/>
							<span className="w-8 tabular-nums">{Math.round(opacity * 100)}%</span>
						</label>
						<Segmented
							size="small"
							value={sideBySide ? "both" : showPrediction ? "prediction" : "raw"}
							onChange={(v) => {
								setSideBySide(v === "both");
								setShowPrediction(v !== "raw");
							}}
							options={[
								{ label: "Side by side (V)", value: "both" },
								{ label: "Raw", value: "raw" },
								{ label: "Prediction", value: "prediction" },
							]}
						/>
					</div>
				</div>
				{crop ? (
					<CropImages
						raw={imageOf(crop.id, "raw")}
						prediction={imageOf(crop.id, OVERLAY[layer])}
						predictionLabel={PREDICTION_LABELS[layer]}
						sideBySide={sideBySide}
						showPrediction={showPrediction}
						opacity={opacity}
						resetKey={crop.id}
					/>
				) : (
					<div className="flex flex-1 items-center justify-center">
						<Button type="primary" onClick={() => goTo(crops[0]?.id ?? null)}>
							Start with crop 1 of {crops.length} (Enter)
						</Button>
					</div>
				)}
				{/* the next crop's images load while you answer this one */}
				<div hidden>
					{crop &&
						[nextOpen() ?? stepCrop(crops, cropId, 1)].flatMap((id) =>
							id === null || id === crop.id
								? []
								: [imageOf(id, "raw"), imageOf(id, OVERLAY[layer])].flatMap((image) =>
										image ? [<CropImage key={"render_path" in image ? image.render_path : image.storage_path} image={image} />] : [],
									),
						)}
				</div>
				{several && <CropStrip crops={crops} cropId={cropId} color={stripColor} answered={answered} onSelect={goTo} />}
				<div className="text-[11px] text-gray-500">
					{several && <>← → crops · Tab next without your answer · </>}T raw or prediction · V side by side · - + prediction opacity · scroll to zoom
				</div>
			</div>
			<aside className="flex w-80 flex-shrink-0 flex-col gap-3 overflow-y-auto border-l border-gray-100 pl-3">
				{crop && !blind && crop.classifier && <ClassifierVerdict verdict={crop.classifier} />}
				{crop && draft && <CropAnswerPanel {...answer.panel} onSubmit={enter} />}
				{crop && (
					<div className="mt-auto flex flex-col gap-1.5 border-t border-gray-100 pt-2">
						{onSkip && (
							<Button block disabled={disabled || saving} onClick={onSkip} data-testid="benchmark-skip">
								Skip (K)
							</Button>
						)}
						<Button
							type="primary"
							block
							loading={saving}
							disabled={disabled || (!!draft && needsFailureMode(draft))}
							onClick={() => void save()}
							data-testid="crop-save"
						>
							Save and next (Enter)
						</Button>
						<div className="text-[11px] text-gray-500">
							{MODE_KEYS.slice(0, LAYER_MODES[layer].length).join(" ").toUpperCase()} failure mode yes or no · O other · 1 2 3 4 decision · Enter save and
							next
						</div>
					</div>
				)}
			</aside>
		</div>
	);
}

/** All crops at once, coloured by decision; the selected one ringed. */
function CropStrip({
	crops,
	cropId,
	color,
	answered,
	onSelect,
}: {
	crops: ICropReviewItem[];
	cropId: number | null;
	color: (id: number) => string;
	answered: (id: number) => boolean;
	onSelect: (id: number) => void;
}) {
	// one row that scrolls, however many tiles: the current one stays in view
	const strip = useRef<HTMLDivElement>(null);
	useEffect(() => {
		strip.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
	}, [cropId]);
	return (
		<div ref={strip} className="flex gap-1 overflow-x-auto px-1 py-1.5" data-testid="crop-strip">
			{crops.map((c, i) => {
				const background = color(c.id);
				const mine = answered(c.id);
				return (
					<button
						key={c.id}
						type="button"
						className={`h-6 min-w-[2.25rem] shrink-0 rounded border-0 px-1.5 text-xs font-medium ${background === NO_CALL ? "text-gray-700" : "text-white"} ${
							c.id === cropId ? "ring-2 ring-gray-900 ring-offset-1" : ""
						}`}
						style={{ background }}
						aria-label={`Crop ${i + 1}${mine ? ", answered" : ""}`}
						aria-current={c.id === cropId}
						onClick={() => onSelect(c.id)}
					>
						{i + 1}
					</button>
				);
			})}
		</div>
	);
}
