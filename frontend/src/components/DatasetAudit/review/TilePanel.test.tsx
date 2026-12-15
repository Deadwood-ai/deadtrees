// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { IPatchQualityLayer, IPatchQualityTile, ITileReview } from "../../../types/auditChecks";

type Toggle = { isMember: (tileId: number | null) => boolean; toggle: (tileId: number | null, addLabel: () => Promise<boolean>) => Promise<void>; pending: boolean };

const calls = vi.hoisted(() => [] as string[]);
const saveReview = vi.hoisted(() => vi.fn());
const ensureTile = vi.hoisted(() => vi.fn());
const freezeTile = vi.hoisted(() => vi.fn());
const benchmark = vi.hoisted(() => ({ toggle: undefined as Toggle | undefined }));

vi.mock("../../../hooks/useAuditChecks", () => ({ useSaveTileReview: () => ({ mutateAsync: saveReview }) }));
vi.mock("../../../hooks/usePatchQuality", () => ({ useEnsureTile: () => ensureTile }));
vi.mock("../../../api/auditImages", () => ({ freezeTile }));
vi.mock("../benchmark/useBenchmarkToggle", () => ({ useBenchmarkToggle: () => benchmark.toggle }));
vi.mock("./CropImage", () => ({
	default: ({ image, decorative }: { image: { kind: string; render_path?: string }; decorative?: boolean }) =>
		decorative ? null : <img data-testid={`image-${image.kind}`} alt={image.kind} data-path={image.render_path} />,
}));

import TilePanel from "./TilePanel";

const scoring: IPatchQualityLayer = {
	scoring_id: 7,
	dataset_id: 5,
	label_id: 70,
	layer: "deadwood",
	model: "deadwood_segmentation_v1_moehring",
	is_preferred: true,
	context_label_id: 40,
	model_version: "patch_quality_v1",
	tiles: 2,
	inside: 2,
	ok: 1,
	minor: 0,
	major: 1,
	ambiguous: 0,
	completed_at: "2026-12-15T10:00:00Z",
};

const square: GeoJSON.Polygon = { type: "Polygon", coordinates: [[[13.4, 52.5], [13.401, 52.5], [13.401, 52.501], [13.4, 52.5]]] };
const tile = (x: number, verdict: IPatchQualityTile["verdict"], p_major: number, tile_id: number | null): IPatchQualityTile => ({
	id: `${x},0`,
	pixel_x0: x,
	pixel_y0: 0,
	geometry: square,
	aoi_share: 1,
	verdict,
	p_ok: 1 - p_major,
	p_minor: 0,
	p_major,
	p_ambiguous: 0,
	tile_id,
});
// ranked by p major: a major tile no one reviewed yet, then an ok one with its audit tile
const tiles = [tile(512, "major", 0.8, null), tile(0, "ok", 0.1, 41)];

const onSelectTile = vi.fn();
const renderPanel = (shown: IPatchQualityTile, reviews: ITileReview[] = []) =>
	render(<TilePanel datasetId={5} scoring={scoring} tiles={tiles} tile={shown} onSelectTile={onSelectTile} reviews={reviews} disabled={false} />);

beforeEach(() => {
	calls.length = 0;
	benchmark.toggle = undefined;
	onSelectTile.mockReset();
	ensureTile.mockReset().mockImplementation(async (t: IPatchQualityTile) => {
		calls.push("ensure");
		return t.tile_id ?? 99;
	});
	freezeTile.mockReset().mockImplementation(async () => {
		calls.push("freeze");
		return [];
	});
	saveReview.mockReset().mockImplementation(async () => {
		calls.push("save");
		return {};
	});
});
afterEach(cleanup);

describe("TilePanel", () => {
	it("shows the classifier's verdict and the API's renders of the tile and the scored prediction", () => {
		renderPanel(tiles[0]);
		expect(screen.getByTestId("tile-position").textContent).toBe("Tile 1 of 2");
		expect(screen.getByTestId("classifier-verdict").textContent).toContain("Major");
		expect(screen.getByTestId("classifier-verdict").textContent).toContain("p major 0.80");
		expect(screen.getByTestId("image-raw").dataset.path).toBe("5/512/0/raw.jpg");
		expect(screen.getByTestId("image-deadwood_overlay").dataset.path).toBe("5/512/0/overlay-70.jpg");
	});

	it("starts from the classifier's verdict and stores yours on the scored prediction, making the audit tile first", async () => {
		renderPanel(tiles[0]);
		// major needs a failure mode before it can be saved
		expect((screen.getByTestId("tile-save") as HTMLButtonElement).disabled).toBe(true);
		fireEvent.keyDown(window, { key: "1" });
		fireEvent.click(screen.getByTestId("tile-save"));
		await waitFor(() => expect(saveReview).toHaveBeenCalled());
		expect(ensureTile).toHaveBeenCalledWith(tiles[0]);
		expect(saveReview).toHaveBeenCalledWith({ dataset_id: 5, tile_id: 99, layer: "deadwood", prediction_label_id: 70, verdict: "ok", problems: {}, note: null, in_benchmark: false });
		expect(freezeTile).not.toHaveBeenCalled();
		// on to the next tile by p major
		await waitFor(() => expect(onSelectTile).toHaveBeenCalledWith("0,0"));
	});

	it("puts the tile into the benchmark for operators: its pictures are frozen before the label is stored", async () => {
		const toggle = vi.fn(async (tileId: number | null, addLabel: () => Promise<boolean>) => {
			calls.push(`toggle ${tileId}`);
			await addLabel();
		});
		benchmark.toggle = { isMember: () => false, toggle, pending: false };
		renderPanel(tiles[0]);
		// major, with dead trees missed
		fireEvent.keyDown(window, { key: "a" });
		fireEvent.keyDown(window, { key: "b" });
		await waitFor(() => expect(saveReview).toHaveBeenCalled());
		expect(toggle).toHaveBeenCalledWith(99, expect.any(Function));
		expect(freezeTile).toHaveBeenCalledWith({ dataset_id: 5, tile_id: 99, label_ids: [70, 40] });
		expect(calls.indexOf("freeze")).toBeLessThan(calls.indexOf("save"));
		expect(saveReview).toHaveBeenCalledWith(expect.objectContaining({ tile_id: 99, verdict: "major", problems: { m1_dead_missed: true }, in_benchmark: true }));
	});

	it("shows the newest verdict a person gave on this prediction and starts from it", () => {
		const review: ITileReview = {
			id: 3,
			dataset_id: 5,
			tile_id: 41,
			layer: "deadwood",
			prediction_label_id: 70,
			verdict: "minor",
			problems: { m2_dw_on_live_vegetation: true },
			note: null,
			in_benchmark: true,
			reviewed_by: "u1",
			created_at: "2026-12-14T10:00:00Z",
			reviewer_email: "anna@example.org",
		};
		renderPanel(tiles[1], [review, { ...review, id: 2, prediction_label_id: 30, verdict: "major" }]);
		expect(screen.getByTestId("tile-review").textContent).toContain("Verdict Minor by anna on 14 Dec 2026, in the benchmark");
		// Ant Design marks the picked button (in tests every radio group shares one name, so the inputs cannot tell)
		expect(screen.getByText("2 Minor").closest("label")?.className).toContain("ant-radio-button-wrapper-checked");
	});
});
