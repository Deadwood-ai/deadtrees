// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { IDataset } from "../../types/dataset";

const { state, createOrthoCogSource } = vi.hoisted(() => ({
	state: {
		labels: { deadwood: {}, forestCover: {}, isLoading: true } as object,
		aoi: { data: undefined, isLoading: true } as object,
	},
	createOrthoCogSource: vi.fn(() => ({ on: vi.fn(), getView: () => new Promise(() => {}), clear: vi.fn(), dispose: vi.fn() })),
}));

vi.mock("../../hooks/useSupabase", () => ({ supabase: {} }));
vi.mock("../../hooks/useDatasetLabelTypes", () => ({ useDatasetLabelTypes: () => state.labels }));
vi.mock("../../hooks/useDatasetAudit", () => ({ useDatasetAOI: () => state.aoi }));
vi.mock("../../hooks/useDatasetAccess", () => ({
	useDatasetFileUrls: () => ({ cogUrl: "https://example.org/1_cog.tif", thumbnailUrl: null, cogError: null }),
}));
vi.mock("../../hooks/useIsMobile", () => ({ useIsMobile: () => false }));
vi.mock("../../utils/cogSource", () => ({ createOrthoCogSource, MAP_MAX_TILES_LOADING: 16 }));

import { MapInstanceProvider } from "./hooks";
import BaseMap from "./BaseMap";

const dataset = { id: 1, file_name: "1.tif", is_cog_done: true } as IDataset;
const page = () => (
	<MapInstanceProvider>
		<BaseMap data={dataset} />
	</MapInstanceProvider>
);

afterEach(cleanup);

describe("BaseMap", () => {
	it("opens the drone image before labels and AOI have loaded, and only once", () => {
		const view = render(page());
		expect(createOrthoCogSource).toHaveBeenCalledTimes(1);

		state.labels = { deadwood: { data: { id: 5 } }, forestCover: { data: null }, isLoading: false };
		state.aoi = { data: null, isLoading: false };
		view.rerender(page());
		expect(createOrthoCogSource).toHaveBeenCalledTimes(1);
	});
});
