from pathlib import Path

import numpy as np
import pytest
import rasterio
from pyproj import Transformer
from rasterio.transform import from_origin
from shapely.geometry import Polygon, box

from processor.src import process_patch_quality as stage
from processor.src.patch_quality_v1 import sweep
from processor.src.patch_quality_v1.head import GRID, channels, verdicts
from processor.src.patch_quality_v1.model import MODEL_DIR, PatchQualityModel
from processor.src.patch_quality_v1.sweep import GridTile, Scoring, blocks, score_tiles
from shared.models import LabelDataEnum

ORIGIN = (400000.0, 5300000.0)  # UTM 32N
MPP = 0.1
MOEHRING = {'module': 'deadwood_segmentation_v1_moehring'}
OAM_TCD = {'module': 'treecover_segmentation_oam_tcd'}
COMBINED = {'module': 'deadwood_treecover_combined_v2'}
PREFERENCES = {LabelDataEnum.deadwood: MOEHRING, LabelDataEnum.forest_cover: OAM_TCD}


def _write_ortho(path: Path, size: int = 1600) -> Path:
	"""A textured 3-band uint8 GeoTIFF in UTM 32N at 10 cm, so its CLIP grid is its own pixels."""
	rng = np.random.default_rng(0)
	data = rng.integers(40, 200, (3, size, size), dtype=np.uint8)
	profile = dict(
		driver='GTiff', width=size, height=size, count=3, dtype='uint8', crs='EPSG:32632',
		transform=from_origin(*ORIGIN, MPP, MPP), tiled=True, blockxsize=256, blockysize=256,
	)  # fmt: skip
	with rasterio.open(path, 'w', **profile) as dst:
		dst.write(data)
	return path


def _grid(n: int) -> list[GridTile]:
	"""n x n tiles of the 10 cm grid, 512 px each, from the ortho's corner."""
	return [
		GridTile(pixel_window=(col * 512, row * 512, (col + 1) * 512, (row + 1) * 512))
		for row in range(n)
		for col in range(n)
	]


def _utm_box_4326(x0, y0, x1, y1):
	"""A UTM rectangle in WGS84, from its four projected corners."""
	to_4326 = Transformer.from_crs(32632, 4326, always_xy=True)
	return Polygon(zip(*to_4326.transform([x0, x1, x1, x0], [y0, y0, y1, y1])))


def _label(id, label_data, config):
	return {'id': id, 'label_data': label_data.value, 'model_config': config}


@pytest.mark.unit
def test_the_mask_channels_follow_the_release_layout():
	import torch

	pooled = np.zeros((1, 2, 2 * GRID, 2 * GRID), np.float32)
	pooled[0, 0, 0, 0] = 1  # deadwood: top-left sub-patch of token (0, 0)
	pooled[0, 0, 0, 3] = 1  # top-right sub-patch of token (0, 1)
	pooled[0, 0, 5, 4] = 1  # bottom-left sub-patch of token (2, 2)
	pooled[0, 1, :2, :2] = 1  # forest fills token (0, 0)
	ch = channels(torch.from_numpy(pooled), 0)[0].numpy()
	assert ch.shape == (6, GRID, GRID)
	assert ch[0, 0, 0] == 1 and ch[1, 0, 1] == 1 and ch[2, 2, 2] == 1
	assert ch[:4].sum() == 3
	assert ch[4, 0, 0] == 1 and ch[4].sum() == 1  # the other layer's share per token
	assert (ch[5] == 0).all()  # deadwood flag
	forest = channels(torch.from_numpy(pooled), 1)[0].numpy()
	assert forest[:4, 0, 0].tolist() == [1, 1, 1, 1] and (forest[5] == 1).all()
	assert forest[4, 0, 0] == 0.25 and forest[4, 0, 1] == 0.25 and forest[4, 2, 2] == 0.25


@pytest.mark.unit
def test_verdicts_apply_each_layers_offsets():
	# deadwood: major needs exp(0.75) times the runner-up; tree cover: major gets exp(0.25), never ambiguous
	p = np.array([
		[[0.40, 0.10, 0.45, 0.05], [0.40, 0.10, 0.35, 0.15]],
		[[0.20, 0.10, 0.10, 0.60], [0.25, 0.05, 0.05, 0.65]],
	])  # fmt: skip
	assert verdicts(p).tolist() == [[0, 2], [3, 0]]


