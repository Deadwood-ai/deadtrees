import json
import re

import numpy as np
import pytest
import rasterio.warp
import shapely
from rasterio.crs import CRS
from shapely.geometry import Polygon, box

from processor.src.utils import segmentation
from processor.src.utils.segmentation import reproject_polygons

pytestmark = pytest.mark.unit

X, Y = 420_000, 5_320_000


def _crs_without_epsg_code(epsg):
	"""The CRS as many orthos carry it: the same definition, but no EPSG code for GDAL to reuse a transform by."""
	return CRS.from_wkt(re.sub(r',AUTHORITY\["[^"]*","[^"]*"\]', '', CRS.from_epsg(epsg).wkt))


def _trees(n):
	"""Tree-sized polygons in the metres of a projected CRS, every other one with a hole."""
	trees = [box(X + 10 * i, Y + 7 * i, X + 10 * i + 6, Y + 7 * i + 5) for i in range(n)]
	return [tree.difference(tree.buffer(-1)) if i % 2 else tree for i, tree in enumerate(trees)]


def _with_transform_geom(polygons, src_crs, dst_crs):
	return shapely.from_geojson([json.dumps(g) for g in rasterio.warp.transform_geom(src_crs, dst_crs, polygons)])


def _assert_identical(polygons, expected):
	assert [p.wkb for p in polygons] == [p.wkb for p in expected]


@pytest.mark.parametrize(
	'src_crs, dst_crs',
	[
		('EPSG:32632', 'EPSG:4326'),
		(_crs_without_epsg_code(25832), 'EPSG:4326'),
		(CRS.from_user_input('EPSG:25832+5773'), 'EPSG:4326'),  # compound, with a height
		('EPSG:32632', _crs_without_epsg_code(31467)),  # datum shift
	],
)
def test_coordinates_are_those_of_transform_geom(src_crs, dst_crs):
	trees = _trees(20)
	_assert_identical(reproject_polygons(trees, src_crs, dst_crs), _with_transform_geom(trees, src_crs, dst_crs))


def test_one_transform_for_all_polygons(monkeypatch):
	"""transform_geom built a transform per polygon: 40 h for the 1.3M polygons of 22274 (DT-1705)."""
	calls = []
	transform = rasterio.warp.transform
	monkeypatch.setattr(rasterio.warp, 'transform', lambda *args: calls.append(1) or transform(*args))
	monkeypatch.setattr(rasterio.warp, 'transform_geom', lambda *args: pytest.fail('per-polygon transform'))

	assert len(reproject_polygons(_trees(500), _crs_without_epsg_code(25832), 'EPSG:4326')) == 500
	assert len(calls) == 1


def test_batches_do_not_change_the_result(monkeypatch):
	trees = _trees(20)
	expected = reproject_polygons(trees, 'EPSG:32632', 'EPSG:4326')
	monkeypatch.setattr(segmentation, 'TRANSFORM_BATCH_POINTS', 7)
	_assert_identical(reproject_polygons(trees, 'EPSG:32632', 'EPSG:4326'), expected)


def test_polygons_across_the_antimeridian_are_cut_there():
	(x,), (y,) = rasterio.warp.transform('EPSG:4326', 'EPSG:32701', [-180], [-17])
	fiji = [box(x + 500, y, x + 510, y + 10), box(x - 50, y - 50, x + 50, y + 50)]

	reprojected = reproject_polygons(fiji, 'EPSG:32701', 'EPSG:4326')

	assert [p.geom_type for p in reprojected] == ['Polygon', 'MultiPolygon']
	assert all(maxx - minx < 0.001 for minx, _, maxx, _ in shapely.bounds(reprojected[1].geoms))
	_assert_identical(reprojected, _with_transform_geom(fiji, 'EPSG:32701', 'EPSG:4326'))


def test_a_vertex_that_cannot_be_reprojected_still_raises():
	broken = Polygon([(X, Y), (np.inf, Y), (X, Y + 5)])
	with pytest.raises(Exception, match='[Rr]eprojection failed'):
		reproject_polygons([*_trees(2), broken], 'EPSG:32632', 'EPSG:4326')


def test_no_polygons():
	assert len(reproject_polygons([], 'EPSG:32632', 'EPSG:4326')) == 0
