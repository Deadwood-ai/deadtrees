import numpy as np
import pytest
import rasterio
import shapely
import torch
from rasterio.transform import from_origin
from scipy.ndimage import gaussian_filter
from shapely.geometry import box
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


def _run_with_model_that_always_answers_inside(path, version):
	"""AOIInference.inference() without weights; returns the AOI parts, tiles predicted and logs."""
	model = aoi_inference.AOIInference.__new__(aoi_inference.AOIInference)
	model.version, model.device = version, torch.device('cpu')
	tiles, logged = [], {}

	def predict(images):
		tiles.extend(images)
		return torch.ones(images.shape[0], *images.shape[2:], dtype=torch.uint8)

	model.predict = predict
	parts = model.inference(str(path), log=lambda message, **extra: logged.update({message: extra}))
	return parts, len(tiles), logged


def _write_ortho(path, valid):
	height, width = valid.shape
	with rasterio.open(
		path, 'w', driver='GTiff', height=height, width=width, count=4, dtype=np.uint8, crs='EPSG:32632',
		transform=from_origin(500000, 5300000, 0.1, 0.1), photometric='RGB', alpha='YES',
	) as dst:
		# Black everywhere: valid black pixels are image data, only the alpha band says nodata (DT-1374).
		dst.write(np.zeros((3, height, width), dtype=np.uint8), (1, 2, 3))
		dst.write(valid.astype(np.uint8) * 255, 4)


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
def test_empty_tiles_are_not_predicted_and_stay_outside_the_aoi(tmp_path, version):
	"""Even a model that calls everything inside draws the AOI only where the ortho has data."""
	valid = np.zeros((2600, 2600), dtype=bool)
	valid[:600, :600] = True  # 60 m x 60 m of imagery in a 260 m x 260 m extent
	_write_ortho(tmp_path / 'ortho.tif', valid)

	parts, predicted, logged = _run_with_model_that_always_answers_inside(tmp_path / 'ortho.tif', version)

	total = logged['Predicting AOI tiles']['tiles']
	assert predicted < total / 2
	assert logged['AOI tiles predicted'] | {'seconds': 0} == {
		'tiles_done': predicted, 'tiles_empty': total - predicted, 'seconds': 0,
	}
	(part,) = aoi_inference.reproject_polygons(parts, 'EPSG:4326', 'EPSG:32632')
	footprint = box(500000, 5300000 - 60, 500000 + 60, 5300000)
	assert part.area > 0.65 * footprint.area  # the cleanup shrinks it and cuts the corners
	assert part.difference(footprint.buffer(0.01)).area == pytest.approx(0, abs=0.01)


@pytest.mark.unit
@pytest.mark.parametrize('version', [V1, V2], ids=lambda v: v.task_type)
def test_an_ortho_without_data_has_no_aoi_and_never_runs_the_model(tmp_path, version):
	_write_ortho(tmp_path / 'ortho.tif', np.zeros((1500, 1500), dtype=bool))

	parts, predicted, _ = _run_with_model_that_always_answers_inside(tmp_path / 'ortho.tif', version)

	assert parts == [] and predicted == 0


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
