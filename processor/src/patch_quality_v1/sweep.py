"""Give every CLIP tile of an ortho a verdict for each prediction layer being scored.

The tiles are the embedding stage's grid (embedding_search.open_grid): 512 px windows of the
standardized local ortho reprojected to 10 cm, so 51.2 m squares, with at most 1% nodata. Each
tile's square comes from its window in that grid, so it is exactly the square CLIP embedded.
It is rendered as the classifier saw its tiles in fine-tuning (shared.tile_crops): warped from
the same local ortho to 1024 px at 5 cm, darkened outside the AOI, with the predictions
rasterised from their polygons.

A scoring is one prediction label with the other layer's label as context. A tile is rendered
once with the masks of every label involved, and the backbone runs once per tile for all its
scorings. The polygons are read per block of BLOCK x BLOCK neighbouring tiles, one box each;
crops are rendered on reader threads while the model scores the previous batch.
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Callable, Iterator, Sequence

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.windows import Window
from shapely.geometry import box

from shared.tile_crops import TILE_M, Crop, box_4326, project, render_crop

from ..embedding_search.patch_embedding import PATCH_SIZE, open_grid
from .head import VERDICTS, verdicts

BLOCK = 4  # tiles per block side: one polygon box per 204.8 m square
BATCH = 16  # tiles per model call
READERS = 4  # threads rendering crops
CHUNK = 64  # blocks whose polygons are held at a time


@dataclass(frozen=True)
class Scoring:
	"""One prediction label to score, and the other layer's label the classifier sees with it."""

	label_id: int
	layer: int  # index into head.LAYERS
	context_label_id: int | None


@dataclass
class GridTile:
	"""One CLIP tile and what the sweep found in it."""

	pixel_window: tuple[int, int, int, int]
	square_utm: tuple[float, float, float, float] = (0, 0, 0, 0)
	aoi_share: float = 1.0  # of the square; 1 without an AOI
	probs: np.ndarray | None = None  # verdict probabilities (scorings, 4)

	@property
	def block(self) -> tuple[int, int]:
		return self.pixel_window[0] // (PATCH_SIZE * BLOCK), self.pixel_window[1] // (PATCH_SIZE * BLOCK)

	def row(self, scoring: int) -> dict:
		"""The tile's verdict in one scoring, as stored (store_patch_quality_tiles)."""
		p = self.probs[scoring]
		return {
			'pixel_x0': self.pixel_window[0],
			'pixel_y0': self.pixel_window[1],
			'aoi_share': round(self.aoi_share, 4),
			'verdict': VERDICTS[int(verdicts(p[None])[0])],
			'probs': [round(float(v), 5) for v in p],
		}


def blocks(tiles: Sequence[GridTile]) -> list[list[GridTile]]:
	"""The tiles grouped by block, in raster order."""
	grouped = defaultdict(list)
	for t in tiles:
		grouped[t.block].append(t)
	return [grouped[k] for k in sorted(grouped, key=lambda k: (k[1], k[0]))]


def block_square(block: Sequence[GridTile]) -> tuple[float, float, float, float]:
	"""The UTM bounds of a block's tile squares."""
	sq = np.array([t.square_utm for t in block])
	return float(sq[:, 0].min()), float(sq[:, 1].min()), float(sq[:, 2].max()), float(sq[:, 3].max())


def mask_pairs(crop: Crop, scorings: Sequence[Scoring]) -> np.ndarray:
	"""Each scoring's masks in head.LAYERS order, (scorings, 2, H, W): its own label in its
	layer's slot, its context label in the other (empty without one)."""
	empty = np.zeros_like(crop.valid)
	pairs = []
	for s in scorings:
		pair = [empty, empty]
		pair[s.layer] = crop.masks[s.label_id]
		if s.context_label_id is not None:
			pair[1 - s.layer] = crop.masks[s.context_label_id]
		pairs.append(np.stack(pair))
	return np.stack(pairs)