@pytest.mark.unit
def test_tiles_are_grouped_into_blocks_in_raster_order():
	tiles = _grid(6)
	grouped = blocks(tiles)
	assert [len(b) for b in grouped] == [16, 8, 8, 4]
	assert {t.pixel_window for b in grouped for t in b} == {t.pixel_window for t in tiles}


@pytest.mark.unit
def test_each_label_is_scored_with_the_preferred_label_of_the_other_layer():
	labels = [
		_label(5, LabelDataEnum.deadwood, MOEHRING),
		_label(6, LabelDataEnum.forest_cover, OAM_TCD),
		_label(7, LabelDataEnum.deadwood, COMBINED),
		_label(8, LabelDataEnum.forest_cover, COMBINED),
	]
	assert stage.plan_scorings(labels, PREFERENCES, scored={5}) == [
		Scoring(label_id=6, layer=1, context_label_id=5),
		Scoring(label_id=7, layer=0, context_label_id=6),
		Scoring(label_id=8, layer=1, context_label_id=5),
	]
	# without a preferred tree cover label: the same model's, else none
	no_oam = [r for r in labels if r['id'] != 6]
	assert stage.plan_scorings(no_oam, PREFERENCES, scored=set()) == [
		Scoring(label_id=5, layer=0, context_label_id=None),
		Scoring(label_id=7, layer=0, context_label_id=8),
		Scoring(label_id=8, layer=1, context_label_id=5),
	]
	assert stage.plan_scorings(labels, PREFERENCES, scored={5, 6, 7, 8}) == []


@pytest.mark.unit
def test_every_tile_is_scored_on_the_clip_grid_with_each_labels_masks(tmp_path, monkeypatch):
	monkeypatch.setattr(sweep, 'CHUNK', 1)  # one block per polygon read
	ortho = _write_ortho(tmp_path / 'ortho.tif')
	tiles = _grid(3)
	# label 11 (deadwood) over the left half of the first tile, 22 (forest) over all of it, 33 (deadwood) none
	near = {
		11: _utm_box_4326(ORIGIN[0], ORIGIN[1] - 51.2, ORIGIN[0] + 25.6, ORIGIN[1]),
		22: _utm_box_4326(ORIGIN[0], ORIGIN[1] - 51.2, ORIGIN[0] + 51.2, ORIGIN[1]),
		33: None,
	}
	scorings = [Scoring(11, 0, 22), Scoring(33, 0, 22), Scoring(22, 1, 11)]
	# the AOI covers the top row only
	aoi = _utm_box_4326(ORIGIN[0], ORIGIN[1] - 51.2, ORIGIN[0] + 3 * 51.2, ORIGIN[1])
	reads = []

	def polygons(label_id, boxes):
		reads.append((label_id, len(boxes)))
		g = near[label_id]
		return [[g] if g is not None and g.intersects(box(*b)) else [] for b in boxes]

	seen = []
	p = np.array([[0.6, 0.2, 0.1, 0.1], [0.1, 0.2, 0.7, 0.0], [0.5, 0.3, 0.2, 0.0]])

	def probs(rgb, masks, layers):
		assert rgb.shape[1:] == (1024, 1024, 3) and rgb.dtype == np.uint8
		assert masks.shape[1:] == (3, 2, 1024, 1024) and masks.dtype == bool
		assert list(layers) == [0, 0, 1]
		seen.extend(masks.mean((3, 4)).tolist())
		return np.tile(p, (len(rgb), 1, 1))

	timings = score_tiles(str(ortho), tiles, aoi, scorings, polygons, probs, readers=2, batch=4)
	assert timings['tiles'] == 9 and timings['blocks'] == 1 and timings['grid_epsg'] == 32632
	assert reads == [(11, 1), (22, 1), (33, 1)]
	# the tile's square is its window in the 10 cm grid, exactly
	assert tiles[0].square_utm == pytest.approx((ORIGIN[0], ORIGIN[1] - 51.2, ORIGIN[0] + 51.2, ORIGIN[1]), abs=1e-6)
	assert tiles[4].square_utm == pytest.approx(
		(ORIGIN[0] + 51.2, ORIGIN[1] - 102.4, ORIGIN[0] + 102.4, ORIGIN[1] - 51.2), abs=1e-6
	)
	assert [t.aoi_share for t in tiles] == pytest.approx([1.0] * 3 + [0.0] * 6, abs=0.01)
	# first tile: per scoring (deadwood slot, forest slot)
	first = np.array(seen[0])
	assert first[0] == pytest.approx([0.5, 1.0], abs=0.01)  # label 11 with forest 22 as context
	assert first[1] == pytest.approx([0.0, 1.0], abs=0.01)  # label 33 with forest 22
	assert first[2] == pytest.approx([0.5, 1.0], abs=0.01)  # label 22 with deadwood 11 as context
	assert all((t.probs == p).all() for t in tiles)
	assert tiles[0].row(0) == {
		'pixel_x0': 0, 'pixel_y0': 0, 'aoi_share': 1.0, 'verdict': 'ok', 'probs': [0.6, 0.2, 0.1, 0.1],
	}  # fmt: skip
	assert tiles[0].row(1)['verdict'] == 'major' and tiles[5].row(2)['aoi_share'] == 0.0


