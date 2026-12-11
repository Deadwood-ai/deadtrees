"""RoMa v2 matching of the drone image against one reference image."""

from __future__ import annotations

from dataclasses import replace
from functools import lru_cache

import numpy as np

from shared.settings import ASSETS_DIR

SAMPLES = 3000  # matches drawn from RoMa's dense warp


@lru_cache(maxsize=1)
def load_matcher(version: str):
	"""The matcher of a check version (assets/models/<version>); one is kept loaded."""
	from .romav2 import RoMaV2

	model_dir = ASSETS_DIR / 'models' / version
	default = RoMaV2.Cfg()
	cfg = replace(default, descriptor=replace(default.descriptor, repo_dir=str(model_dir / 'dinov3')))
	return RoMaV2(cfg, weights_path=str(model_dir / 'romav2.safetensors'))


def match(version: str, source: np.ndarray, reference: np.ndarray, samples: int = SAMPLES):
	"""Matched pixel positions in source and reference, and RoMa's confidence."""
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
			matches, confidence, _, _ = model.sample(warp, samples)
			h, w = source.shape[:2]
			a, b = model.to_pixel_coordinates(matches, h, w, h, w)
	finally:
		torch.set_float32_matmul_precision(previous)
	return a.cpu().numpy(), b.cpu().numpy(), confidence.cpu().numpy().reshape(-1)
