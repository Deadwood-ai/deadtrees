"""Score one COG with the gate: cut the views, score each, average.

The upload's score is the mean of its view scores. An empty COG (under 0.5 % of the overview
is valid data) or one without a readable view has no score; the database sends it to review.
"""

import io
import time
from dataclasses import dataclass, field

import numpy as np
import rasterio
from PIL import Image
from rasterio.warp import transform_geom
from rasterio.windows import Window, bounds
from shapely.geometry import box, mapping

from .model import GateModel
from .overview import READ_ENV, read_overview
from .views import View, cut_views

JPEG_QUALITY = 90


@dataclass
class ViewImage:
	stem: str  # file name without .jpg: native-<n>
	data: bytes


@dataclass
class GateResult:
	score: float | None
	empty: bool
	overview: bytes  # the overview JPEG the views were placed on
	views: list[dict]  # kind, score, depth, COG window, EPSG:4326 footprint, image stem
	images: list[ViewImage]  # the native windows, for reviewers
	metadata: dict = field(default_factory=dict)


def jpeg(rgb: np.ndarray) -> bytes:
	out = io.BytesIO()
	Image.fromarray(rgb).save(out, 'JPEG', quality=JPEG_QUALITY)
	return out.getvalue()


def view_footprint(src, window: tuple[int, int, int, int]) -> dict:
	left, bottom, right, top = bounds(Window(*window), src.transform)
	return transform_geom(src.crs, 'EPSG:4326', mapping(box(left, bottom, right, top)), precision=7)


def run_gate(cog: str, model: GateModel) -> GateResult:
	"""Score the COG at `cog` (a file, or a link that serves range requests)."""
	started = time.monotonic()
	with rasterio.Env(**READ_ENV), rasterio.open(cog) as src:
		ov = read_overview(src)
		views: list[View] = [] if ov.empty else cut_views(src, ov.image, ov.mpp)
		read_s = time.monotonic() - started
		scores = model.score(views) if views else np.zeros(0)
		described, images = [], []
		for v, s in zip(views, scores):
			stem = None
			if v.kind == 'native':
				stem = f'native-{len(images) + 1}'
				images.append(ViewImage(stem, jpeg(v.image)))
			described.append(
				{
					'kind': v.kind,
					'score': round(float(s), 5),
					'depth': round(v.depth, 4),
					'window': list(v.window),
					'footprint': view_footprint(src, v.window),
					'image': stem,
				}
			)
	return GateResult(
		score=float(scores.mean()) if len(scores) else None,
		empty=ov.empty,
		overview=ov.jpeg,
		views=described,
		images=images,
		metadata={
			'device': model.device,
			'native_mpp': round(ov.native_mpp, 4),
			'overview_mpp': round(ov.mpp, 4),
			'valid_share': round(ov.valid_share, 4),
			'views': {k: sum(v['kind'] == k for v in described) for k in ('native', 'patch')},
			'seconds': {'read': round(read_s, 2), 'total': round(time.monotonic() - started, 2)},
		},
	)