@pytest.mark.unit
def test_store_opens_stores_in_parts_then_completes(monkeypatch):
	calls = []

	def rpc(token, function, params):
		calls.append((function, len(params.get('p_tiles', []))))
		return 41 if function == 'start_patch_quality' else None

	monkeypatch.setattr(stage, '_rpc', rpc)
	monkeypatch.setattr(stage, 'STORE_PART', 2)
	stage.store('t', {'label_id': 7, 'tiles': 5}, [{}] * 5)
	assert calls == [
		('start_patch_quality', 0),
		('store_patch_quality_tiles', 2),
		('store_patch_quality_tiles', 2),
		('store_patch_quality_tiles', 1),
		('complete_patch_quality', 0),
	]


@pytest.mark.unit
def test_a_failed_tile_store_does_not_complete_the_scoring(monkeypatch):
	calls = []

	def rpc(token, function, params):
		calls.append(function)
		if function == 'store_patch_quality_tiles':
			raise RuntimeError('timeout')
		return 41

	monkeypatch.setattr(stage, '_rpc', rpc)
	with pytest.raises(RuntimeError):
		stage.store('t', {'label_id': 7, 'tiles': 1}, [{}])
	assert calls == ['start_patch_quality', 'store_patch_quality_tiles']


@pytest.mark.unit
def test_a_dataset_without_clip_tiles_is_done_without_a_scoring(monkeypatch):
	from types import SimpleNamespace

	from processor.src.patch_quality_v1 import model

	statuses = []
	monkeypatch.setattr(model, 'model_version', lambda: 'patch_quality_v1')
	monkeypatch.setattr(stage, 'login_verified', lambda *a: ('t', SimpleNamespace(id='u')))
	monkeypatch.setattr(stage, 'login', lambda *a: 't')
	labels = [{'id': 7, 'label_data': 'deadwood', 'model_config': {}}]
	monkeypatch.setattr(stage, '_fetch_inputs', lambda *a: (None, None, [], labels, {}, set()))
	monkeypatch.setattr(stage, 'update_status', lambda token, **kw: statuses.append(kw))
	monkeypatch.setattr(stage, 'store', lambda *a: pytest.fail('nothing to store'))
	stage.process_patch_quality(SimpleNamespace(id=1, dataset_id=2), 't', Path('.'))
	assert statuses[-1]['is_patch_quality_done'] is True


@pytest.mark.skipif(not (MODEL_DIR / 'manifest.json').exists(), reason='patch classifier asset not staged')
def test_the_staged_model_gives_verdict_probabilities():
	model = PatchQualityModel(device='cpu')
	rng = np.random.default_rng(0)
	rgb = rng.integers(0, 255, (2, 1024, 1024, 3), dtype=np.uint8)
	masks = np.zeros((2, 3, 2, 1024, 1024), bool)
	masks[1, :, 1] = True
	p = model.probs(rgb, masks, [0, 1, 0])
	assert p.shape == (2, 3, 4)
	assert p.sum(-1) == pytest.approx(np.ones((2, 3)), abs=1e-5)
	assert p[:, 0] == pytest.approx(p[:, 2], abs=1e-6)  # the same masks and layer give the same verdict
