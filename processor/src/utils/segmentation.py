import json

import geopandas as gpd
import numpy as np
import rasterio
import rasterio.enums
import rasterio.warp
import shapely
from rasterio.crs import CRS
from rasterio.vrt import WarpedVRT
from shapely.affinity import affine_transform
from shapely.geometry import Polygon

from .crs import get_utm_string_from_latlon
from .geometry_validation import repair_polygon
from .nodata import has_alpha_band, resolve_nodata_policy


def merge_polygons(contours, hierarchy):
	# https://docs.opencv.org/4.x/d9/d8b/tutorial_py_contours_hierarchy.html
	# hierarchy structure: [next, prev, first_child, parent]
	polygons = []

	idx = 0
	while idx != -1:
		contour = np.squeeze(contours[idx])
		if len(contour) > 2:
			holes = []
			child_idx = hierarchy[idx][2]
			if child_idx != -1:
				while child_idx != -1:
					child = np.squeeze(contours[child_idx])
					if len(child) > 2:
						holes.append(child)
					child_idx = hierarchy[child_idx][0]

			polygons.append(Polygon(shell=contour, holes=holes))

		idx = hierarchy[idx][0]

	return polygons


def mask_to_polygons_scanline(dataset, class_value):
	"""Polygonize pixels matching class_value without loading the full raster.

	Uses rasterio.features.shapes with a Band reference so GDAL reads
	scanline-by-scanline rather than materialising the full array. The band is
	also its own mask, so the background (0) is never traced: in a dense forest
	mask its holes are as many polygons as the trees. Returns polygons in the
	dataset CRS.
	"""
	from rasterio.features import shapes

	if class_value == 0:
		raise ValueError('class 0 is the background and is never polygonized')
	band = rasterio.Band(dataset, 1, dataset.dtypes[0], dataset.shape)
	return _polygons_from_rings(
		geom['coordinates'] for geom, val in shapes(band, mask=band, transform=dataset.transform) if int(val) == class_value
	)


def _polygons_from_rings(polygon_rings) -> list[Polygon]:
	"""Polygons from GeoJSON-style ring lists (shell first), built in one vectorized call."""
	coords, ring_lengths, rings_per_polygon = [], [], []
	for rings in polygon_rings:
		rings_per_polygon.append(len(rings))
		for ring in rings:
			ring_lengths.append(len(ring))
			coords.extend(ring)
	if not rings_per_polygon:
		return []
	linear_rings = shapely.linearrings(
		np.asarray(coords, dtype=np.float64), indices=np.repeat(np.arange(len(ring_lengths)), ring_lengths)
	)
	return list(shapely.polygons(linear_rings, indices=np.repeat(np.arange(len(rings_per_polygon)), rings_per_polygon)))


def mask_to_polygons_in_blocks(dataset, class_value, block_size, padding):
	"""Polygonize pixels matching class_value one block at a time.

	Yields ``(core_bounds, polygons)`` per ``block_size`` pixel block. The polygons
	cover the block plus ``padding`` pixels on each side, so a caller can simplify
	them and clip to ``core_bounds`` (minx, miny, maxx, maxy in the dataset CRS)
	without block-edge artefacts. Neighbouring cores share their edges exactly.
	"""
	from rasterio.features import shapes
	from rasterio.windows import Window
	from rasterio.windows import bounds as window_bounds
	from shapely.geometry import shape as shapely_shape

	for row in range(0, dataset.height, block_size):
		for col in range(0, dataset.width, block_size):
			core = Window(col, row, min(block_size, dataset.width - col), min(block_size, dataset.height - row))
			row_off, col_off = max(row - padding, 0), max(col - padding, 0)
			padded = Window(
				col_off,
				row_off,
				min(col + core.width + padding, dataset.width) - col_off,
				min(row + core.height + padding, dataset.height) - row_off,
			)
			block = dataset.read(1, window=padded)
			matches = block == class_value
			if not matches.any():
				continue
			geometries = shapes(block, mask=matches, transform=dataset.window_transform(padded))
			yield window_bounds(core, dataset.transform), [shapely_shape(geom) for geom, _ in geometries]


# A block clip that GEOS cannot compute in floating point is retried on this grid, in the
# metres of the mask CRS (15646). Snap rounding is robust for valid input; 1 mm is far below
# a pixel. Pieces this close across a block line count as meeting.
BLOCK_CLIP_GRID_SIZE = 0.001
# The block cuts are only needed where a tree cover or deadwood patch would be one polygon
# too heavy for the map tiles and the export. Pieces that meet across block lines are joined
# back into one polygon while the pieces have this many vertices in all; a larger patch keeps
# its cuts, which otherwise show as straight lines through the forest (DT-1681). At 16 bytes
# per vertex that is 1.6 MB, far below the 100 MB polygons that broke the map and the export
# (DT-1668).
MAX_JOINED_BLOCK_VERTICES = 100_000


