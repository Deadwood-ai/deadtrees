import { Polygon } from "ol/geom";
import type { Coordinate } from "ol/coordinate";

/** The AOI model stores an empty MultiPolygon when it finds no usable area. Readers see that as
 * no geometry (nothing to draw, edit or place patches in) plus `noUsableArea`, which says why. */
export function withoutEmptyGeometry<T extends { geometry?: unknown }>(aoi: T): T & { noUsableArea: boolean } {
  const coordinates = (aoi.geometry as { coordinates?: unknown[] } | null | undefined)?.coordinates;
  const noUsableArea = Array.isArray(coordinates) && coordinates.length === 0;
  return { ...aoi, geometry: noUsableArea ? null : aoi.geometry, noUsableArea };
}

const ringContains = (ring: Coordinate[], point: Coordinate) => new Polygon([ring]).intersectsCoordinate(point);
const ringArea = (ring: Coordinate[]) => Math.abs(new Polygon([ring]).getArea());

/** Polygons covering everything outside an AOI, given as polygons of rings (outer ring, then
 * holes): the frame minus each AOI part, plus each hole (an unusable area inside a part, which
 * the AOI model keeps from v2 on) minus the AOI parts lying in it. Each part is cut from the
 * innermost hole around it only, so the polygons never overlap. */
export function aoiMaskPolygons(aoi: Coordinate[][][], frame: Coordinate[]): Coordinate[][][] {
  const outerRings = aoi.map((rings) => rings[0]).filter((ring) => ring?.length);
  const holes = aoi.flatMap((rings) => rings.slice(1)).filter((ring) => ring.length);
  const innermostHole = (ring: Coordinate[]) =>
    holes
      .filter((hole) => ringContains(hole, ring[0]))
      .reduce<Coordinate[] | undefined>((inner, hole) => (inner && ringArea(inner) < ringArea(hole) ? inner : hole), undefined);
  const enclosing = outerRings.map(innermostHole);
  const partsIn = (container: Coordinate[] | undefined) => outerRings.filter((_, i) => enclosing[i] === container);

  return [[frame, ...partsIn(undefined)], ...holes.map((hole) => [hole, ...partsIn(hole)])];
}
