"""The 51.2 m tile crop of an ortho, as the patch classifier and its reviewers see it.

A tile is a square of the CLIP grid (512 px at 10 cm). Its crop is the square warped to 1024 px
at 5 cm in the grid's UTM zone, darkened outside the AOI, with each prediction rasterised from
its polygons. The patch classifier (processor patch_quality_v1) was fine-tuned on exactly these
crops, the LLM audit's renders until DT-1677. The API renders the same crops for reviewers and
freezes them when a tile is ticked into a benchmark (api/src/routers/audit_tiles.py).

The source is read through a clamped window around the square, never a boundless read (which
skips a COG's overviews and once used 31 GB on a very large ortho).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Iterable

import numpy as np
import rasterio
import shapely
from PIL import Image
from pyproj import Transformer
from rasterio.enums import Resampling
from rasterio.features import rasterize
from rasterio.transform import from_bounds
from rasterio.warp import reproject, transform_bounds
from rasterio.windows import Window
from rasterio.windows import from_bounds as window_from_bounds
from rasterio.windows import transform as window_transform

from shared.retry import is_statement_timeout

TILE_M = 51.2  # 512 px at 10 cm, as in embedding_search.patch_embedding
CROP_PX = 1024  # 51.2 m at 5 cm
OUTSIDE_AOI = 0.35  # brightness kept outside the AOI
# per layer (v2_labels.label_data): overlay colour, fill opacity and outline width
COLORS = {'deadwood': (30, 135, 255), 'forest_cover': (255, 202, 50)}
FILL_ALPHA = {'deadwood': 0.3, 'forest_cover': 0.4}
OUTLINE_PX = {'deadwood': 1, 'forest_cover': 3}
BOX_BATCH = 50  # boxes per polygon read


@dataclass
class Crop:
	rgb: np.ndarray  # (H, W, 3) uint8
	valid: np.ndarray  # (H, W) bool, real image data
	masks: dict  # key -> (H, W) bool prediction mask
	mpp: float
	in_aoi: np.ndarray | None = None  # (H, W) bool; outside the AOI is darkened

	def darkened(self) -> np.ndarray:
		"""The RGB as the classifier and reviewers see it: darkened outside the AOI."""
		if self.in_aoi is None:
			return self.rgb
		rgb = self.rgb.astype(np.float32)
		rgb[~self.in_aoi] *= OUTSIDE_AOI
		return rgb.clip(0, 255).astype(np.uint8)

	def overlay(self, key, layer: str) -> Image.Image:
		"""The darkened crop with one prediction as translucent fill plus solid outline."""
		base = self.darkened().astype(np.float32)
		color = np.array(COLORS[layer], np.float32)
		m = self.masks[key]
		alpha = FILL_ALPHA[layer]
		base[m] = base[m] * (1 - alpha) + color * alpha
		base[outline(m, OUTLINE_PX[layer])] = color
		return Image.fromarray(base.clip(0, 255).astype('uint8'))


def render_crop(
	src: rasterio.DatasetReader, epsg: int, square: tuple, layers: dict[object, Iterable], aoi=None
) -> Crop:
	"""Warp the source onto the square's 5 cm grid and rasterise the predictions (UTM polygons
	per key) and the AOI (UTM)."""
	dst = from_bounds(*square, CROP_PX, CROP_PX)
	margin = 5.0
	b = transform_bounds(
		f'EPSG:{epsg}', src.crs, square[0] - margin, square[1] - margin, square[2] + margin, square[3] + margin
	)
	win = window_from_bounds(*b, transform=src.transform).round_offsets().round_lengths()
	win = win.intersection(Window(0, 0, src.width, src.height))
	# Read no finer than the output needs; COG overviews serve coarser requests.
	scale = max(1.0, max(win.width, win.height) / (CROP_PX * 1.2))
	h, w = max(1, round(win.height / scale)), max(1, round(win.width / scale))
	data = src.read([1, 2, 3], window=win, out_shape=(3, h, w), resampling=Resampling.bilinear)
	valid_src = src.dataset_mask(window=win, out_shape=(h, w), resampling=Resampling.nearest)
	src_t = window_transform(win, src.transform) @ rasterio.Affine.scale(win.width / w, win.height / h)
	rgb = np.zeros((3, CROP_PX, CROP_PX), 'uint8')
	valid = np.zeros((CROP_PX, CROP_PX), 'uint8')
	for i in range(3):
		reproject(
			data[i],
			rgb[i],
			src_transform=src_t,
			src_crs=src.crs,
			dst_transform=dst,
			dst_crs=f'EPSG:{epsg}',
			resampling=Resampling.bilinear,
		)
	reproject(
		valid_src,
		valid,
		src_transform=src_t,
		src_crs=src.crs,
		dst_transform=dst,
		dst_crs=f'EPSG:{epsg}',
		resampling=Resampling.nearest,
	)
	ok = valid > 0
	masks = {}
	for key, geoms in layers.items():
		shapes = [(g, 1) for g in geoms]
		mask = rasterize(shapes, out_shape=(CROP_PX, CROP_PX), transform=dst) > 0 if shapes else np.zeros_like(ok)
		masks[key] = mask & ok
	in_aoi = rasterize([(aoi, 1)], out_shape=(CROP_PX, CROP_PX), transform=dst) > 0 if aoi is not None else None
	return Crop(rgb=rgb.transpose(1, 2, 0), valid=ok, masks=masks, mpp=(square[2] - square[0]) / CROP_PX, in_aoi=in_aoi)


def outline(mask: np.ndarray, width: int = 1) -> np.ndarray:
	"""The mask's edge, `width` pixels wide, inside the mask. The crop border counts as an edge:
	a prediction that fills the crop gets a frame instead of no outline at all."""
	inner = np.pad(mask, 1, constant_values=False)
	for _ in range(width):
		eroded = inner.copy()
		eroded[1:] &= inner[:-1]
		eroded[:-1] &= inner[1:]
		eroded[:, 1:] &= inner[:, :-1]
		eroded[:, :-1] &= inner[:, 1:]
		inner = eroded
	return mask & ~inner[1:-1, 1:-1]


def project(geom, transformer: Transformer):
	"""A shapely geometry in the transformer's target CRS."""
	return shapely.transform(geom, lambda xy: np.column_stack(transformer.transform(xy[:, 0], xy[:, 1])))


