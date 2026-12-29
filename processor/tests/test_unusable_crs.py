"""An ortho that cannot be placed on the map must fail in the geotiff stage with the reason (DT-1704).

Regression source: datasets 13202, 13203 and 22186. Their CRS is a LOCAL_CS, a name and a unit
without a projection. 22186 was already standardised, so it was copied without any CRS check and
metadata failed later with "No bbox available for dataset".
"""

import numpy as np
import pytest
import rasterio
from rasterio.crs import CRS
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from processor.src.exceptions import ConversionError
from processor.src.geotiff.standardise_geotiff import _check_if_already_standardized, standardise_geotiff

pytestmark = pytest.mark.unit

KROVAK_WITHOUT_PROJECTION = (
	'LOCAL_CS["S-JTSK_Krovak_East_North",UNIT["metre",1],AXIS["Easting",EAST],AXIS["Northing",NORTH]]'
)


def _write_ortho(path, crs, **layout):
	data = np.random.default_rng(1704).integers(20, 200, size=(4, 512, 512), dtype='uint8')
	data[3] = 255
	with rasterio.open(
		path,
		'w',
		driver='GTiff',
		width=512,
		height=512,
		count=4,
		dtype='uint8',
		crs=crs,
		transform=from_origin(-815161.449, -999696.091, 0.03, 0.03),
		**layout,
	) as dst:
		dst.write(data)
		dst.colorinterp = (ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.alpha)


@pytest.mark.parametrize(
	('layout', 'already_standardised'),
	[
		({'tiled': True, 'blockxsize': 256, 'blockysize': 256, 'compress': 'DEFLATE'}, True),
		({}, False),
	],
)
@pytest.mark.parametrize(
	('crs', 'reason'),
	[
		(CRS.from_wkt(KROVAK_WITHOUT_PROJECTION), 'cannot be placed on the map'),
		(None, 'no CRS definition'),
	],
)
def test_unusable_crs_is_refused_with_the_reason(tmp_path, layout, already_standardised, crs, reason):
	source, output = tmp_path / 'source.tif', tmp_path / 'standardised.tif'
	_write_ortho(source, crs, **layout)
	assert _check_if_already_standardized(str(source))['is_standardized'] is already_standardised

	with pytest.raises(ConversionError) as error:
		standardise_geotiff(str(source), str(output))

	assert reason in error.value.reason
	assert not output.exists()


def test_the_same_ortho_with_its_projection_is_accepted(tmp_path):
	source, output = tmp_path / 'source.tif', tmp_path / 'standardised.tif'
	_write_ortho(source, 'EPSG:5514', tiled=True, blockxsize=256, blockysize=256, compress='DEFLATE')

	assert standardise_geotiff(str(source), str(output))
