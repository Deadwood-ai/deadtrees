import importlib.util
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from processor.src import process_evaluation_gate as stage
from processor.src.evaluation_gate_v1.classifier import Seed
from processor.src.evaluation_gate_v1.gate import run_gate
from processor.src.evaluation_gate_v1.model import (
	GOOD,
	MODEL_DIR,
	NATIVE_COLUMNS,
	PATCH_COLUMNS,
	PROMPTS,
	REASONS,
	GateModel,
)
from processor.src.evaluation_gate_v1.overview import read_overview
from processor.src.evaluation_gate_v1.views import MIN_VALID, N_PATCH, NAT_N, NAT_PX, View, cut_views
from processor.src.process_evaluation_gate import gate_row, new_image_folder

PACKAGE = Path(__file__).resolve().parents[2] / 'scripts' / 'package_evaluation_gate_model.py'


def _write_cog(path: Path, size: int = 2400, mpp: float = 0.05, border: int = 300, fill: bool = True) -> Path:
	"""A textured 3-band uint8 GeoTIFF in UTM 32N with a black no-data border (no mask)."""
	rng = np.random.default_rng(0)
	data = np.zeros((3, size, size), np.uint8)
	if fill:
		y, x = np.mgrid[0:size, 0:size]
		canopy = 90 + 60 * np.sin(x / 7.0) * np.cos(y / 9.0) + rng.normal(0, 12, (size, size))
		for band, gain in enumerate((0.7, 1.0, 0.6)):
			data[band] = np.clip(canopy * gain, 5, 250).astype(np.uint8)
		data[:, :border] = data[:, -border:] = 0
		data[:, :, :border] = data[:, :, -border:] = 0
	profile = dict(
		driver='GTiff', width=size, height=size, count=3, dtype='uint8', crs='EPSG:32632',
		transform=from_origin(400000, 5300000, mpp, mpp), tiled=True, blockxsize=256, blockysize=256,
	)  # fmt: skip
	with rasterio.open(path, 'w', **profile) as dst:
		dst.write(data)
	return path


class FakeModel:
	device = 'cpu'

	def score(self, views):
		return np.linspace(0.1, 0.9, len(views))


@pytest.mark.unit
def test_views_spread_over_the_footprint_and_skip_the_border(tmp_path):
	cog = _write_cog(tmp_path / 'ortho.tif')
	with rasterio.open(cog) as src:
		ov = read_overview(src)
		views = cut_views(src, ov.image, ov.mpp)
		width, height = src.width, src.height
	assert not ov.empty and 0.5 < ov.valid_share < 0.8
	assert ov.native_mpp == pytest.approx(0.05, rel=0.01)
	natives = [v for v in views if v.kind == 'native']
	patches = [v for v in views if v.kind == 'patch']
	assert 1 <= len(natives) <= NAT_N and 1 <= len(patches) <= N_PATCH
	assert views[: len(natives)] == natives  # natives first, as in training
	for v in views:
		col, row, w, h = v.window
		assert 0 <= col and 0 <= row and col + w <= width and row + h <= height
		assert 0 <= v.depth <= 1
	assert all(v.image.shape[:2] == (NAT_PX, NAT_PX) for v in natives)
	assert all('dl2' in v.stats and 'n_y_p50' in v.stats for v in natives)
	assert all(v.stats['valid'] >= MIN_VALID and 'coh_w' in v.stats for v in patches)


@pytest.mark.unit
def test_an_empty_cog_has_no_views_and_no_score(tmp_path):
	cog = _write_cog(tmp_path / 'empty.tif', size=600, fill=False)
	result = run_gate(str(cog), FakeModel())
	assert result.empty and result.score is None and result.views == [] and result.images == []
	assert result.overview[:2] == b'\xff\xd8'  # the overview is still stored for reviewers


