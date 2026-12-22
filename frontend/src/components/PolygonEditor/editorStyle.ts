import type { FeatureLike } from "ol/Feature";
import { Fill, Stroke, Style } from "ol/style";
import { palette } from "../../theme/palette";

export type EditedLayer = "deadwood" | "forest_cover";

/**
 * Outline colours of the label editor. Bright colours only: the outlines sit on dark forest
 * canopy, where the brand greens vanish. Each layer has its own colour for untouched polygons,
 * so it is plain which layer is being edited.
 */
export const EDITOR_COLORS = {
  deadwood: "#FFD400",
  forest_cover: "#00C8FF",
  edited: "#FF4FD8",
  selected: "#FF7A00",
  hover: "#FFFFFF",
} as const;

const FILL = {
  deadwood: "rgba(255, 212, 0, 0.14)",
  forest_cover: "rgba(0, 200, 255, 0.14)",
} as const;

/**
 * Style of one polygon in the editor layer. Selection and hover win over the polygon's state;
 * then approved (green), edited or pending review (magenta), else the layer's own colour.
 */
export function editorPolygonStyle(feature: FeatureLike, layer: EditedLayer): Style {
  const correctionStatus = feature.get("correction_status") as string | null;
  const edited = feature.get("is_new") === true || feature.get("is_modified") === true || correctionStatus === "pending";
  let color: string = EDITOR_COLORS[layer];
  let width = 2.5;
  if (feature.get("dt_selected") === true) {
    color = EDITOR_COLORS.selected;
    width = 4;
  } else if (feature.get("dt_hovered") === true) {
    color = EDITOR_COLORS.hover;
    width = 3;
  } else if (correctionStatus === "approved") {
    color = palette.forest[500];
    width = 2;
  } else if (edited) {
    color = EDITOR_COLORS.edited;
  }
  return new Style({ fill: new Fill({ color: FILL[layer] }), stroke: new Stroke({ color, width }) });
}
