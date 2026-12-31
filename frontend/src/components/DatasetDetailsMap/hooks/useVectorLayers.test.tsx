// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { Map as OLMap } from "ol";

vi.mock("../../../hooks/useSupabase", () => ({ supabase: { rpc: vi.fn() } }));

import { useVectorLayers } from "./useVectorLayers";

// jsdom has none; the map only watches its own size with it.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

interface LabelIds {
	deadwoodLabelId?: number;
	forestCoverLabelId?: number;
}

function setup(initialProps: LabelIds) {
	const map = new OLMap({});
	const hook = renderHook(
		(ids: LabelIds) => useVectorLayers({ map, isForestCoverDone: true, getDeadwoodVisible: () => false, opacity: 0.4, ...ids }),
		{ initialProps },
	);
	return { map, hook };
}

afterEach(cleanup);

describe("useVectorLayers", () => {
	it("adds a layer whose label arrives after the map, as the layer panel says, and hands it out", () => {
		const { map, hook } = setup({});
		expect(map.getLayers().getLength()).toBe(0);

		hook.rerender({ deadwoodLabelId: 1 });
		const deadwood = hook.result.current.deadwoodLayer;
		// hover and click attach to the returned layer
		expect(deadwood).not.toBeNull();
		expect(map.getLayers().getArray()).toContain(deadwood);
		expect(deadwood!.getVisible()).toBe(false);
		expect(deadwood!.getOpacity()).toBe(0.4);
	});

	it("keeps the layer on the map when the other label arrives", () => {
		const { map, hook } = setup({ deadwoodLabelId: 1 });
		const deadwood = hook.result.current.deadwoodLayer;

		hook.rerender({ deadwoodLabelId: 1, forestCoverLabelId: 2 });
		expect(hook.result.current.deadwoodLayer).toBe(deadwood);
		expect(map.getLayers().getArray()).toContain(deadwood);
		expect(hook.result.current.forestCoverLayer).not.toBeNull();

		hook.unmount();
		expect(map.getLayers().getLength()).toBe(0);
	});
});
