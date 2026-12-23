"""Blank the few blocks of an ortho that cannot be decoded, so the rest can be converted.

Some published orthos carry a single corrupt compressed row (DT-1703: three Pix4D exports, one bad
LZW row in 28,000-44,000 each, damaged the same way at the publisher). GDAL stops at the first
such block, which lost the whole dataset. A file with more damage than ``MAX_DAMAGED_SHARE`` is
truncated or broken and is refused.
"""

import numpy as np
import rasterio
from rasterio.errors import RasterioError
from rasterio.windows import Window

from processor.src.exceptions import ConversionError

MAX_DAMAGED_SHARE = 0.001


def blank_damaged_blocks(path: str, dataset_id: int | None = None) -> list[Window]:
	"""Overwrite undecodable blocks of ``path`` in place with nodata, or zeros (transparent with alpha).

	Decodes the whole file, so call it only after a conversion failed. Returns the blanked windows,
	empty when every block is readable. Raises ConversionError when too much of the file is damaged.
	"""
	damaged = []
	damaged_pixels = 0
	with rasterio.open(path) as src:
		fill = src.nodata if src.nodata is not None else 0
		limit = MAX_DAMAGED_SHARE * src.width * src.height
		for _, window in src.block_windows(1):
			try:
				src.read(window=window)
			except RasterioError:
				damaged.append(window)
				damaged_pixels += window.width * window.height
				if damaged_pixels > limit:
					raise ConversionError(
						'Standardization failed',
						f'The file is damaged: more than {MAX_DAMAGED_SHARE:.1%} of its pixels cannot be decoded. '
						'Please export and upload it again.',
						dataset_id=dataset_id,
					)

	if damaged:
		# GDAL may load a block before overwriting it, which would hit the same decode error.
		with (
			rasterio.Env(GTIFF_IGNORE_READ_ERRORS=True),
			rasterio.open(path, 'r+', IGNORE_COG_LAYOUT_BREAK='YES') as dst,
		):
			for window in damaged:
				shape = (dst.count, window.height, window.width)
				dst.write(np.full(shape, fill, dtype=dst.dtypes[0]), window=window)
	return damaged