@pytest.mark.unit
def test_the_upload_score_is_the_mean_of_its_view_scores(tmp_path):
	cog = _write_cog(tmp_path / 'ortho.tif')
	result = run_gate(str(cog), FakeModel())
	scores = [v['score'] for v in result.views]
	assert result.score == pytest.approx(np.mean(np.linspace(0.1, 0.9, len(scores))))
	natives = [v for v in result.views if v['kind'] == 'native']
	assert [v['image'] for v in natives] == [f'native-{i}' for i in range(1, len(natives) + 1)]
	assert [i.stem for i in result.images] == [v['image'] for v in natives]
	assert all(v['image'] is None for v in result.views if v['kind'] == 'patch')
	ring = result.views[0]['footprint']['coordinates'][0]
	assert result.views[0]['footprint']['type'] == 'Polygon' and len(ring) == 5
	assert all(7.6 < lon < 7.8 and 47.7 < lat < 47.9 for lon, lat in ring)  # UTM 32N near Freiburg
	assert result.metadata['views'] == {'native': len(natives), 'patch': len(scores) - len(natives)}


@pytest.mark.unit
def test_the_stored_row_points_at_the_uploaded_images(tmp_path):
	result = run_gate(str(_write_cog(tmp_path / 'ortho.tif')), FakeModel())
	folder = new_image_folder(7)
	assert folder.startswith('audit/evaluation_gate/7/') and folder != new_image_folder(7)  # one per scoring
	row = gate_row(7, 'abc', 'gate@2026-12-08', {'90': 0.415}, result, folder)
	assert row['overview_path'] == f'{folder}/overview.jpg'
	assert {v['image'] for v in row['views'] if v['image']} == {f'{folder}/{i.stem}.jpg' for i in result.images}
	assert (row['ortho_sha256'], row['model_version'], row['thresholds']) == ('abc', 'gate@2026-12-08', {'90': 0.415})


class FakeStorage:
	def __init__(self, events):
		self.events = events

	def push(self, local, remote, token, dataset_id):
		self.events.append(('push', remote.split('/evaluation_gate/')[1]))

	def remove_folder(self, remote_dir, token, dataset_id):
		self.events.append(('remove', remote_dir.split('/evaluation_gate/')[1]))


@pytest.mark.unit
@pytest.mark.parametrize(
	'replace,answer,removed',
	[
		(True, {'stored': True, 'replaced_overview_path': 'audit/evaluation_gate/7/old/overview.jpg'}, ['7/old']),
		(True, {'stored': True, 'replaced_overview_path': None}, []),
		# another dataset's folder, a path outside the scoring folders and the row's own folder stay
		(True, {'stored': True, 'replaced_overview_path': 'audit/evaluation_gate/8/old/overview.jpg'}, []),
		(True, {'stored': True, 'replaced_overview_path': 'audit/evaluation_gate/7/overview.jpg'}, []),
		(True, {'stored': True, 'replaced_overview_path': 'audit/evaluation_gate/7/new/overview.jpg'}, []),
		# an import that finds a row: its own images belong to no row
		(False, {'stored': False, 'replaced_overview_path': None}, ['7/new']),
	],
)
def test_store_uploads_then_stores_then_removes_what_no_row_points_at(tmp_path, monkeypatch, replace, answer, removed):
	result = run_gate(str(_write_cog(tmp_path / 'ortho.tif')), FakeModel())
	row = gate_row(7, 'abc', 'gate@2026-12-08', {'90': 0.415}, result, 'audit/evaluation_gate/7/new')
	events = []

	def store_row(token, r, rep):
		events.append(('store', r['dataset_id'], rep))
		return answer

	monkeypatch.setattr(stage, '_store', store_row)
	assert stage.store(FakeStorage(events), 'token', row, result, replace=replace) == answer['stored']
	pushed = [e[1] for e in events if e[0] == 'push']
	assert pushed == ['7/new/overview.jpg', *(f'7/new/{i.stem}.jpg' for i in result.images)]
	assert events[len(pushed)] == ('store', 7, replace)
	assert [e[1] for e in events[len(pushed) + 1 :]] == removed