def mask_to_polygons_cut_where_large(dataset, class_value, block_size, padding, postprocess):
	"""Polygonize pixels matching class_value in blocks, cut only through large patches.

	No step handles a whole forest at once: one polygon with 87k holes and 5M vertices kept
	post-processing busy for hours (DT-1379). Each block's polygons, which cover its
	``padding`` margin, go through ``postprocess`` (area filter, simplification) and are
	clipped to the block, so neighbours meet without gaps. Pieces that meet across block
	lines are then joined again unless the patch has more than ``MAX_JOINED_BLOCK_VERTICES``.
	Used by every tree cover and deadwood model, so they all cut by the same rule.
	The dataset CRS must be metric. Returns polygons in it.
	"""
	pieces = []
	for core_bounds, block_polygons in mask_to_polygons_in_blocks(dataset, class_value, block_size, padding):
		# A full intersection, not clip_by_rect: GEOS's rectangle clipping can build a
		# three-point ring where a boundary runs along the block edge (13412).
		block = shapely.box(*core_bounds)
		for polygon in postprocess(block_polygons):
			for part in explode_polygons(_clip_to_block(polygon, block)):
				pieces.extend((piece, core_bounds) for piece in explode_polygons(repair_polygon(part)))
	return _join_across_blocks(pieces, MAX_JOINED_BLOCK_VERTICES)


def explode_polygons(geom):
	"""Flatten a geometry into its constituent (non-empty) Polygons."""
	if geom is None or geom.is_empty:
		return []
	if geom.geom_type == 'Polygon':
		return [geom]
	if geom.geom_type in ('MultiPolygon', 'GeometryCollection'):
		return [p for g in geom.geoms for p in explode_polygons(g)]
	return []


def _clip_to_block(polygon, block):
	"""``polygon`` intersected with ``block``.

	GEOS's floating-point overlay raises a TopologyException on an invalid polygon, and
	rarely on near-coincident edges of a valid one. Only then is the polygon repaired
	and clipped again with snap rounding, so the common path costs no validity check.
	"""
	try:
		return polygon.intersection(block)
	except shapely.errors.GEOSException:
		return shapely.intersection(repair_polygon(polygon), block, grid_size=BLOCK_CLIP_GRID_SIZE)


def _join_across_blocks(pieces, max_vertices):
	"""Join the pieces of each forest that the block lines cut, up to ``max_vertices``.

	``pieces`` are ``(polygon, core_bounds)`` pairs. Pieces of different blocks that meet
	form one forest; a forest whose pieces have at most ``max_vertices`` vertices in all
	becomes one polygon, a larger one stays in its pieces. Only pieces that reach their
	block's edge can meet another block, so the rest are never compared.
	"""
	polygons = [polygon for polygon, _ in pieces]
	cores = [core for _, core in pieces]
	on_edge = [i for i, (polygon, core) in enumerate(pieces) if _reaches_block_edge(polygon, core)]
	edge_polygons = np.array([polygons[i] for i in on_edge], dtype=object)
	near = shapely.STRtree(edge_polygons).query(edge_polygons, predicate='dwithin', distance=BLOCK_CLIP_GRID_SIZE)

	parent = list(range(len(polygons)))

	def forest_of(i):
		while parent[i] != i:
			parent[i] = parent[parent[i]]
			i = parent[i]
		return i

	for a, b in zip(*near):
		i, j = on_edge[a], on_edge[b]
		if cores[i] != cores[j]:
			parent[forest_of(i)] = forest_of(j)

	forests = {}
	for i, polygon in enumerate(polygons):
		forests.setdefault(forest_of(i), []).append(polygon)
	joined = []
	for members in forests.values():
		if len(members) > 1 and shapely.get_num_coordinates(members).sum() <= max_vertices:
			joined.extend(explode_polygons(shapely.union_all(members, grid_size=BLOCK_CLIP_GRID_SIZE)))
		else:
			joined.extend(members)
	return joined


def _reaches_block_edge(polygon, core):
	minx, miny, maxx, maxy = polygon.bounds
	core_minx, core_miny, core_maxx, core_maxy = core
	return min(minx - core_minx, miny - core_miny, core_maxx - maxx, core_maxy - maxy) <= BLOCK_CLIP_GRID_SIZE

def mask_to_polygons(mask, dataset_reader):
	"""Convert a binary mask into polygons in the dataset CRS."""
	import cv2
	contours, hierarchy = cv2.findContours(
		mask.astype(np.uint8).copy(),
		mode=cv2.RETR_CCOMP,
		method=cv2.CHAIN_APPROX_SIMPLE,
	)

	if hierarchy is None or len(hierarchy) == 0:
		return []

	hierarchy = hierarchy[0]
	polygons = merge_polygons(contours, hierarchy)

	transform = dataset_reader.transform
	transform_matrix = (transform.a, transform.b, transform.d, transform.e, transform.c, transform.f)
	return [affine_transform(poly, transform_matrix) for poly in polygons]


def save_poly(filename, polygons, crs):
	"""Save polygons to a file in the given CRS."""
	gpd.GeoDataFrame(geometry=polygons, crs=crs).to_file(filename)


