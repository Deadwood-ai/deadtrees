"""The v1 tree cover and deadwood models polygonize in blocks, cut only through large
patches (DT-1681)."""

import numpy as np
import pytest
import rasterio
import shapely
from rasterio.transform import from_origin

from processor.src.treecover_segmentation_oam_tcd import predict_treecover
from processor.src.utils import segmentation

pytestmark = pytest.mark.unit


def _deadwood():
	pytest.importorskip('segmentation_models_pytorch')
	from processor.src.deadwood_segmentation_v1_moehring.inference import deadwood_inference

	return deadwood_inference, deadwood_inference.deadwood_polygons, deadwood_inference.DEADWOOD_MINIMUM_POLYGON_AREA


def _treecover():
	return predict_treecover, predict_treecover.treecover_polygons, predict_treecover.MINIMUM_POLYGON_AREA


MODELS = pytest.mark.parametrize('model', [_treecover, _deadwood], ids=['treecover', 'deadwood'])

BLOCK = 128  # pixels, 12.8 m at 10 cm


def _forest_mask(path, size=600):
	"""A forest at 10 cm with clearings and a few small trees, in UTM like the inference grid."""
	rng = np.random.default_rng(1681)
	rows, cols = np.ogrid[:size, :size]
	mask = np.ones((size, size), dtype=np.uint8)
	mask[:40, :] = 0  # open land along one edge
	for row, col, radius in zip(rng.integers(0, size, 120), rng.integers(0, size, 120), rng.integers(3, 25, 120)):
		mask[(rows - row) ** 2 + (cols - col) ** 2 <= radius**2] = 0
	mask[10:12, 10:12] = 1  # a 0.04 m² speck below the area filter
	mask[10:20, 200:210] = 1  # a 1 m² tree in the open land
	with rasterio.open(
		path, 'w', driver='GTiff', height=size, width=size, count=1, dtype='uint8',
		crs='EPSG:32632', transform=from_origin(450000, 5300000, 0.1, 0.1),
	) as dst:
		dst.write(mask, 1)


def _polygons(model, path, monkeypatch, max_vertices):
	module, polygonize, minimum_area = model()
	monkeypatch.setattr(module, 'BLOCK_SIZE', BLOCK)
	monkeypatch.setattr(module, 'BLOCK_PADDING', 16)
	monkeypatch.setattr(segmentation, 'MAX_JOINED_BLOCK_VERTICES', max_vertices)
	with rasterio.open(path) as dataset:
		whole = segmentation.filter_polygons_by_area(segmentation.mask_to_polygons_scanline(dataset, 1), minimum_area)
		return whole, polygonize(dataset)


def _in_one_block(polygon):
	minx, miny, maxx, maxy = polygon.bounds
	size = BLOCK * 0.1

	def block(x, y):
		return int((x - 450000 + 0.002) // size), int((5300000 - y + 0.002) // size)

	return block(minx, maxy) == block(maxx - 0.004, miny + 0.004)


@MODELS
def test_patches_under_the_vertex_limit_come_out_as_from_the_whole_mask(model, monkeypatch, tmp_path):
	path = tmp_path / 'mask.tif'
	_forest_mask(path)
	whole, blocks = _polygons(model, path, monkeypatch, 10**9)

	assert all(p.is_valid for p in blocks)
	assert len(blocks) == len(whole)
	union = shapely.union_all(blocks)
	assert sum(p.area for p in blocks) == pytest.approx(union.area)  # no overlaps
	# No simplification in the v1 models, so the pixel outlines match the whole-mask polygons exactly.
	assert union.symmetric_difference(shapely.union_all(whole)).area < 1e-6


@MODELS
def test_a_patch_over_the_vertex_limit_keeps_its_block_cuts(model, monkeypatch, tmp_path):
	path = tmp_path / 'mask.tif'
	_forest_mask(path)
	whole, blocks = _polygons(model, path, monkeypatch, 1000)

	assert len(blocks) > len(whole)
	assert all(_in_one_block(p) or shapely.get_num_coordinates(p) <= 1000 for p in blocks)
	union = shapely.union_all(blocks)
	assert sum(p.area for p in blocks) == pytest.approx(union.area)
	assert union.symmetric_difference(shapely.union_all(whole)).area < 1e-6
