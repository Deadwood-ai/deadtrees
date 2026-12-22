// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { IBenchmarkTarget } from "../../../utils/benchmarkLabels";

const tile = (tile_id: number, dataset_id: number, verdict: "ok" | "major"): IBenchmarkTarget => ({
	id: tile_id,
	tile_id,
	dataset_id,
	pixel_x0: 0,
	pixel_y0: 0,
	images: [],
	classifier: null,
	prediction_label_id: null,
	context_label_id: null,
	label: {
		id: tile_id,
		dataset_id,
		tile_id,
		layer: "deadwood",
		prediction_label_id: null,
		verdict,
		problems: null,
		note: null,
		in_benchmark: true,
		reviewed_by: null,
		created_at: "2026-11-10T12:00:00",
		reviewer_email: "anna@example.org",
	},
});
const benchmarks = vi.hoisted(() => ({ deadwood: [] as unknown[] }));

vi.mock("../../../hooks/useUserPrivileges", () => ({ useCanOperate: () => ({ canOperate: true }) }));
vi.mock("../../../hooks/useAuditBenchmarks", () => ({
	useBenchmark: (key: string) => ({ data: key === "deadwood" ? benchmarks.deadwood : [], isLoading: false, isError: false, refetch: vi.fn() }),
}));

import BenchmarkTab from "./BenchmarkTab";

function Where() {
	const location = useLocation();
	return <div data-testid="where">{location.pathname + location.search}</div>;
}

beforeAll(() => {
	// Ant Design's table reads the breakpoints
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: (query: string) => ({
			matches: false,
			media: query,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}),
	});
});
beforeEach(() => {
	sessionStorage.clear();
	benchmarks.deadwood = [tile(11, 1, "ok"), tile(12, 1, "major"), tile(21, 2, "major")];
});
afterEach(cleanup);

const renderTab = () =>
	render(
		<MemoryRouter initialEntries={["/dataset-audit?tab=benchmark"]}>
			<Routes>
				<Route path="/dataset-audit" element={<BenchmarkTab />} />
				<Route path="/dataset-audit/benchmark/:benchmark" element={<Where />} />
			</Routes>
		</MemoryRouter>,
	);

const rows = () => within(screen.getByTestId("benchmark-table-deadwood")).queryAllByRole("button", { name: "Open" });

describe("BenchmarkTab filters", () => {
	it("narrow a table to the listed tile ids, and Review steps through only those", () => {
		renderTab();
		expect(rows()).toHaveLength(3);
		fireEvent.change(screen.getByTestId("benchmark-ids-deadwood"), { target: { value: "12, 21" } });
		expect(rows()).toHaveLength(2);
		expect(screen.getByTestId("benchmark-shown-deadwood").textContent).toBe("2");
		fireEvent.click(screen.getByTestId("benchmark-review-deadwood"));
		expect(screen.getByTestId("where").textContent).toBe("/dataset-audit/benchmark/deadwood?ids=12%2C21&mode=review");
	});

	it("take a pasted column of many ids", () => {
		benchmarks.deadwood = Array.from({ length: 80 }, (_, i) => tile(100 + i, 1 + (i % 7), i % 2 ? "ok" : "major"));
		renderTab();
		const ids = Array.from({ length: 60 }, (_, i) => 100 + i).join("\n");
		fireEvent.change(screen.getByTestId("benchmark-ids-deadwood"), { target: { value: ids } });
		expect(screen.getByTestId("benchmark-shown-deadwood").textContent).toBe("60");
		fireEvent.click(screen.getByTestId("benchmark-review-deadwood"));
		expect(screen.getByTestId("where").textContent).toContain(`ids=${Array.from({ length: 60 }, (_, i) => 100 + i).join("%2C")}&mode=review`);
	});

	it("keep a table's filters for the way back from labeling", () => {
		renderTab();
		fireEvent.change(screen.getByTestId("benchmark-ids-deadwood"), { target: { value: "11" } });
		cleanup();
		renderTab();
		expect(rows()).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
		expect(rows()).toHaveLength(3);
	});
});
