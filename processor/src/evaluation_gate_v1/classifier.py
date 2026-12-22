"""The view classifier of the gate without scikit-learn.

It was trained with scikit-learn (per seed a PCA of the CLIP embedding and a
HistGradientBoostingClassifier). The processor must not unpickle model files, so
scripts/package_evaluation_gate_model.py exports it to plain arrays (gate.npz) and this module
predicts from them: the PCA projection and the trees' node tables, walked as scikit-learn does
(a missing value follows the node's missing side, else value <= threshold goes left). The
packaging script checks the export against scikit-learn's own predictions.
"""

from dataclasses import dataclass

import numpy as np

TREE_COLUMNS = ('roots', 'value', 'feature', 'threshold', 'missing_left', 'left', 'right', 'leaf')


@dataclass
class Trees:
	"""One HistGradientBoostingClassifier (binary) as node tables of all its trees."""

	baseline: float
	roots: np.ndarray
	value: np.ndarray
	feature: np.ndarray
	threshold: np.ndarray
	missing_left: np.ndarray
	left: np.ndarray
	right: np.ndarray
	leaf: np.ndarray

	def probability(self, X: np.ndarray) -> np.ndarray:
		"""The positive class probability of each row of X (float64, NaN for missing)."""
		n = len(X)
		rows = np.arange(n)
		node = np.repeat(self.roots[:, None], n, axis=1)  # (trees, rows)
		while True:
			inner = ~self.leaf[node]
			if not inner.any():
				break
			t, r = np.nonzero(inner)
			at = node[t, r]
			x = X[rows[r], self.feature[at]]
			left = np.where(np.isnan(x), self.missing_left[at], x <= self.threshold[at])
			node[t, r] = np.where(left, self.left[at], self.right[at])
		raw = self.baseline + self.value[node].sum(0)
		return 1 / (1 + np.exp(-raw))


@dataclass
class Seed:
	mean: np.ndarray
	components: np.ndarray
	trees: Trees

	def project(self, emb: np.ndarray) -> np.ndarray:
		# in the order scikit-learn's PCA.transform computes it, so the numbers match
		out = emb @ self.components.T
		out -= self.mean.reshape(1, -1) @ self.components.T
		return out

	@classmethod
	def of(cls, arrays, k: int) -> 'Seed':
		"""Seed k of the exported arrays (gate.npz)."""
		return cls(
			arrays[f'pca{k}_mean'],
			arrays[f'pca{k}_components'],
			Trees(float(arrays[f'hgb{k}_baseline']), *(arrays[f'hgb{k}_{c}'] for c in TREE_COLUMNS)),
		)
