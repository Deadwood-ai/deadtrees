import Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import type VectorSource from "ol/source/Vector";

const MAX_STEPS = 20;

/** What the save needs to tell new, changed and deleted polygons apart, plus the patch's own labels. */
const KEPT_PROPERTIES = [
  "label_data",
  "patch_id",
  "geometry_id",
  "updated_at",
  "is_new",
  "is_modified",
  "replaces_geometry_id",
] as const;

/** One polygon as it was. Never changed after it is made, and its geometry is never put on the map. */
interface PolygonRecord {
  geometry: Geometry;
  properties: Record<string, unknown>;
}

/** The record made from a polygon on the map, and the geometry state it was made from. */
interface Recorded {
  record: PolygonRecord;
  geometry: Geometry;
  revision: number;
}

/**
 * Undo steps of the polygon editor. A step lists the record of every polygon on the layer. A
 * polygon is copied only when it changed since its last record, so steps share the records of
 * untouched polygons and an edit costs the polygons it touches, not the whole layer.
 *
 * OpenLayers reshapes geometries in place. Records therefore hold their own copy, and the
 * geometry's revision tells whether a polygon still matches its record, whichever tool changed it.
 */
export class EditorHistory {
  private steps: PolygonRecord[][] = [];
  private recorded = new WeakMap<Feature<Geometry>, Recorded>();

  get canUndo(): boolean {
    return this.steps.length > 0;
  }

  /** Saves the layer as it is now as an undo step. */
  push(source: VectorSource<Feature<Geometry>>): void {
    // Helper shapes (an AI box) are not part of the edited polygons.
    const polygons = source.getFeatures().filter((f) => f.get("dt_role") !== "bbox");
    this.steps.push(polygons.map((f) => this.currentRecord(f) ?? this.makeRecord(f)));
    if (this.steps.length > MAX_STEPS) this.steps.shift();
  }

  /** Forgets the last step without restoring it. */
  drop(): void {
    this.steps.pop();
  }

  clear(): void {
    this.steps = [];
    this.recorded = new WeakMap();
  }

  /**
   * Puts the layer back to the last step. Polygons that still match it stay as they are; the
   * others are removed and added back as new features, so a tool still holding a changed polygon
   * cannot change the restored one.
   */
  undo(source: VectorSource<Feature<Geometry>>): boolean {
    const step = this.steps.pop();
    if (!step) return false;
    const missing = new Set(step);
    const outdated = source.getFeatures().filter((f) => {
      const record = this.currentRecord(f);
      return !record || !missing.delete(record);
    });
    source.removeFeatures(outdated);
    source.addFeatures([...missing].map((record) => this.restore(record)));
    return true;
  }

  /** The polygon's last record, or undefined when the polygon changed since (or has none). */
  private currentRecord(feature: Feature<Geometry>): PolygonRecord | undefined {
    const recorded = this.recorded.get(feature);
    if (!recorded) return undefined;
    const { record, geometry, revision } = recorded;
    const unchanged =
      feature.getGeometry() === geometry &&
      geometry.getRevision() === revision &&
      KEPT_PROPERTIES.every((key) => feature.get(key) === record.properties[key]);
    return unchanged ? record : undefined;
  }

  private makeRecord(feature: Feature<Geometry>): PolygonRecord {
    const properties = Object.fromEntries(KEPT_PROPERTIES.map((key) => [key, feature.get(key)]));
    return this.remember(feature, { geometry: feature.getGeometry()!.clone(), properties });
  }

  private restore(record: PolygonRecord): Feature<Geometry> {
    const feature = new Feature<Geometry>({ ...record.properties, geometry: record.geometry.clone() });
    this.remember(feature, record);
    return feature;
  }

  private remember(feature: Feature<Geometry>, record: PolygonRecord): PolygonRecord {
    const geometry = feature.getGeometry()!;
    this.recorded.set(feature, { record, geometry, revision: geometry.getRevision() });
    return record;
  }
}
