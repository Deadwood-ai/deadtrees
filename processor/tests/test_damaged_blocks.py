"""One corrupt compressed row must not lose the dataset (DT-1703).

Regression source: datasets 20342, 20344 and 20346, Pix4D RGBA orthos in one-row LZW strips with one
undecodable strip each, already damaged at the publisher.
"""

import numpy as np
import pytest
import rasterio
from rasterio.enums import ColorInterp
from rasterio.errors import RasterioError
from rasterio.transform import from_origin

from processor.src.exceptions import ConversionError
from processor.src.geotiff.damaged_blocks import blank_damaged_blocks
from processor.src.geotiff.standardise_geotiff import standardise_geotiff

WIDTH, HEIGHT = 64, 2000

pytestmark = pytest.mark.unit


def _write_ortho(path, dtype='uint8', nodata=None):
	rng = np.random.default_rng(1703)
	data = rng.integers(20, 200, size=(4, HEIGHT, WIDTH), dtype=dtype)
	data[3] = np.iinfo(dtype).max
	with rasterio.open(
		path,
		'w',
		driver='GTiff',
		width=WIDTH,
		height=HEIGHT,
		count=4,
		dtype=dtype,
		crs='EPSG:32735',
		transform=from_origin(830164.577, 9771190.704, 0.036, 0.036),
		compress='LZW',
		predictor=2,
		blockysize=1,
		nodata=nodata,
	) as dst:
		dst.write(data)
		dst.colorinterp = (ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.alpha)
	return data


def _damage(path, rows):
	with rasterio.open(path) as src:
		strips = [
			(
				int(src.get_tag_item(f'BLOCK_OFFSET_0_{row}', 'TIFF', bidx=1)),
				int(src.get_tag_item(f'BLOCK_SIZE_0_{row}', 'TIFF', bidx=1)),
			)
			for row in rows
		]
	with open(path, 'r+b') as file:
		for offset, size in strips:
			file.seek(offset + 10)
			file.write(b'\xff' * (size - 10))
	with rasterio.open(path) as src:
		for row in rows:
			with pytest.raises(RasterioError):
				src.read(window=((row, row + 1), (0, WIDTH)))


def test_one_damaged_row_becomes_transparent_and_the_rest_is_unchanged(tmp_path):
	source, output = tmp_path / 'source.tif', tmp_path / 'standardised.tif'
	data = _write_ortho(source)
	_damage(source, [1234])

	assert standardise_geotiff(str(source), str(output))

	expected = data.copy()
	expected[:, 1234] = 0
	with rasterio.open(output) as dst:
		np.testing.assert_array_equal(dst.read(), expected)


def test_damaged_row_in_a_16_bit_ortho_is_converted(tmp_path):
	source, output = tmp_path / 'source.tif', tmp_path / 'standardised.tif'
	_write_ortho(source, dtype='uint16')
	_damage(source, [1234])

	assert standardise_geotiff(str(source), str(output))

	with rasterio.open(output) as dst:
		alpha = dst.read(4)
	assert (alpha[1234] == 0).all()
	assert (np.delete(alpha, 1234, axis=0) == 255).all()


def test_badly_damaged_file_is_refused_with_the_reason(tmp_path):
	source, output = tmp_path / 'source.tif', tmp_path / 'standardised.tif'
	_write_ortho(source)
	_damage(source, [100, 200, 300])

	with pytest.raises(ConversionError, match='cannot be decoded'):
		standardise_geotiff(str(source), str(output))


def test_unopenable_file_keeps_its_original_error(tmp_path):
	source = tmp_path / 'source.tif'
	source.write_bytes(b'not a tiff')

	with pytest.raises(ConversionError, match='Error reading file'):
		standardise_geotiff(str(source), str(tmp_path / 'standardised.tif'))


def test_readable_file_is_left_alone(tmp_path):
	source = tmp_path / 'source.tif'
	_write_ortho(source)
	before = source.read_bytes()

	assert blank_damaged_blocks(str(source)) == []
	assert source.read_bytes() == before


def test_blanked_rows_use_the_nodata_value(tmp_path):
	source = tmp_path / 'source.tif'
	_write_ortho(source, nodata=255)
	_damage(source, [1234])

	assert [window.row_off for window in blank_damaged_blocks(str(source))] == [1234]
	with rasterio.open(source) as src:
		assert (src.read(window=((1234, 1235), (0, WIDTH))) == 255).all()