@pytest.mark.unit
def test_a_failed_store_removes_nothing(tmp_path, monkeypatch):
	result = run_gate(str(_write_cog(tmp_path / 'ortho.tif')), FakeModel())
	row = gate_row(7, 'abc', 'gate@2026-12-08', {'90': 0.415}, result, 'audit/evaluation_gate/7/new')
	events = []

	def fail(token, r, rep):
		raise RuntimeError('database down')

	monkeypatch.setattr(stage, '_store', fail)
	with pytest.raises(RuntimeError):
		stage.store(FakeStorage(events), 'token', row, result)
	assert not [e for e in events if e[0] == 'remove']


@pytest.mark.unit
def test_the_classifier_input_puts_each_kind_in_its_own_statistics_block():
	model = GateModel.__new__(GateModel)
	patch = View('patch', 0, 0, 0.8, (0, 0, 1, 1), np.zeros((1, 1, 3), np.uint8), {'coh_w': 0.3, 'cs_blur': 2.0})
	native = View('native', 0, 0, 0.4, (0, 0, 1, 1), np.zeros((1, 1, 3), np.uint8), {'dl2': -1.5})
	x = model.features([patch, native])
	assert x.shape == (2, 4 + len(PATCH_COLUMNS) + len(NATIVE_COLUMNS))  # depth, 3 kind flags, statistics
	assert x[:, :4].tolist() == [[0.8, 1, 0, 0], [0.4, 0, 1, 0]]
	stats = x[:, 4:]
	assert stats[0, PATCH_COLUMNS.index('coh_w')] == pytest.approx(0.3)
	assert stats[0, PATCH_COLUMNS.index('cs_blur')] == 2.0
	assert np.isnan(stats[0, len(PATCH_COLUMNS) :]).all()
	assert stats[1, len(PATCH_COLUMNS) + NATIVE_COLUMNS.index('dl2')] == -1.5
	assert np.isnan(stats[1, : len(PATCH_COLUMNS)]).all()


@pytest.mark.unit
def test_every_prompt_score_names_known_prompts():
	assert set(GOOD) | {k for keys in REASONS.values() for k in keys} <= set(PROMPTS)
	assert PATCH_COLUMNS[: len(REASONS)] == tuple(f'cs_{k}' for k in REASONS)


@pytest.mark.unit
@pytest.mark.skipif(not PACKAGE.exists(), reason='scripts/ is not in the processor image')
def test_the_exported_trees_predict_as_scikit_learn():
	"""The packaging script's export, read back as the processor reads it, on a small model
	trained with missing values (they follow each node's missing side)."""
	from sklearn.decomposition import PCA
	from sklearn.ensemble import HistGradientBoostingClassifier

	spec = importlib.util.spec_from_file_location('package_gate', PACKAGE)
	package = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(package)
	rng = np.random.default_rng(1)
	emb = rng.normal(0, 1, (600, 16)).astype(np.float32)
	rest = rng.normal(0, 1, (600, 5))
	rest[rng.random(rest.shape) < 0.3] = np.nan
	label = (emb[:, 0] + np.nan_to_num(rest[:, 0]) > 0).astype(int)
	pca = PCA(n_components=4, random_state=0).fit(emb)
	clf = HistGradientBoostingClassifier(max_iter=40, random_state=0).fit(np.c_[pca.transform(emb), rest], label)
	arrays = {'pca0_mean': pca.mean_, 'pca0_components': pca.components_, **package.export_trees(clf, 0)}
	seed = Seed.of(arrays, 0)
	ours = seed.trees.probability(np.c_[seed.project(emb), rest])
	np.testing.assert_allclose(ours, clf.predict_proba(np.c_[pca.transform(emb), rest])[:, 1], atol=1e-12)


@pytest.mark.unit
@pytest.mark.skipif(not (MODEL_DIR / 'manifest.json').exists(), reason='evaluation gate asset not staged')
def test_the_staged_model_scores_views(tmp_path):
	model = GateModel(device='cpu')
	assert model.version and {'90', '95'} <= set(model.thresholds)
	result = run_gate(str(_write_cog(tmp_path / 'ortho.tif')), model)
	assert 0 <= result.score <= 1 and all(0 <= v['score'] <= 1 for v in result.views)
