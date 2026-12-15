import { fromLonLat, toLonLat } from "ol/proj";
import type { IGeorefCheck, IGeorefGrid, IGeorefReferenceEvidence } from "../types/georefCheck";

/** Geometry of a georeferencing check for the audit map: the fitted transform as arrows over
 * the drone image and each match's shift in ground metres. Positions are EPSG:3857. */

type Coordinate = [number, number];

/** A move on the ground: from where the drone image puts a spot to where the reference shows it. */
export interface IGeorefShift {
  from: Coordinate;
  to: Coordinate;
  east_m: number;
  north_m: number;
  metres: number;
}

export interface IGeorefMatchShift extends IGeorefShift {
  inlier: boolean;
}

/** Ground shift between two EPSG:3857 positions (Mercator metres shrink by cos(latitude)). */
function shiftBetween(from: Coordinate, to: Coordinate): IGeorefShift {
  const scale = Math.cos((toLonLat(from)[1] * Math.PI) / 180);
  const east_m = (to[0] - from[0]) * scale;
  const north_m = (to[1] - from[1]) * scale;
  return { from, to, east_m, north_m, metres: Math.hypot(east_m, north_m) };
}

/** Centre of grid pixel (x, y) in EPSG:3857, as the processor's Grid.lonlat places it. */
function gridTo3857(grid: IGeorefGrid, [x, y]: Coordinate): Coordinate {
  const [left, bottom, right, top] = grid.bounds_3857;
  return [left + ((x + 0.5) * (right - left)) / grid.width, top - ((y + 0.5) * (top - bottom)) / grid.height];
}

function applyMatrix(matrix: number[][], [x, y]: Coordinate): Coordinate {
  return [matrix[0][0] * x + matrix[0][1] * y + matrix[0][2], matrix[1][0] * x + matrix[1][1] * y + matrix[1][2]];
}

function transformShift(grid: IGeorefGrid, matrix: number[][], pixel: Coordinate): IGeorefShift {
  return shiftBetween(gridTo3857(grid, pixel), gridTo3857(grid, applyMatrix(matrix, pixel)));
}

/** The fitted transform of a reference, or null when it has none (no fit, or a check without the grid). */
export interface IGeorefTransform {
  /** the shift at the image centre */
  centre: IGeorefShift;
  /** shifts on an even lattice over the image, for arrows on the map */
  lattice: IGeorefShift[];
  rotation_deg: number;
  scale: number;
}

export function fittedTransform(check: IGeorefCheck, reference: IGeorefReferenceEvidence | undefined, steps = 5): IGeorefTransform | null {
  const grid = check.metadata.grid;
  const matrix = reference?.matrix;
  if (!grid || !matrix) return null;
  const { width, height } = grid;
  const lattice: IGeorefShift[] = [];
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < steps; j++) {
      lattice.push(transformShift(grid, matrix, [((i + 0.5) * width) / steps, ((j + 0.5) * height) / steps]));
    }
  }
  return {
    centre: transformShift(grid, matrix, [width / 2, height / 2]),
    lattice,
    // pixel rows run south, so a clockwise turn in pixels is clockwise on the map
    rotation_deg: (Math.atan2(matrix[1][0], matrix[0][0]) * 180) / Math.PI,
    scale: Math.hypot(matrix[0][0], matrix[1][0]),
  };
}

/** The stored matches of a reference as ground shifts. Pairs without the flag are inliers. */
export function matchShifts(reference: IGeorefReferenceEvidence | undefined): IGeorefMatchShift[] {
  return (reference?.sample_pairs ?? []).map(([lonA, latA, lonB, latB, inlier = 1]) => ({
    ...shiftBetween(fromLonLat([lonA, latA]) as Coordinate, fromLonLat([lonB, latB]) as Coordinate),
    inlier: inlier === 1,
  }));
}
