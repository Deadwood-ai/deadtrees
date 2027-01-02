import numpy as np
import pytest
import rasterio
import torch
from rasterio.transform import from_origin
from rasterio.windows import Window

from processor.src.utils import inference_dataset
from processor.src.utils.inference_dataset import (
	MASK_TIFF_LAYOUT,
	InferenceDataset,
	clip_to_raster,
	get_windows,
	predict_tiles,
)

pytestmark = pytest.mark.unit

TILE_SIZE = 64
PADDING = 16  # 32 px output windows inside 64 px padded input windows


def _write_raster(tmp_path, alpha: np.ndarray, rgb: np.ndarray | None = None):
	height, width = alpha.shape
	data = np.full((4, height, width), 120, dtype=np.uint8)
	if rgb is not None:
		data[:3] = rgb
	data[3] = alpha
	path = tmp_path / 'ortho.tif'
	with rasterio.open(
		path, 'w', driver='GTiff', width=width, height=height, count=4, dtype='uint8',
		crs='EPSG:32632', transform=from_origin(500000.0, 5000000.0, 0.05, 0.05), photometric='RGB', alpha='YES',
	) as dst:
		dst.write(data)
	return path


def _dataset(path, **kwargs):
	return InferenceDataset(lambda: rasterio.open(path), TILE_SIZE, PADDING, **kwargs)


def _every_window(width, height):
	step = TILE_SIZE - 2 * PADDING
	return [
		(w.col_off, w.row_off)
		for w in get_windows(-PADDING, -PADDING, width + PADDING, height + PADDING, step, step, overlap=0)
	]


def _tile_origins(dataset):
	# Output windows are clipped to the raster; map them back to their unclipped origin.
	return [
		(int(t.out_window.col_off) - t.cols.start, int(t.out_window.row_off) - t.rows.start)
		for t in dataset.tiles()
	]


def test_fully_valid_raster_keeps_every_tile_in_window_order(tmp_path):
	path = _write_raster(tmp_path, np.full((100, 70), 255, dtype=np.uint8))

	assert _tile_origins(_dataset(path, reader_threads=3)) == _every_window(70, 100)


