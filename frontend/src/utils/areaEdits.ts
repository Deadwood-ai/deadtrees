import Feature from "ol/Feature";
import type Geometry from "ol/geom/Geometry";
import MultiPolygon from "ol/geom/MultiPolygon";
import Polygon from "ol/geom/Polygon";
import { difference, intersectionGeometry, intersects, union } from "./geometry";

/**
 * Area edits for the label editor: the user marks an area and it is merged into, or cut out
 * of, the polygons of the layer being edited. Results are returned as replacements so the
 * caller applies them as one undo step.
 */
export interface AreaEdit {
  removed: Feature<Geometry>[];
  added: Feature<Geometry>[];
}

/** Merges the area with every polygon it touches into one polygon. */
export function addArea(features: Feature<Geometry>[], area: Geometry): AreaEdit {
  const touched = features.filter((f) => overlaps(f, area));
  let merged: Geometry | null = area.clone();
  for (const f of touched) {
    merged = merged && union(merged, f.getGeometry()!);
  }
  if (!merged) return { removed: [], added: [] };
  return { removed: touched, added: splitParts(merged) };
}

/** Cuts the area out of every polygon it overlaps; polygons fully inside it disappear. */
export function removeArea(features: Feature<Geometry>[], area: Geometry): AreaEdit {
  const touched = features.filter((f) => overlaps(f, area));
  const added = touched.flatMap((f) => {
    const rest = difference(f.getGeometry()!, area);
    return rest ? splitParts(rest) : [];
  });
  return { removed: touched, added };
}

/** Keeps only the parts of each feature that lie inside the area. */
export function clipToArea(features: Feature<Geometry>[], area: Geometry): Feature<Geometry>[] {
  return features.flatMap((f) => {
    const inside = intersectionGeometry(f.getGeometry()!, area);
    return inside ? splitParts(inside) : [];
  });
}

function overlaps(feature: Feature<Geometry>, area: Geometry): boolean {
  const geometry = feature.getGeometry();
  return !!geometry && geometry.intersectsExtent(area.getExtent()) && intersects(geometry, area);
}

/** One feature per polygon part, marked as new so the save diff picks it up. */
function splitParts(geometry: Geometry): Feature<Geometry>[] {
  const parts =
    geometry instanceof MultiPolygon ? geometry.getPolygons() : geometry instanceof Polygon ? [geometry] : [];
  return parts.map((part) => {
    const feature = new Feature<Geometry>(part);
    feature.set("is_new", true);
    return feature;
  });
}

type Point = number[];

/**
 * Turns a freehand lasso stroke into the area the user meant. A stroke rarely ends exactly on
 * its start: it ends on its own path further along, or crosses it. Closing it with a straight
 * line back to the start then leaves a thin wedge or a loose tail, which shows up as slivers in
 * the cut or merged polygons. This closes the stroke where it ends on or crosses its own path
 * and drops the tail. `tolerance` is how near counts as "on the path", in map units.
 */
export function closeLasso(lasso: Polygon, tolerance: number): Polygon {
  const ring = lasso.getCoordinates()[0] ?? [];
  const points = ring.length > 1 && samePoint(ring[0], ring[ring.length - 1]) ? ring.slice(0, -1) : ring;
  const n = points.length;
  if (n < 4) return lasso;
  // Length of the path from the start to each point.
  const along = [0];
  for (let i = 1; i < n; i++) along.push(along[i - 1] + distance(points[i - 1], points[i]));
  const total = along[n - 1];
  const closeTo = (start: Point, from: number, to: number) => {
    const path = points.slice(from, to + 1).filter((p) => !samePoint(p, start));
    return new Polygon([[start, ...path, start]]);
  };

  // The stroke crosses its own path in its last third: the loop between the crossings is the area.
  for (let s = n - 2; s >= 1 && along[s + 1] >= total * (2 / 3); s--) {
    for (let j = 0; j < s - 1 && along[j] < along[s] - 3 * tolerance; j++) {
      const crossing = segmentCrossing(points[j], points[j + 1], points[s], points[s + 1]);
      if (crossing) return closeTo(crossing, j + 1, s);
    }
  }

  // The stroke ends on its own path: close it there, not at the start.
  const end = points[n - 1];
  for (let j = 0; j < n - 2 && along[j + 1] < total - 3 * tolerance; j++) {
    const nearest = nearestOnSegment(end, points[j], points[j + 1]);
    if (distance(end, nearest) <= tolerance) {
      // Ending near the start is the normal case: the straight closing line is right.
      if (j === 0 && distance(nearest, points[0]) <= tolerance) return lasso;
      return closeTo(nearest, j + 1, n - 1);
    }
  }
  return lasso;
}

function samePoint(a: Point, b: Point): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function nearestOnSegment(p: Point, a: Point, b: Point): Point {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared));
  return [a[0] + t * dx, a[1] + t * dy];
}

function segmentCrossing(a: Point, b: Point, c: Point, d: Point): Point | null {
  const r = [b[0] - a[0], b[1] - a[1]];
  const s = [d[0] - c[0], d[1] - c[1]];
  const denominator = r[0] * s[1] - r[1] * s[0];
  if (denominator === 0) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / denominator;
  const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / denominator;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [a[0] + t * r[0], a[1] + t * r[1]];
}