def score_tiles(
	ortho: str,
	tiles: Sequence[GridTile],
	aoi_4326,
	scorings: Sequence[Scoring],
	polygons: Callable[[int, list], list],
	probs: Callable[[np.ndarray, np.ndarray, Sequence[int]], np.ndarray],
	readers: int = READERS,
	batch: int = BATCH,
) -> dict:
	"""Score each tile in place (tile.probs, a row per scoring); returns the grid's UTM zone
	(grid_epsg) and timings.

	ortho is the standardized local ortho the embedding stage tiled. polygons(label_id, boxes)
	-> per WGS84 box the label's polygons in it, as WGS84 shapely geometries. probs(rgb (n,
	1024, 1024, 3), masks (n, scorings, 2, 1024, 1024), layers) -> verdict probabilities (n,
	scorings, 4). aoi_4326 None: the whole ortho is the AOI. The polygons of CHUNK blocks are
	held at a time, and at most 2 * readers crops wait for the model."""
	start = time.monotonic()
	with open_grid(ortho) as grid:
		epsg = grid.crs.to_epsg()
		for t in tiles:
			x0, y0, x1, y1 = t.pixel_window
			t.square_utm = tuple(grid.window_bounds(Window(x0, y0, x1 - x0, y1 - y0)))
	to_utm = Transformer.from_crs(4326, epsg, always_xy=True)
	aoi = project(aoi_4326, to_utm).buffer(0) if aoi_4326 is not None else None
	if aoi is not None:
		for t in tiles:
			t.aoi_share = float(aoi.intersection(box(*t.square_utm)).area / TILE_M**2)
	labels = sorted({s.label_id for s in scorings} | {s.context_label_id for s in scorings} - {None})
	layers = [s.layer for s in scorings]
	grouped = blocks(tiles)
	seconds = {'polygons': 0.0, 'scoring': 0.0}

	local = threading.local()
	handles = []

	def render(job):
		t, near = job
		if not hasattr(local, 'src'):
			local.src = rasterio.open(ortho)
			handles.append(local.src)
		crop = render_crop(local.src, epsg, t.square_utm, {i: list(project(near[i], to_utm)) for i in labels}, aoi)
		return t, crop.darkened(), mask_pairs(crop, scorings)

	try:
		with ThreadPoolExecutor(readers, thread_name_prefix='patch-quality-reader') as pool:
			for c in range(0, len(grouped), CHUNK):
				chunk = grouped[c : c + CHUNK]
				read_at = time.monotonic()
				boxes = [box_4326(block_square(b), epsg) for b in chunk]
				near = {i: polygons(i, boxes) for i in labels}
				jobs = [(t, {i: near[i][k] for i in labels}) for k, b in enumerate(chunk) for t in b]
				scored_at = time.monotonic()
				seconds['polygons'] += scored_at - read_at
				for part in _batches(_ahead(pool, render, jobs, 2 * readers), batch):
					for t, p in zip(part[0], probs(np.stack(part[1]), np.stack(part[2]), layers)):
						t.probs = p
				seconds['scoring'] += time.monotonic() - scored_at
	finally:
		for h in handles:
			h.close()
	return {
		'grid_epsg': epsg,
		'tiles': len(tiles),
		'blocks': len(grouped),
		'seconds': round(time.monotonic() - start, 1),
		**{f'seconds_{k}': round(v, 1) for k, v in seconds.items()},
	}


def _ahead(pool: ThreadPoolExecutor, fn: Callable, jobs: Sequence, depth: int) -> Iterator:
	"""fn(job) for each job, in order, with at most depth jobs submitted ahead."""
	pending = deque()
	for job in jobs:
		pending.append(pool.submit(fn, job))
		if len(pending) >= depth:
			yield pending.popleft().result()
	while pending:
		yield pending.popleft().result()


def _batches(items: Iterator[tuple], size: int) -> Iterator[tuple[list, ...]]:
	"""The items' fields, transposed, in groups of size."""
	group = []
	for item in items:
		group.append(item)
		if len(group) == size:
			yield tuple(map(list, zip(*group)))
			group = []
	if group:
		yield tuple(map(list, zip(*group)))
