import { describe, expect, it } from "vitest";
import { aoiVersionLabel } from "./aoiVersion";

describe("aoiVersionLabel", () => {
	it("names a prediction by its model version", () => {
		expect(aoiVersionLabel({ source: "ml_prediction", model_version: "aoi_segmentation_v2" })).toBe("Model v2");
		expect(aoiVersionLabel({ source: "ml_prediction", model_version: null })).toBe("Model prediction");
	});

	it("names a person's AOI by how it was made", () => {
		expect(aoiVersionLabel({ source: "manual_correction", model_version: null })).toBe("Corrected by hand");
		expect(aoiVersionLabel({ source: "manual", model_version: null })).toBe("Drawn by hand");
	});
});
