// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { IPatchQualityLayer, IPatchQualityTile } from "../../../types/auditChecks";
import type { ILabel } from "../../../types/labels";
import { INITIAL_CHECK_VIEW, type IAuditCheckView } from "../checks/auditCheckView";
import type { IShownPredictions } from "../useShownPredictions";

const tilesOf = vi.hoisted(() => vi.fn());
vi.mock("../../../hooks/usePatchQuality", () => ({
	usePatchQualityTiles: (_: number, scoringId: number | undefined) => ({ data: tilesOf(scoringId), isLoading: false, isError: false, refetch: vi.fn() }),
}));

import PredictionStep from "./PredictionStep";

const scoring = (scoring_id: number, model: string, is_preferred: boolean, major: number): IPatchQualityLayer => ({
	scoring_id,
	dataset_id: 5,
	label_id: scoring_id * 10,
	layer: "deadwood",
	model,
	is_preferred,
	context_label_id: null,
	model_version: "patch_quality_v1",
	tiles: 120,
	inside: 100,
	ok: 60,
	minor: 25,
	major,
	ambiguous: 5,
	completed_at: "2026-12-15T10:00:00Z",
});
const scorings = [scoring(3, "deadwood_treecover_combined_v2", false, 30), scoring(7, "deadwood_segmentation_v1_moehring", true, 10)];
// the layer's labels as the drop-downs list them; label 90 has no scoring yet
const label = (id: number, module: string, checkpoint_name: string) => ({ id, model_config: { module, checkpoint_name } }) as unknown as ILabel;
const variants = [label(90, "deadwood_treecover_combined_v2", "seed300.safetensors"), label(30, "deadwood_treecover_combined_v2", "seed200.safetensors"), label(70, "deadwood_segmentation_v1_moehring", "segformer_b5.safetensors")];
const select = vi.fn();
const shownAs = (deadwood: number | null): IShownPredictions => ({
	variants: { deadwood: variants, forest_cover: [] },
	preferred: { deadwood: 70, forest_cover: null },
	shown: { deadwood, forest_cover: null },
	select,
});

const square: GeoJSON.Polygon = { type: "Polygon", coordinates: [[[13.4, 52.5], [13.401, 52.5], [13.401, 52.501], [13.4, 52.5]]] };
const tile = (x: number, verdict: IPatchQualityTile["verdict"], p_major: number, aoi_share = 1): IPatchQualityTile => ({
	id: `${x},0`,
	pixel_x0: x,
	pixel_y0: 0,
	geometry: square,
	aoi_share,
	verdict,
	p_ok: 0,
	p_minor: 0,
	p_major,
	p_ambiguous: 0,
	tile_id: null,
});

beforeAll(() => {
	// Ant Design's table reads the breakpoints
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: (query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }),
	});
});
beforeEach(() => tilesOf.mockReset().mockReturnValue([tile(512, "major", 0.91), tile(0, "minor", 0.4, 0.5)]));
afterEach(cleanup);

const setView = vi.fn();
const renderStep = (shown: number | null = 70, open = true, view: Partial<IAuditCheckView> = {}) =>
	render(<PredictionStep layer="deadwood" datasetId={5} scorings={scorings} predictions={shownAs(shown)} open={open} view={{ ...INITIAL_CHECK_VIEW, section: "deadwood", ...view }} setView={setView} tileReviews={[]} />);

describe("PredictionStep", () => {
	it("shows the preferred prediction's counts and its tiles ranked by p major", () => {
		renderStep();
		expect(screen.getByTestId("audit-prediction-model").textContent).toContain("deadwood_segmentation_v1_moehring · segformer_b5.safetensors (preferred)");
		expect(screen.getByTestId("audit-layer-counts").textContent).toContain("Total 95");
		expect(screen.getByTestId("audit-layer-counts").textContent).toContain("Major 10 (11%)");
		expect(tilesOf).toHaveBeenCalledWith(7);
		const rows = within(screen.getByTestId("audit-tile-list")).getAllByRole("row").slice(1);
		expect(rows.map((r) => r.textContent)).toEqual(["1Major0.91100%", "2Minor0.4050%"]);
	});

	it("opens a tile from the list", () => {
		renderStep();
		fireEvent.click(within(screen.getByTestId("audit-tile-list")).getByText("0.91"));
		expect(setView).toHaveBeenCalledWith({ tile: "512,0" });
	});

	it("shows the prediction picked here or in the map's layer panel, open or closed", () => {
		renderStep(30);
		expect(screen.getByTestId("audit-prediction-model").textContent).toContain("seed200.safetensors");
		expect(screen.getByTestId("audit-layer-counts").textContent).toContain("Major 30");
		expect(tilesOf).toHaveBeenLastCalledWith(3);
		cleanup();
		renderStep(30, false);
		expect(screen.getByTestId("audit-layer-counts").textContent).toContain("Major 30");
		// a closed step lists no tiles
		expect(screen.queryByTestId("audit-tile-list")).toBeNull();
	});

	it("picks another model's prediction for the layer", () => {
		renderStep();
		fireEvent.mouseDown(within(screen.getByTestId("audit-prediction-model")).getByRole("combobox"));
		fireEvent.click(screen.getByText("deadwood_treecover_combined_v2 · seed200.safetensors"));
		expect(select).toHaveBeenCalledWith("deadwood", 30);
	});

	it("says when the classifier has not scored the prediction, and still lets you pick another", () => {
		renderStep(90);
		expect(screen.getByText("The classifier has not scored this prediction yet.")).toBeTruthy();
		expect(screen.getByTestId("audit-prediction-model").textContent).toContain("seed300.safetensors");
		cleanup();
		render(<PredictionStep layer="forest_cover" datasetId={5} scorings={scorings} predictions={shownAs(70)} open view={INITIAL_CHECK_VIEW} setView={setView} tileReviews={[]} />);
		expect(screen.getByText("The classifier has not scored this prediction yet.")).toBeTruthy();
	});
});