def test_tiles_whose_output_is_all_nodata_are_never_read_or_predicted(tmp_path, monkeypatch):
	alpha = np.zeros((128, 128), dtype=np.uint8)
	alpha[:, :40] = 255  # valid strip on the left, transparent elsewhere
	path = _write_raster(tmp_path, alpha)
	mask_reads = []
	read_mask = inference_dataset.read_nodata_mask
	monkeypatch.setattr(
		inference_dataset, 'read_nodata_mask', lambda src, window: mask_reads.append(window) or read_mask(src, window)
	)
	predicted = []

	def all_ones(images):
		predicted.append(len(images))
		return torch.ones(images.shape[0], *images.shape[2:], dtype=torch.uint8)

	out = np.zeros((128, 128), dtype=np.uint8)
	dataset = _dataset(path)
	for window, tile in predict_tiles(dataset, all_ones, torch.device('cpu'), batch_size=2):
		out[window.toslices()] = tile

	# Output windows start at -16, 16, 48, ...; only the first two columns reach left of 40.
	kept = [(col, row) for col, row in _every_window(128, 128) if col < 40]
	assert _tile_origins(dataset) == kept
	assert sum(predicted) == len(kept) < len(dataset)
	np.testing.assert_array_equal(out, alpha // 255)
	# One mask read per tile and pass: a second one made metadata-less orthos ~3x slower to read.
	assert len(mask_reads) == 2 * len(dataset)


def test_predict_tiles_reassembles_the_raster_and_zeroes_nodata(tmp_path):
	rng = np.random.default_rng(0)
	rgb = rng.integers(0, 256, size=(3, 90, 75), dtype=np.uint8)
	alpha = np.full((90, 75), 255, dtype=np.uint8)
	alpha[60:, 50:] = 0
	path = _write_raster(tmp_path, alpha, rgb)

	# Identity "model": the class of each pixel is its red value, so the output must
	# reproduce the red band exactly, with nodata pixels set to 0.
	out = np.full((90, 75), 7, dtype=np.uint8)
	dataset = _dataset(path, reader_threads=2)
	for window, tile in predict_tiles(dataset, lambda images: images[:, 0], torch.device('cpu'), batch_size=3):
		out[window.toslices()] = tile

	expected = rgb[0].copy()
	expected[alpha == 0] = 0
	np.testing.assert_array_equal(out, expected)


def test_reader_errors_surface_on_the_consumer(tmp_path):
	path = _write_raster(tmp_path, np.full((64, 64), 255, dtype=np.uint8))
	dataset = _dataset(path)

	def broken_read(*_args, **_kwargs):
		raise OSError('boom')

	dataset._read_tile = broken_read
	with pytest.raises(OSError, match='boom'):
		list(dataset.tiles())


def test_clip_to_raster_keeps_a_window_inside_the_raster():
	out_window, rows, cols = clip_to_raster(Window(10, 20, 100, 40), width=200, height=200)

	assert out_window == Window(10, 20, 100, 40)
	assert rows == slice(0, 40)
	assert cols == slice(0, 100)


def test_clip_to_raster_trims_raster_edges_independently():
	out_window, rows, cols = clip_to_raster(Window(-5, 170, 100, 40), width=80, height=200)

	assert out_window == Window(0, 170, 80, 30)
	assert rows == slice(0, 30)
	assert cols == slice(5, 85)


def test_clip_to_raster_rejects_a_window_off_the_raster():
	assert clip_to_raster(Window(-40, 0, 32, 32), width=80, height=80) == (None, None, None)


def test_readers_share_one_raster_wide_fill_scan(tmp_path, monkeypatch):
	from processor.src.utils import nodata

	# Metadata-less RGB: white footprint padding around content, no alpha or nodata.
	rgb = np.full((3, 96, 96), 255, dtype=np.uint8)
	rgb[:, 20:76, 20:76] = np.random.default_rng(1).integers(0, 200, size=(3, 56, 56), dtype=np.uint8)
	path = tmp_path / 'blank_canvas.tif'
	with rasterio.open(
		path, 'w', driver='GTiff', width=96, height=96, count=3, dtype='uint8',
		crs='EPSG:32632', transform=from_origin(500000.0, 5000000.0, 0.05, 0.05),
	) as dst:
		dst.write(rgb)

	def open_image():
		src = rasterio.open(path)
		src.nodata_policy = nodata.NodataPolicy(treat_white_fill=True)
		return src

	builds = []
	build_padding_map = nodata._padding_map

	def counting_padding_map(vrt, policy, **kwargs):
		if getattr(vrt, '_fill_padding_map', None) is None:
			builds.append(vrt)
		return build_padding_map(vrt, policy, **kwargs)

	monkeypatch.setattr(nodata, '_padding_map', counting_padding_map)

	def predict_red(threads):
		out = np.zeros((96, 96), dtype=np.uint8)  # as in every caller: empty tiles are not written
		dataset = InferenceDataset(open_image, TILE_SIZE, PADDING, reader_threads=threads)
		for window, tile in predict_tiles(dataset, lambda images: images[:, 0], torch.device('cpu'), batch_size=2):
			out[window.toslices()] = tile
		return out

	parallel = predict_red(3)
	assert len(builds) == 1
	np.testing.assert_array_equal(parallel, predict_red(1))
	assert (parallel[:20] == 0).all()  # white padding is nodata


def test_mask_of_a_huge_mostly_empty_raster_fits_on_the_disk(tmp_path):
	"""Uncompressed, this mask needs 100 TB, and GDAL refuses to create it."""
	path = tmp_path / 'mask.tif'
	size = 10_000_000
	mask = np.ones((512, 512), dtype=np.uint8)
	written = Window(512, 1024, 512, 512)

	layout = MASK_TIFF_LAYOUT | {'blockxsize': 8192, 'blockysize': 8192}  # keeps the block index small
	with rasterio.open(path, 'w', driver='GTiff', height=size, width=size, count=1, dtype=np.uint8, **layout) as dst:
		dst.write(mask, 1, window=written)

	assert path.stat().st_size < 100_000_000
	with rasterio.open(path) as src:
		assert (src.read(1, window=written) == mask).all()
		assert not src.read(1, window=Window(size - 512, size - 512, 512, 512)).any()
