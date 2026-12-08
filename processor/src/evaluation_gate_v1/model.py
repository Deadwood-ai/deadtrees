"""The gate model: CLIP ViT-B/16 and a view classifier, loaded from models/evaluation_gate_v1.

The classifier (classifier.py) was trained with scikit-learn and is exported to plain arrays.

The asset folder holds:
	manifest.json  the gate's name, thresholds per target, the seeds and file hashes
	gate.npz       per seed: pca<k>_mean, pca<k>_components, hgb<k>_baseline and the node
	               columns hgb<k>_{value,feature,threshold,missing_left,left,right,leaf} of all
	               trees, with hgb<k>_roots (each tree's first node)
	clip/          openai/clip-vit-base-patch16 (config, tokenizer, model.safetensors)
"""

import json
from pathlib import Path

import numpy as np

from shared.asset_manifest import EVALUATION_GATE_MODEL_DIR_NAME
from shared.settings import ASSETS_DIR

from .classifier import Seed
from .views import NATIVE_STATS, PATCH_STATS, View, clip_input

MODEL_DIR = ASSETS_DIR / 'models' / EVALUATION_GATE_MODEL_DIR_NAME

# The CLIP prompts of the training features. The prompt scores are the mean similarity to a
# reason's prompts minus the mean similarity to the good prompts; changing any prompt (even
# one no score uses: the text batch is padded together) needs a new model version.
PROMPTS = {
	'good_forest': 'a sharp aerial photo of a forest canopy',
	'good_drone': 'a clear high resolution drone orthophoto of trees',
	'good_land': 'a well exposed aerial photo of a landscape',
	'dark': 'a dark underexposed aerial photo',
	'dusk': 'a very dark photo taken at dusk',
	'black_trees': 'an almost black image with barely visible trees',
	'dim': 'a dim low contrast grey image',
	'bright': 'an overexposed washed out aerial photo',
	'white': 'a white blown out image',
	'blur': 'a blurry out of focus aerial photo',
	'soft': 'a soft blurred image of trees',
	'motion': 'a motion blurred photo',
	'smear': 'a smeared warped orthophoto',
	'stretched': 'a distorted orthomosaic with stretched pixels',
	'melted': 'an image with melted and swirled textures',
	'ghost': 'a glitched image with ghosting and doubled objects',
	'streaks': 'streaks of stretched pixels',
	'recon': 'a photogrammetry reconstruction error',
	'nir': 'a false colour near infrared image',
	'thermal': 'a thermal infrared image',
	'gray': 'a grayscale black and white aerial photo',
	'magenta': 'a magenta purple tinted image',
	'red_veg': 'a red tinted false colour image of vegetation',
	'oneband': 'a multispectral single band image',
	'empty': 'an image that is mostly black and empty',
	'fragments': 'scattered fragments of an aerial image on a black background',
	'strip': 'a thin strip of imagery on a black background',
	'tiles': 'a mosaic with missing black tiles',
	'screenshot': 'a screenshot of a computer screen',
	'watermark': 'an image with a watermark',
	'text': 'an image with text overlay',
	'water': 'a photo of water from above',
	'snow': 'a snow covered landscape from above',
	'soil': 'a bare soil field from above',
	'solar': 'a solar panel field from above',
	'urban': 'buildings and roads from above',
	'winter': 'a leafless winter forest from above',
	'shadow': 'an aerial photo with long dark shadows',
	'haze': 'a hazy foggy aerial photo',
	'closeup': 'a close up photo of the ground',
}
REASONS = {
	'smear': ('smear', 'stretched', 'melted', 'ghost', 'streaks', 'recon'),
	'blur': ('blur', 'soft', 'motion'),
	'dark': ('dark', 'dusk', 'black_trees', 'dim'),
	'bright': ('bright', 'white'),
	'nonrgb': ('nir', 'thermal', 'gray', 'magenta', 'red_veg', 'oneband'),
	'harmless': ('snow', 'soil', 'solar', 'urban', 'winter', 'shadow', 'haze', 'water'),
}
GOOD = ('good_forest', 'good_drone', 'good_land')
# columns of the statistics block of the classifier input
PATCH_COLUMNS = tuple(f'cs_{k}' for k in REASONS) + PATCH_STATS
NATIVE_COLUMNS = NATIVE_STATS
BATCH = 256


