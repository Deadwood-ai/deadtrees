// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import Map from "ol/Map";
import { Attribution, Zoom } from "ol/control";
import { DragZoom } from "ol/interaction";
import { enterEditingMapMode } from "./editingMapMode";

// OpenLayers maps watch their size; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

describe("enterEditingMapMode", () => {
  it("pauses box zoom, hides zoom buttons and collapses the attribution, then restores them", () => {
    const zoom = new Zoom();
    const attribution = new Attribution({ collapsible: false });
    const dragZoom = new DragZoom();
    const map = new Map({ controls: [zoom, attribution], interactions: [dragZoom] });

    const restore = enterEditingMapMode(map);
    expect(dragZoom.getActive()).toBe(false);
    expect(map.getControls().getArray()).not.toContain(zoom);
    expect(attribution.getCollapsible()).toBe(true);
    expect(attribution.getCollapsed()).toBe(true);

    restore();
    expect(dragZoom.getActive()).toBe(true);
    expect(map.getControls().getArray()).toContain(zoom);
    expect(attribution.getCollapsible()).toBe(false);
    expect(attribution.getCollapsed()).toBe(false);
  });
});
