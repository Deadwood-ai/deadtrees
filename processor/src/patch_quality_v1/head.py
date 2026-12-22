"""The trained head of the patch classifier, its mask channels, views and verdicts, as the research
release defines them.

Copied from the research release v2 (head.py), which is the spec: changing anything here, the order
of the channels, the pooling, the views or the offsets, needs a new model version.
"""

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

GRID = 37  # 518 px / 14 px patches
LAYERS = ('deadwood', 'forest')  # mask order; the layer flag is the index
VERDICTS = ('ok', 'minor', 'major', 'ambiguous')
MAJOR = VERDICTS.index('major')
CLASS_OUT = (3, 1, 0, 2)  # the head output of each verdict; the other 9 outputs are unused
# added to log p of each verdict per layer; tuned for Cohen kappa on 8-view probabilities. With
# them, tree cover is never ambiguous.
OFFSETS = {'deadwood': (0.0, 0.0, -0.75, 0.0), 'forest': (0.0, 0.0, 0.25, -4.0)}


class Head(nn.Module):
	"""Token grid (768) + 6 mask channels -> two 3 x 3 convs -> attention and max pooling -> logits."""

	def __init__(self, d: int = 768, cin: int = 6, h: int = 32, drop: float = 0.5, n_out: int = 13):
		super().__init__()
		self.ln = nn.LayerNorm(d)
		self.proj = nn.Linear(d, h)
		self.drop = nn.Dropout(drop)
		self.conv = nn.Sequential(
			nn.Conv2d(h + cin, h, 3, padding=1), nn.GELU(), nn.Conv2d(h, h, 3, padding=1), nn.GELU()
		)
		self.att = nn.Conv2d(h, 1, 1)
		self.out = nn.Linear(2 * h, n_out)

	def forward(self, tok: torch.Tensor, ch: torch.Tensor) -> torch.Tensor:
		"""tok (n, 1369, 768), ch (n, 6, 37, 37) -> logits (n, 13)."""
		n = tok.shape[0]
		x = self.drop(F.gelu(self.proj(self.ln(tok)))).transpose(1, 2).reshape(n, -1, GRID, GRID)
		x = self.conv(torch.cat([x, ch], 1)).flatten(2)
		a = torch.softmax(self.att(x.reshape(n, -1, GRID, GRID)).flatten(2), -1)
		pooled = torch.cat([(x * a).sum(-1), x.amax(-1)], 1)
		return self.out(self.drop(pooled))


def pool_masks(masks: torch.Tensor) -> torch.Tensor:
	"""Binary masks (n, 2, H, W) -> coverage fractions (n, 2, 74, 74). 1024 / 74 is not an integer:
	the windows overlap, so this must stay torch's own adaptive pooling."""
	return F.adaptive_avg_pool2d(masks.float(), 2 * GRID)


def channels(pooled: torch.Tensor, layer: int) -> torch.Tensor:
	"""Pooled masks (n, 2, 74, 74) and the scored layer -> mask channels (n, 6, 37, 37): the scored
	layer's four sub-patches of each token (top-left, top-right, bottom-left, bottom-right), the
	other layer's share per token and the layer flag (0 deadwood, 1 tree cover)."""
	n = pooled.shape[0]
	own = pooled[:, layer]
	sub = own.reshape(n, GRID, 2, GRID, 2).permute(0, 2, 4, 1, 3).reshape(n, 4, GRID, GRID)
	other = F.avg_pool2d(pooled[:, 1 - layer][:, None], 2)
	flag = torch.full((n, 1, GRID, GRID), float(layer), device=pooled.device)
	return torch.cat([sub, other, flag], 1)


def dihedral(x: torch.Tensor, k: int) -> torch.Tensor:
	"""Dihedral view k (0-7) of the last two axes: k % 4 quarter turns, then a flip if k >= 4."""
	x = torch.rot90(x, k % 4, dims=(-2, -1))
	return torch.flip(x, dims=(-1,)) if k >= 4 else x


def verdicts(p: np.ndarray) -> np.ndarray:
	"""Verdict probabilities (..., 2 layers, 4) -> verdict index per layer (..., 2): the argmax of
	log p plus the layer's offsets."""
	offsets = np.array([OFFSETS[layer] for layer in LAYERS])
	return np.argmax(np.log(np.maximum(p, 1e-9)) + offsets, -1)
