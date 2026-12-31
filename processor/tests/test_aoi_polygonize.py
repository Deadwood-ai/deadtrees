import numpy as np
import pytest
import rasterio
import shapely
from rasterio.transform import from_origin
from scipy.ndimage import gaussian_filter
from shapely.ops import unary_union

from processor.src.aoi_segmentation.inference import aoi_inference
from processor.src.aoi_segmentation.versions import V1, V2


def _write_mask(path, mask, cell_m=0.1):
	with rasterio.open(
		path,
		'w',
		driver='GTiff',
		height=mask.shape[0],
		width=mask.shape[1],
		count=1,
		dtype=np.uint8,
		crs='EPSG:32632',
		transform=from_origin(400000, 5300000, cell_m, cell_m),
	) as dst:
		dst.write(mask, 1)


@pytest.mark.unit
def test_large_mask_is_polygonized_from_a_reduced_copy_with_the_same_outline(tmp_path, monkeypatch):
	mask = np.zeros((1000, 1200), dtype=np.uint8)
	mask[100:900, 150:1050] = 1  # 80 m x 90 m inside-AOI block at 10 cm
	path = tmp_path / 'mask.tif'
	_write_mask(path, mask)
	logged = []

	full = unary_union(aoi_inference.polygonize_inside_aoi(str(path), lambda message, **extra: logged.append(extra)))
	monkeypatch.setattr(aoi_inference, 'MAX_POLYGONIZE_PIXELS', 50_000)
	reduced = unary_union(aoi_inference.polygonize_inside_aoi(str(path), lambda message, **extra: logged.append(extra)))

	assert full.area == pytest.approx(80 * 90)
	assert reduced.symmetric_difference(full).area < 0.02 * full.area
	assert logged[1]['reduction_factor'] == 5
	assert logged[1]['cell_size_m'] == pytest.approx(0.5)


@pytest.mark.unit
def test_empty_mask_has_no_aoi_polygons(tmp_path, monkeypatch):
	path = tmp_path / 'mask.tif'
	_write_mask(path, np.zeros((400, 400), dtype=np.uint8))
	monkeypatch.setattr(aoi_inference, 'MAX_POLYGONIZE_PIXELS', 10_000)

	assert aoi_inference.polygonize_inside_aoi(str(path), lambda message, **extra: None) == []


@pytest.fixture
def ragged_outline(tmp_path):
	"""Pixel outline of a 60 m mask with a ragged edge, a hole, a narrow neck and an island."""
	mask = np.zeros((600, 900), dtype=np.float32)
	mask[50:550, 50:550] = 1
	mask[200:350, 220:380] = 0
	mask[270:360, 550:650] = 1  # 9 m wide, so the opening cuts it
	mask[150:450, 650:850] = 1
	noise = np.clip(4 * gaussian_filter(np.random.default_rng(0).standard_normal(mask.shape), 3), -0.45, 0.45)
	path = tmp_path / 'mask.tif'
	_write_mask(path, (gaussian_filter(mask, 8) + noise > 0.5).astype(np.uint8))
	return unary_union(aoi_inference.polygonize_inside_aoi(str(path), lambda message, **extra: None))


@pytest.mark.unit
def test_erosion_equals_the_negative_buffer(ragged_outline):
	expected = ragged_outline.buffer(-5.0)
	eroded = aoi_inference._erode(ragged_outline, 5.0)

	assert expected.area > 500
	assert eroded.is_valid
	assert len(shapely.get_parts(eroded)) == len(shapely.get_parts(expected)) == 2
	assert eroded.symmetric_difference(expected).area < 0.01
	assert shapely.hausdorff_distance(eroded.boundary, expected.boundary) < 0.001


@pytest.mark.unit
@pytest.mark.parametrize('size_m', [3.0, 10.0])
def test_erosion_of_an_area_no_wider_than_the_opening_is_empty(size_m):
	assert aoi_inference._erode(shapely.box(400000, 5300000, 400000 + size_m, 5300100), 5.0).is_empty


@pytest.mark.unit
@pytest.mark.parametrize('version', [V1, V2], ids=lambda v: v.task_type)
def test_cleanup_never_buffers_the_whole_pixel_outline(ragged_outline, monkeypatch, version):
	"""GEOS needs minutes to hours to buffer a mask outline with 10^5 corners in one piece (DT-1706)."""
	buffered_vertices = []
	buffer = shapely.buffer

	def recording_buffer(geometry, *args, **kwargs):
		buffered_vertices.append(int(np.max(shapely.get_num_coordinates(geometry))))
		return buffer(geometry, *args, **kwargs)

	monkeypatch.setattr(shapely, 'buffer', recording_buffer)

	assert aoi_inference.cleanup_aoi_polygon([*shapely.get_parts(ragged_outline)], version)
	longest_ring = max(shapely.get_num_coordinates(shapely.get_rings(shapely.get_parts(ragged_outline))))
	assert max(buffered_vertices) < longest_ring / 2