def square_from_bbox(bbox_4326, to_utm: Transformer) -> tuple[float, float, float, float]:
	"""A tile's square in UTM from its stored WGS84 footprint (v2_tile_embeddings.geometry), centred
	on it. The footprint is the envelope of the square's corners, so the centre is a few cm off at
	most; the processor takes the exact square from the grid instead."""
	lon = (bbox_4326[0] + bbox_4326[2]) / 2
	lat = (bbox_4326[1] + bbox_4326[3]) / 2
	x, y = to_utm.transform(lon, lat)
	h = TILE_M / 2
	return (x - h, y - h, x + h, y + h)


def box_4326(square, epsg: int) -> tuple:
	"""The WGS84 box around a UTM square, a metre wider: the polygons are cut to it, and the
	cut edges stay off the crop."""
	x0, y0, x1, y1 = square
	return transform_bounds(f'EPSG:{epsg}', 'EPSG:4326', x0 - 1, y0 - 1, x1 + 1, y1 + 1)


def read_boxes(rpc: Callable[[str, dict], list], label_id: int, boxes: list, size: int = BOX_BATCH) -> list:
	"""A prediction's polygons cut to each WGS84 box (audit.prediction_quality_polygons), one
	list of GeoJSON pieces per box, in calls of at most size boxes. Each call must end within
	the login's statement timeout (8 s in production), and one box of a large prediction can
	take a second: a call that times out is made again with half the boxes, and the calls after
	it keep the smaller size. A single box that still times out fails."""
	found: list = []
	while len(found) < len(boxes):
		part = [list(b) for b in boxes[len(found) : len(found) + size]]
		try:
			result = rpc('prediction_quality_polygons', {'p_label_id': label_id, 'p_boxes': part})
		except Exception as e:
			if not is_statement_timeout(e):
				raise
			if size == 1:
				raise RuntimeError(
					f'audit.prediction_quality_polygons of label {label_id} exceeds the statement timeout on a single box {part[0]}'
				) from e
			size //= 2
			continue
		if len(result) != len(part):
			raise RuntimeError(f'audit.prediction_quality_polygons answered {len(result)} boxes of {len(part)}')
		found += result
	return found


def audit_rpc(client) -> Callable[[str, dict], list]:
	"""rpc(function, params) -> the result of an audit.* function, through PostgREST."""
	return lambda function, params: client.schema('audit').rpc(function, params).execute().data
