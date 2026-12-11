import type Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import type { Extent } from "ol/extent";

/**
 * The polygons a Shift+drag box touches: any part of the outline or fill inside the box counts.
 * Helper features on the editor layer (the AI box, area previews) carry a `dt_role` and are skipped.
 */
export function featuresInBox(features: Feature<Geometry>[], box: Extent): Feature<Geometry>[] {
  return features.filter((feature) => {
    if (feature.get("dt_role")) return false;
    const geometry = feature.getGeometry();
    return !!geometry && geometry.intersectsExtent(box);
  });
}
