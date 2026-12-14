import { describe, expect, it } from "vitest";
import { aoiVersionLabel } from "./aoiVersion";

describe("aoiVersionLabel", () => {
	it("names a prediction by its model version", () => {
		expect(aoiVersionLabel({ source: "ml_prediction", model_version: "aoi_segmentation_v2" })).toBe("Model v2");
		expect(aoiVersionLabel({ source: "ml_prediction", model_version: null })).toBe("Model prediction");
	});

	it("names a drawn or corrected AOI manual", () => {
		expect(aoiVersionLabel({ source: "manual_correction", model_version: null })).toBe("Manual");
		expect(aoiVersionLabel({ source: "manual", model_version: null })).toBe("Manual");
	});
});
