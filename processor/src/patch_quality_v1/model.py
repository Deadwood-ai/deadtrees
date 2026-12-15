"""The patch classifier: frozen DINOv2 ViT-B/14 (4 registers) and three trained heads, loaded
from models/patch_quality_v1 (scripts/package_patch_quality_model.py).

The asset folder holds:
	manifest.json                    version, backbone timm name, head files, views and file hashes
	dinov2_vitb14_reg4.safetensors   the backbone, timm vit_base_patch14_reg4_dinov2.lvd142m
	head_s<k>.safetensors            the heads of three training seeds

A tile's verdict probabilities are the softmax of each head's verdict logits, averaged over the
manifest's dihedral views and the heads. The asset uses views 0-3, the four rotations: in the
research CV they matched all 8 views on kappa, major AUC and false majors at half the cost, and
the release offsets stayed within 0.003 kappa of offsets tuned for them.
"""

import json
from pathlib import Path
from typing import Sequence

import numpy as np

from shared.asset_manifest import PATCH_QUALITY_MODEL_DIR_NAME
from shared.settings import ASSETS_DIR

from .head import CLASS_OUT, Head, channels, dihedral, pool_masks

MODEL_DIR = ASSETS_DIR / 'models' / PATCH_QUALITY_MODEL_DIR_NAME
SIZE = 518  # backbone input, 37 x 37 patches of 14 px
MEAN, STD = (0.485, 0.456, 0.406), (0.229, 0.224, 0.225)


def model_version(folder: Path = MODEL_DIR) -> str:
	"""The version of the staged model, without loading it: a stage skips the labels it has
	already scored with this version."""
	return json.loads((Path(folder) / 'manifest.json').read_text())['version']


class PatchQualityModel:
	def __init__(self, folder: Path = MODEL_DIR, device: str | None = None):
		import timm
		import torch
		from safetensors.torch import load_file

		self.folder = Path(folder)
		self.manifest = json.loads((self.folder / 'manifest.json').read_text())
		self.views = int(self.manifest['views'])
		self.device = device or ('cuda' if torch.cuda.is_available() else 'cpu')
		backbone = timm.create_model(self.manifest['backbone'], pretrained=False, num_classes=0, img_size=SIZE)
		backbone.load_state_dict(load_file(str(self.folder / 'dinov2_vitb14_reg4.safetensors')), strict=True)
		self.backbone = backbone.eval().to(self.device)
		self.heads = []
		for name in self.manifest['heads']:
			head = Head()
			head.load_state_dict(load_file(str(self.folder / name)), strict=True)
			self.heads.append(head.eval().to(self.device))
		self.mean = torch.tensor(MEAN, device=self.device).view(1, 3, 1, 1)
		self.std = torch.tensor(STD, device=self.device).view(1, 3, 1, 1)

	@property
	def version(self) -> str:
		return self.manifest['version']

	def probs(self, rgb: np.ndarray, masks: np.ndarray, layers: Sequence[int]) -> np.ndarray:
		"""Verdict probabilities (n, scorings, 4: ok, minor, major, ambiguous) of tiles: rgb (n,
		1024, 1024, 3) uint8, and per scoring its binary mask pair (n, scorings, 2, 1024, 1024) in
		LAYERS order and the layer it scores. p(major) ranks tiles; it is not calibrated
		(training weighted the verdicts inversely to their frequency).

		Each view is one backbone pass over the batch, shared by all scorings. On the GPU the
		backbone runs under fp16 autocast: on the release's parity tiles it moved no verdict and
		stayed within 0.002 of fp32, closer and faster than bf16 (the training tokens' precision,
		emulated on older GPUs). On the CPU it runs in fp32."""
		import torch
		import torch.nn.functional as F

		n, k = masks.shape[:2]
		with torch.no_grad():
			x = torch.from_numpy(np.ascontiguousarray(rgb)).to(self.device).permute(0, 3, 1, 2).float().div(255)
			x = F.interpolate(x, size=(SIZE, SIZE), mode='bicubic', align_corners=False, antialias=True).clamp(0, 1)
			x = (x - self.mean) / self.std
			flat = torch.from_numpy(np.ascontiguousarray(masks)).to(self.device).flatten(0, 1)
			pooled = pool_masks(flat).unflatten(0, (n, k))
			ch = [channels(pooled[:, j], layer) for j, layer in enumerate(layers)]
			total = 0
			for view in range(self.views):
				with torch.autocast('cuda', dtype=torch.float16, enabled=self.device.startswith('cuda')):
					tok = self.backbone.forward_features(dihedral(x, view))[:, self.backbone.num_prefix_tokens :]
				tok = tok.float()
				for head in self.heads:
					logits = torch.stack([head(tok, dihedral(c, view))[:, CLASS_OUT] for c in ch], 1)
					total = total + torch.softmax(logits, -1)
			return (total / (self.views * len(self.heads))).cpu().numpy()
