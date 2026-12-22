"""RoMa v2 matching of the drone image against one reference image."""

from __future__ import annotations

from dataclasses import replace
from functools import lru_cache

import numpy as np

from shared.settings import ASSETS_DIR

SAMPLES = 3000  # matches drawn from RoMa's dense warp
OUTSIDE_WEIGHT = 1e-6  # sampling weight outside the region; not 0, RoMa samples without replacement


@lru_cache(maxsize=1)
def load_matcher(version: str):
	"""The matcher of a check version (assets/models/<version>); one is kept loaded."""
	from .romav2 import RoMaV2

	model_dir = ASSETS_DIR / 'models' / version
	default = RoMaV2.Cfg()
	cfg = replace(default, descriptor=replace(default.descriptor, repo_dir=str(model_dir / 'dinov3')))
	return RoMaV2(cfg, weights_path=str(model_dir / 'romav2.safetensors'))


def _restrict(warp: dict, region: np.ndarray) -> None:
	"""Draw the samples only where the source pixel lies in `region` (H, W bool): scale RoMa's
	overlap, the sampling weight, in both directions (A->B by its grid, B->A by where it lands in A)."""
	import torch
	import torch.nn.functional as F

	overlap = warp['overlap_AB']
	inside = torch.from_numpy(region).to(overlap.device, overlap.dtype)[None, None]
	h, w = overlap.shape[1:3]
	share = F.interpolate(inside, size=(h, w), mode='area')[0, 0]
	warp['overlap_AB'] = overlap * share.clamp(min=OUTSIDE_WEIGHT)[None, :, :, None]
	if warp.get('overlap_BA') is not None:
		landing = F.grid_sample(inside, warp['warp_BA'][..., :2].to(overlap.dtype), mode='nearest', align_corners=False)
		warp['overlap_BA'] = warp['overlap_BA'] * landing[0, 0].clamp(min=OUTSIDE_WEIGHT)[None, :, :, None]


def match(version: str, source: np.ndarray, reference: np.ndarray, region: np.ndarray, samples: int = SAMPLES):
	"""Matched pixel positions in source and reference, and RoMa's confidence, sampled where
	the source pixel lies in `region` (the grey no-data fill would otherwise take most samples
	of a narrow ortho and match itself)."""
	import torch
	from PIL import Image

	model = load_matcher(version)
	torch.manual_seed(0)
	# RoMa refuses anything but 'highest'; other stages in the same worker (the
	# AOI model) set 'high' process-wide, so set it here and restore it after
	previous = torch.get_float32_matmul_precision()
	torch.set_float32_matmul_precision('highest')
	try:
		with torch.inference_mode():
			warp = model.match(Image.fromarray(source), Image.fromarray(reference))
			_restrict(warp, region)
			matches, confidence, _, _ = model.sample(warp, samples)
			h, w = source.shape[:2]
			a, b = model.to_pixel_coordinates(matches, h, w, h, w)
	finally:
		torch.set_float32_matmul_precision(previous)
	return a.cpu().numpy(), b.cpu().numpy(), confidence.cpu().numpy().reshape(-1)