def image_reprojector(input_tif, min_res=0, max_res=1e9, resampling=rasterio.enums.Resampling.nearest):
	dataset = rasterio.open(input_tif)
	centroid = dataset.lnglat()
	utm_crs = get_utm_string_from_latlon(centroid[1], centroid[0])

	default_transform, width, height = rasterio.warp.calculate_default_transform(
		dataset.crs, utm_crs, dataset.width, dataset.height, *dataset.bounds
	)

	orig_res = default_transform.a
	target_res = None

	if orig_res < min_res:
		target_res = min_res
		print(
			f'Original resolution ({orig_res}) is smaller than minimum resolution ({min_res}). Reprojecting to minimum resolution.'
		)
	if orig_res > max_res:
		target_res = max_res
		print(
			f'Original resolution ({orig_res}) is larger than maximum resolution ({max_res}). Reprojecting to maximum resolution.'
		)

	if target_res is not None:
		default_transform, width, height = rasterio.warp.calculate_default_transform(
			dataset.crs,
			utm_crs,
			dataset.width,
			dataset.height,
			*dataset.bounds,
			resolution=target_res,
		)

	# Transparency travels as an alpha band: the source's own, or one GDAL adds
	# from the source mask, nodata value and the warp border. A forced nodata
	# value would also hide every valid pixel whose first band equals it, such as
	# the darkest shadows of a stretched ortho (DT-1374).
	vrt = WarpedVRT(
		dataset,
		crs=utm_crs,
		transform=default_transform,
		width=width,
		height=height,
		dtype='uint8',
		add_alpha=not has_alpha_band(dataset),
		resampling=resampling,
	)
	# Resolve nodata handling once from the source and stash it on the VRT so
	# every consumer gets a correct mask via read_nodata_mask() — see nodata.py.
	vrt.nodata_policy = resolve_nodata_policy(dataset)
	return vrt


def image_band_indexes(vrt) -> list[int]:
	"""Up to three image bands of an image_reprojector VRT, leaving out its alpha band."""
	return [i for i, ci in enumerate(vrt.colorinterp, start=1) if ci != rasterio.enums.ColorInterp.alpha][:3]


# rasterio passes coordinates as lists of Python floats, many times the size of the array.
# Batches keep that overhead constant; one tree cover layer can have over 50M vertices.
TRANSFORM_BATCH_POINTS = 1_000_000


def _transform_points(points, src_crs, dst_crs):
	"""``points`` (n x 2) reprojected; a point that cannot be reprojected becomes infinite."""
	reprojected = np.empty_like(points)
	for start in range(0, len(points), TRANSFORM_BATCH_POINTS):
		batch = slice(start, start + TRANSFORM_BATCH_POINTS)
		reprojected[batch] = np.column_stack(rasterio.warp.transform(src_crs, dst_crs, *points[batch].T.tolist()))
	return reprojected


def reproject_polygons(polygons, src_crs, dst_crs):
	"""Reproject a list of polygons from src_crs to dst_crs.

	All vertices go through one GDAL transform. ``transform_geom`` also looks for poles and
	the antimeridian, and builds the reverse transform again for every polygon to do so. For
	a CRS without a usable EPSG code that took 2 to 100 ms per polygon, 40 h for the 1.3M
	polygons of 22274 (DT-1705). So only polygons that need that handling go through it:
	those that wrap around in longitude, and those with a vertex that failed to transform.
	"""
	polygons = np.asarray(polygons, dtype=object)
	reprojected = shapely.transform(polygons, lambda points: _transform_points(points, src_crs, dst_crs))
	bounds = shapely.bounds(reprojected)
	special = ~np.isfinite(bounds).all(axis=1)
	if CRS.from_user_input(dst_crs).is_geographic:
		special |= bounds[:, 2] - bounds[:, 0] > 180
	if special.any():
		geometries = rasterio.warp.transform_geom(src_crs, dst_crs, polygons[special])
		reprojected[special] = shapely.from_geojson([json.dumps(geometry) for geometry in geometries])
	return reprojected


def filter_polygons_by_area(polygons, min_area):
	"""Filter polygons and interior rings below the minimum area."""
	polygons = np.asarray(polygons, dtype=object)
	rings, owner = shapely.get_rings(polygons, return_index=True)
	filtered = []
	if len(rings):
		# Every polygon's shell comes first; its holes are kept when they are large enough.
		shell = np.r_[True, owner[1:] != owner[:-1]]
		keep = shell | (shapely.area(shapely.polygons(rings)) >= min_area)
		_, kept_owner = np.unique(owner[keep], return_inverse=True)
		rebuilt = shapely.polygons(rings[keep], indices=kept_owner)
		filtered = list(rebuilt[shapely.area(rebuilt) >= min_area])

	print(f'Filtered {len(polygons) - len(filtered)} polygons by minimum area of {min_area}m2.')
	return filtered


def polygons_to_multipolygon_geojson(polygons):
	"""Convert shapely polygons into a GeoJSON MultiPolygon payload."""
	return {
		'type': 'MultiPolygon',
		'coordinates': [
			[[[float(x), float(y)] for x, y in poly.exterior.coords]]
			+ [[[float(x), float(y)] for x, y in interior.coords] for interior in poly.interiors]
			for poly in polygons
		],
	}
