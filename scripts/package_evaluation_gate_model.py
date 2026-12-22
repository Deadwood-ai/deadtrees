#!/usr/bin/env python3
"""Build the evaluation gate asset (models/evaluation_gate_v1) from the trained gate.

The gate was trained with scikit-learn 1.8 and saved with joblib (a pickle). The processor must
not unpickle model files, so this exports it to plain arrays: per seed the PCA mean and
components and the node tables of the gradient-boosting trees (gate.npz, read with
allow_pickle=False; processor/src/evaluation_gate_v1/model.py predicts from them). It checks the
export against scikit-learn's own predictions on random inputs with missing values, and saves
CLIP ViT-B/16 as safetensors next to it, so the processor needs no network access.

usage: package_evaluation_gate_model.py <gate_model.joblib> <out_dir>
then:  tar -czf evaluation_gate_v1.tar.gz -C <out_dir> evaluation_gate_v1
and upload the archive to <ASSETS_BASE_URL>/models/ (see Makefile).
Needs scikit-learn 1.8, joblib, numpy, torch and transformers 4.x.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import joblib
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from processor.src.evaluation_gate_v1.classifier import Seed  # numpy only

NAME = 'evaluation_gate_v1'
CLIP = 'openai/clip-vit-base-patch16'
CLIP_REVISION = '57c216476eefef5ab752ec549e440a49ae4ae5f3'
# what the processor's views give the model (processor/src/evaluation_gate_v1/views.py)
SETTING = {'clip_model': CLIP, 'kinds': ['patch', 'native'], 'clip_view': 'v256'}
N_FEATURES = 107  # 64 PCA components, depth, 3 kind flags, 22 patch and 17 native statistics


def sha256(path: Path) -> str:
	h = hashlib.sha256()
	with open(path, 'rb') as f:
		for block in iter(lambda: f.read(1 << 20), b''):
			h.update(block)
	return h.hexdigest()


def export_trees(clf, k: int) -> dict:
	assert clf.n_trees_per_iteration_ == 1, 'a binary classifier has one tree per iteration'
	assert getattr(clf, '_preprocessor', None) is None, 'no categorical features'
	columns = {c: [] for c in ('value', 'feature', 'threshold', 'missing_left', 'left', 'right', 'leaf')}
	roots, offset = [], 0
	for (predictor,) in clf._predictors:
		nodes = predictor.nodes
		assert not nodes['is_categorical'].any()
		roots.append(offset)
		columns['value'].append(nodes['value'].astype(np.float64))
		columns['feature'].append(nodes['feature_idx'].astype(np.int64))
		columns['threshold'].append(nodes['num_threshold'].astype(np.float64))
		columns['missing_left'].append(nodes['missing_go_to_left'].astype(bool))
		columns['left'].append(nodes['left'].astype(np.int64) + offset)
		columns['right'].append(nodes['right'].astype(np.int64) + offset)
		columns['leaf'].append(nodes['is_leaf'].astype(bool))
		offset += len(nodes)
	out = {f'hgb{k}_{c}': np.concatenate(v) for c, v in columns.items()}
	out[f'hgb{k}_roots'] = np.array(roots, np.int64)
	out[f'hgb{k}_baseline'] = np.array(float(np.ravel(clf._baseline_prediction)[0]))
	return out


def check_export(arrays: dict, pcas, clfs, n: int = 4000) -> float:
	"""The largest difference between the export's and scikit-learn's probabilities."""
	rng = np.random.default_rng(0)
	worst = 0.0
	for k, (pca, clf) in enumerate(zip(pcas, clfs)):
		emb = rng.normal(0, 0.05, (n, pca.n_features_in_)).astype(np.float32)
		rest = rng.normal(0, 1, (n, N_FEATURES - pca.n_components_))
		rest[rng.random(rest.shape) < 0.3] = np.nan
		seed = Seed.of(arrays, k)
		ours = seed.trees.probability(np.c_[seed.project(emb), rest])
		theirs = clf.predict_proba(np.c_[pca.transform(emb), rest])[:, 1]
		worst = max(worst, float(np.abs(ours - theirs).max()))
	return worst


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument('joblib')
	ap.add_argument('out_dir')
	args = ap.parse_args()
	out = Path(args.out_dir) / NAME
	if out.exists():
		raise SystemExit(f'{out} exists')
	m = joblib.load(args.joblib)
	for key, value in SETTING.items():
		assert m.get(key) == value, f'{key} is {m.get(key)!r}; the processor gives the model {value!r}'
	(component,) = m['components'].values()
	assert component['kind'] == 'mil_hgb' and not component.get('pcas2')
	arrays = {}
	for k, (pca, clf) in enumerate(zip(component['pcas'], component['clfs'])):
		assert not pca.whiten and clf.n_features_in_ == N_FEATURES
		arrays[f'pca{k}_mean'] = pca.mean_
		arrays[f'pca{k}_components'] = pca.components_
		arrays.update(export_trees(clf, k))
	worst = check_export(arrays, component['pcas'], component['clfs'])
	assert worst < 1e-9, f'the export predicts up to {worst} away from scikit-learn'
	out.mkdir(parents=True)
	np.savez_compressed(out / 'gate.npz', **arrays)

	from transformers import CLIPModel, CLIPProcessor

	CLIPModel.from_pretrained(CLIP, revision=CLIP_REVISION).save_pretrained(out / 'clip', safe_serialization=True)
	CLIPProcessor.from_pretrained(CLIP, revision=CLIP_REVISION).save_pretrained(out / 'clip')
	manifest = {
		'name': NAME,
		# stored with every score: a new model is a new version
		'version': f'{m["gate"]}@{m["built"][:10]}',
		'built': m['built'],
		'seeds': len(component['clfs']),
		# per target (share of the benchmark's excludes sent to review): the score from which an
		# upload is reviewed, the median over the repeats of the nested cross-validation
		'thresholds': {str(t): float(v) for t, v in sorted(m['thresholds'].items())},
		'recommended_target': int(m['recommended']),
		'clip': {'model': CLIP, 'revision': CLIP_REVISION},
		'export_max_difference': worst,
		'source_sha256': sha256(Path(args.joblib)),
		'sha256': {str(f.relative_to(out)): sha256(f) for f in sorted([out / 'gate.npz', *(out / 'clip').iterdir()])},
	}
	(out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
	# the worker container reads the asset as another user
	for path in [out, *out.rglob('*')]:
		path.chmod(0o755 if path.is_dir() else 0o644)
	print(json.dumps(manifest, indent=2))


if __name__ == '__main__':
	main()