class Clip:
	"""Image embeddings and contrastive prompt scores. fp16 on a GPU, as the training features
	were made; fp32 on the CPU, where fp16 is about 30 times slower. On 24 benchmark uploads both
	were within 0.0007 of the training features (bf16 autocast on the CPU: 0.0038)."""

	def __init__(self, folder: Path, device: str):
		import torch
		from transformers import CLIPModel, CLIPProcessor

		self.torch, self.device = torch, device
		self.cuda = str(device).startswith('cuda')
		dtype = torch.float16 if self.cuda else torch.float32
		self.model = (
			CLIPModel.from_pretrained(folder, dtype=dtype, use_safetensors=True, local_files_only=True)
			.to(device)
			.eval()
		)
		proc = CLIPProcessor.from_pretrained(folder, local_files_only=True)
		self.mean = torch.tensor(proc.image_processor.image_mean, device=device).view(1, 3, 1, 1)
		self.std = torch.tensor(proc.image_processor.image_std, device=device).view(1, 3, 1, 1)
		keys = list(PROMPTS)
		with torch.no_grad():
			tok = proc(text=[PROMPTS[k] for k in keys], return_tensors='pt', padding=True).to(device)
			self.text = torch.nn.functional.normalize(self.model.get_text_features(**tok).float(), dim=-1)
		idx = {k: i for i, k in enumerate(keys)}
		self.good = [idx[k] for k in GOOD]
		self.reasons = [[idx[k] for k in ks] for ks in REASONS.values()]

	def __call__(self, images: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
		"""Prompt scores (n, len(REASONS)) and normalised embeddings rounded to float16, as stored
		for training, of 224 px RGB images."""
		torch = self.torch
		sims, embs = [], []
		for i in range(0, len(images), BATCH):
			x = torch.from_numpy(np.stack(images[i : i + BATCH])).to(self.device).permute(0, 3, 1, 2).float() / 255
			x = (x - self.mean) / self.std
			with torch.no_grad():
				e = self.model.get_image_features(pixel_values=x.half() if self.cuda else x)
				e = torch.nn.functional.normalize(e.float(), dim=-1)
			sims.append((100 * e @ self.text.T).cpu().numpy())
			embs.append(e.cpu().numpy().astype(np.float16))
		sim = np.concatenate(sims)
		good = sim[:, self.good].mean(1)
		scores = np.stack([sim[:, r].mean(1) - good for r in self.reasons], 1)
		return scores, np.concatenate(embs).astype(np.float32)


class GateModel:
	def __init__(self, folder: Path = MODEL_DIR, device: str | None = None):
		import torch

		self.folder = Path(folder)
		self.manifest = json.loads((self.folder / 'manifest.json').read_text())
		self.device = device or ('cuda' if torch.cuda.is_available() else 'cpu')
		with np.load(self.folder / 'gate.npz', allow_pickle=False) as arrays:
			self.seeds = [Seed.of(arrays, k) for k in range(self.manifest['seeds'])]
		self.clip = Clip(self.folder / 'clip', self.device)

	@property
	def version(self) -> str:
		return self.manifest['version']

	@property
	def thresholds(self) -> dict[str, float]:
		return self.manifest['thresholds']

	def features(self, views: list[View]) -> np.ndarray:
		"""The classifier input of each view, without the embedding projection: depth, kind
		flags (patch, native, and the prod crops the model also knew, never set here) and the
		statistics block (prompt scores and patch statistics, then native statistics)."""
		stats = np.full((len(views), len(PATCH_COLUMNS) + len(NATIVE_COLUMNS)), np.nan, np.float32)
		for i, v in enumerate(views):
			cols = PATCH_COLUMNS if v.kind == 'patch' else NATIVE_COLUMNS
			start = 0 if v.kind == 'patch' else len(PATCH_COLUMNS)
			stats[i, start : start + len(cols)] = [v.stats.get(c, np.nan) for c in cols]
		kind = np.array([v.kind for v in views])
		depth = np.array([v.depth for v in views], float)
		return np.c_[depth, kind == 'patch', kind == 'native', np.zeros(len(views), bool), stats]

	def score(self, views: list[View]) -> np.ndarray:
		"""The review probability of each view: the mean over the seeds."""
		prompt_scores, emb = self.clip([clip_input(v.image) for v in views])
		for v, s in zip(views, prompt_scores):
			v.stats.update({f'cs_{k}': float(x) for k, x in zip(REASONS, s)})
		rest = self.features(views)
		return np.mean([seed.trees.probability(np.c_[seed.project(emb), rest]) for seed in self.seeds], axis=0)
