"""The overview the gate places its views on, read through the COG overviews.

At most OVERVIEW_PX on the long side, no-data black, then encoded and decoded as a JPEG at
quality 90: the model was trained on views placed on that JPEG, so its footprint and depth
come from the same pixels. Footprint padding without a mask (solid white or black connected
to the image edge or to masked no-data) is no-data, as in utils/nodata.py.
"""

import io
from dataclasses import dataclass

import numpy as np
from PIL import Image
from pyproj import Geod, Transformer
from rasterio.enums import Resampling
from scipy import ndimage

OVERVIEW_PX = 2048
JPEG_QUALITY = 90
# under this share of valid overview pixels the COG is empty: nothing to score
MIN_VALID_SHARE = 0.005
WHITE_FILL_MIN = 250
BLACK_FILL_MAX = 1
GEOD = Geod(ellps='WGS84')
READ_ENV = {
	'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR',
	'GDAL_HTTP_TIMEOUT': '60',
	'GDAL_HTTP_MAX_RETRY': '2',
	'GDAL_CACHEMAX': 128,
}


@dataclass
class Overview:
	image: np.ndarray  # RGB uint8, no-data black, after the JPEG round trip
	jpeg: bytes  # the same image as stored for reviewers
	mpp: float  # ground metres per overview pixel
	native_mpp: float  # ground metres per COG pixel at the centre
	valid_share: float

	@property
	def empty(self) -> bool:
		return self.valid_share < MIN_VALID_SHARE


def ground_mpp(src, col: float, row: float, step: float = 1.0) -> float:
	"""Ground metres per `step` COG pixels at (col, row), so EPSG:3857 scale is undone."""
	to_wgs = Transformer.from_crs(src.crs, 4326, always_xy=True)
	a = to_wgs.transform(*(src.transform @ (col, row)))
	b = to_wgs.transform(*(src.transform @ (col + step, row)))
	return abs(GEOD.inv(*a, *b)[2]) / step


def rgb_of(bands: np.ndarray) -> np.ndarray:
	"""The first three bands as an image; a single band is shown as gray."""
	rgb = bands[:3] if bands.shape[0] >= 3 else np.repeat(bands[:1], 3, axis=0)
	return np.ascontiguousarray(rgb.transpose(1, 2, 0)).astype(np.uint8)


def padding(rgb: np.ndarray, valid: np.ndarray) -> np.ndarray:
	"""Solid white or black pixels connected to the image edge or to masked no-data:
	footprint padding of orthos without a mask. White or black inside the data (snow,
	roofs, shadow) does not touch the padding and stays valid."""
	fill = np.all(rgb >= WHITE_FILL_MIN, axis=2) | np.all(rgb <= BLACK_FILL_MAX, axis=2)
	seed = ~valid
	seed[[0, -1], :] = True
	seed[:, [0, -1]] = True
	labels, _ = ndimage.label(fill)
	touching = np.unique(labels[seed & fill])
	return np.isin(labels, touching[touching != 0])


def jpeg_round_trip(rgb: np.ndarray) -> tuple[np.ndarray, bytes]:
	out = io.BytesIO()
	Image.fromarray(rgb).save(out, 'JPEG', quality=JPEG_QUALITY)
	data = out.getvalue()
	return np.asarray(Image.open(io.BytesIO(data)).convert('RGB')), data


def read_overview(src) -> Overview:
	"""The overview of an open COG (rasterio dataset)."""
	if not src.crs:
		raise ValueError('The COG has no CRS')
	factor = min(1.0, OVERVIEW_PX / max(src.width, src.height))
	w, h = max(1, round(src.width * factor)), max(1, round(src.height * factor))
	bands = src.read(out_shape=(src.count, h, w), resampling=Resampling.bilinear)
	if bands.dtype != np.uint8:
		raise ValueError(f'Expected an 8-bit COG, got {bands.dtype}')
	rgb = rgb_of(bands)
	valid = src.dataset_mask(out_shape=(h, w), resampling=Resampling.nearest) > 0
	valid &= ~padding(rgb, valid)
	image, data = jpeg_round_trip(np.where(valid[..., None], rgb, 0).astype(np.uint8))
	native_mpp = ground_mpp(src, src.width / 2, src.height / 2)
	return Overview(
		image=image, jpeg=data, mpp=native_mpp * src.width / w, native_mpp=native_mpp, valid_share=float(valid.mean())
	)
