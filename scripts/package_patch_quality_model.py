#!/usr/bin/env python3
"""Build the patch classifier asset (models/patch_quality_v1) from the research release.

The release folder holds the trained heads as torch state dicts (head_s0.pt, head_s1.pt,
head_s2.pt). This saves them as safetensors, saves the frozen DINOv2 backbone from timm as
safetensors (so the processor needs no network access) and writes manifest.json with the file
hashes. It then assesses the release's parity tiles with the packaged model on the CPU in fp32
and fails if any verdict probability differs from the release's by more than 1e-4 or any
verdict differs. --views sets how many dihedral views the processor averages: 4 (the four
rotations) matched 8 on every measure in the research CV at half the cost; the reference for
fewer views is derived from the release's per-view logits.

usage: package_patch_quality_model.py [--views 4] <release_dir> <out_dir>
then:  tar -czf patch_quality_v1.tar.gz -C <out_dir> patch_quality_v1
and upload the archive to <ASSETS_BASE_URL>/models/ (see Makefile).
Needs torch, timm (1.0.24 or later), safetensors and numpy.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

NAME = 'patch_quality_v1'
BACKBONE = 'vit_base_patch14_reg4_dinov2.lvd142m'
SEEDS = (0, 1, 2)
TOLERANCE = 1e-4


def sha256(path: Path) -> str:
	h = hashlib.sha256()
	with open(path, 'rb') as f:
		for block in iter(lambda: f.read(1 << 20), b''):
			h.update(block)
	return h.hexdigest()


def expected_probs(parity, views: int) -> np.ndarray:
	"""The release's verdict probabilities (tiles, 2 layers, 4) over its first views: the softmax of
	class_logits (heads, tiles, layers, views, 4), averaged over the views, then the heads."""
	logits = parity['class_logits'][:, :, :, :views]
	e = np.exp(logits - logits.max(-1, keepdims=True))
	return (e / e.sum(-1, keepdims=True)).mean(3).mean(0)


def main() -> None:
	parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
	parser.add_argument('--views', type=int, choices=(1, 2, 4, 8), default=4)
	parser.add_argument('release', type=Path)
	parser.add_argument('out', type=Path)
	args = parser.parse_args()

	import timm
	import torch
	from safetensors.torch import save_file

	folder = args.out / NAME
	folder.mkdir(parents=True, exist_ok=True)
	backbone = timm.create_model(BACKBONE, pretrained=True, num_classes=0, img_size=518)
	save_file({k: v.contiguous() for k, v in backbone.state_dict().items()}, folder / 'dinov2_vitb14_reg4.safetensors')
	heads = []
	for seed in SEEDS:
		state = torch.load(args.release / f'head_s{seed}.pt', map_location='cpu', weights_only=True)
		name = f'head_s{seed}.safetensors'
		save_file({k: v.contiguous() for k, v in state.items()}, folder / name)
		heads.append(name)
	files = ['dinov2_vitb14_reg4.safetensors', *heads]
	manifest = {
		'version': NAME,
		'backbone': BACKBONE,
		'heads': heads,
		'views': args.views,
		'source': 'prediction-quality patch classifier release v2 (2026-12-15), recipe soft_bal',
		'sha256': {name: sha256(folder / name) for name in files},
	}
	(folder / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')

	from processor.src.patch_quality_v1.head import verdicts
	from processor.src.patch_quality_v1.model import PatchQualityModel

	model = PatchQualityModel(folder, device='cpu')
	parity = np.load(args.release / 'parity.npz')
	n = len(parity['rgb'])
	# both layers of each tile, each with the other as context
	ours = np.concatenate([
		model.probs(parity['rgb'][i : i + 4], np.stack([parity['masks'][i : i + 4]] * 2, 1), [0, 1])
		for i in range(0, n, 4)
	])  # fmt: skip
	expected = expected_probs(parity, args.views)
	worst = float(np.abs(ours - expected).max())
	flipped = int((verdicts(ours) != verdicts(expected)).sum())
	print(f'{folder}: largest probability difference to the release {worst:.2e}, {flipped} verdicts differ')
	if worst > TOLERANCE or flipped:
		sys.exit(f'the packaged model does not reproduce the release (tolerance {TOLERANCE})')


if __name__ == '__main__':
	main()
