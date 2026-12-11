from datetime import date
from types import SimpleNamespace

import numpy as np
import pytest

from processor.src.georef_check.check import GeorefCheck
from processor.src.georef_check.evidence import (
	Assessment,
	Grid,
	ReferenceEvidence,
	combine,
	footprint_samples,
	measure_reference,
)
from processor.src.georef_check.references import pick_wayback
from processor.src.georef_check.versions import V1, V2
from processor.src.process_georef_check import check_row, flight_date

# a 1400 x 1000 px grid of 0.1 m pixels near Freiburg (EPSG:3857 metres; ~0.066 m on the ground)
GRID = Grid((870000.0, 6100000.0, 870140.0, 6100100.0), 1400, 1000)


def _matches(shift_m: float, n: int = 3000, seed: int = 0):
	"""Drone pixels spread over the grid and their reference positions, moved east by shift_m."""
	rng = np.random.default_rng(seed)
	a = np.column_stack((rng.uniform(0, GRID.width, n), rng.uniform(0, GRID.height, n)))
	b = a + np.array([shift_m / GRID.metres_per_pixel(), 0.0])
	return a, b, np.full(n, 0.9)


def _footprint():
	mask = np.zeros((GRID.height, GRID.width), bool)
	mask[50:-50, 50:-50] = True
	return footprint_samples(mask)


@pytest.mark.unit
@pytest.mark.parametrize('shift_m,vote', [(4.0, 'good'), (30.0, 'poor')])
def test_reference_measures_the_shift_and_votes_by_the_15m_line(shift_m, vote):
	footprint, edge = _footprint()
	e = measure_reference('esri', 'esri', *_matches(shift_m), footprint, edge, GRID)

	assert e.qualified and e.decides
	assert e.p90_m == pytest.approx(shift_m, abs=0.5)
	assert len(e.holdout_p90_m) == 4
	assert e.vote == vote
	assert e.support > 0.9 and 0 < len(e.sample_pairs) <= 200


@pytest.mark.unit
def test_few_confident_matches_give_no_fit():
	footprint, edge = _footprint()
	a, b, scores = _matches(4.0)
	scores[:] = 0.2  # RoMa is unsure everywhere, as on closed canopy
	e = measure_reference('esri', 'esri', a, b, scores, footprint, edge, GRID)

	assert not e.qualified and e.reason == 'no_fit' and e.matrix is None


@pytest.mark.unit
def test_matches_clustered_in_one_corner_do_not_qualify():
	footprint, edge = _footprint()
	a, b, scores = _matches(4.0)
	a, b = a * 0.2, b * 0.2  # all within the top-left fifth of the image
	e = measure_reference('esri', 'esri', a, b, scores, footprint, edge, GRID)

	assert not e.qualified and e.reason == 'clustered_matches'
	# the viewer still gets its matches, with the fit's inliers marked
	assert 0 < len(e.sample_pairs) <= 200 and {p[4] for p in e.sample_pairs} <= {0.0, 1.0}
	assert sum(p[4] for p in e.sample_pairs) == min(e.inliers, 200)


def _ref(provider, vote, p90, support=0.95, edge=0.95):
	return ReferenceEvidence(
		provider,
		'esri' if provider.startswith('wayback') or provider == 'esri' else provider,
		vote=vote,
		p90_m=p90,
		support=support,
		edge_support=edge,
		qualified=True,
		decides=True,
	)


@pytest.mark.unit
def test_independent_agreeing_references_are_strong_and_a_wayback_capture_is_not_independent_of_esri():
	assert combine([_ref('esri', 'good', 3.0), _ref('google', 'good', 4.0)]).evidence_level == 'strong'
	same_family = combine([_ref('esri', 'good', 3.0), _ref('wayback-123', 'good', 4.0)])
	assert (same_family.decision, same_family.evidence_level, same_family.groups) == ('good', 'qualified', 1)


@pytest.mark.unit
def test_near_threshold_or_narrow_support_is_qualified_not_strong():
	assert combine([_ref('esri', 'good', 13.0), _ref('google', 'good', 4.0)]).evidence_level == 'qualified'
	assert (
		combine([_ref('esri', 'good', 3.0, edge=0.4), _ref('google', 'good', 4.0, edge=0.4)]).evidence_level
		== 'qualified'
	)


@pytest.mark.unit
def test_disagreeing_or_unstable_references_leave_the_call_uncertain():
	conflict = combine([_ref('esri', 'good', 3.0), _ref('google', 'poor', 22.0)])
	assert (conflict.decision, conflict.evidence_level, conflict.reason) == (
		'uncertain',
		'conflict',
		'references_disagree',
	)
	unstable = combine([_ref('esri', 'unstable', 14.5)])
	assert (unstable.decision, unstable.reason) == ('uncertain', 'unstable_near_threshold')
	assert combine([]).evidence_level == 'insufficient'


@pytest.mark.unit
def test_low_support_reference_qualifies_but_does_not_decide():
	footprint, edge = _footprint()
	a, b, scores = _matches(4.0)
	keep = (a[:, 0] < GRID.width * 0.45) & (a[:, 1] < GRID.height * 0.55)  # matches in one quarter only
	scores[~keep] = 0.0
	e = measure_reference('esri', 'esri', a, b, scores, footprint, edge, GRID)
	assert e.support < 0.30 and not e.decides


@pytest.mark.unit
def test_wayback_skips_the_current_imagery_and_prefers_the_capture_closest_to_the_flight():
	captures = [
		{'release': 9, 'capture_date': '2024-05-01'},
		{'release': 8, 'capture_date': '2021-06-10'},
		{'release': 7, 'capture_date': '2021-06-10'},  # same imagery in an older release
		{'release': 6, 'capture_date': '2018-07-01'},
		{'release': 5, 'capture_date': None},
	]
	# release 9 is what Esri World Imagery shows today
	assert [c['release'] for c in pick_wayback(captures, date(2021, 7, 1))] == [8, 6]
	assert [c['release'] for c in pick_wayback(captures, None)] == [6, 8]
	assert pick_wayback([{'release': 9, 'capture_date': '2024-05-01'}], None) == []
	assert pick_wayback([{'release': 1, 'capture_date': None}], None) == []


@pytest.mark.unit
def test_flight_date_falls_back_to_mid_month_or_july():
	assert flight_date(SimpleNamespace(aquisition_year=2023, aquisition_month=5, aquisition_day=20)) == date(
		2023, 5, 20
	)
	assert flight_date(SimpleNamespace(aquisition_year=2023, aquisition_month=5, aquisition_day=None)) == date(
		2023, 5, 15
	)
	assert flight_date(SimpleNamespace(aquisition_year=2023, aquisition_month=None, aquisition_day=None)) == date(
		2023, 7, 1
	)
	assert flight_date(SimpleNamespace(aquisition_year=None, aquisition_month=None, aquisition_day=None)) is None


def _check(decision, level, p90=3.0):
	refs = [_ref('esri', 'good' if decision == 'good' else 'poor', p90)]
	return GeorefCheck(
		assessment=Assessment(decision, level, 'references_agree', p90, 1, 0.95, 0.95),
		references=refs,
		reference_errors={'google': 'RuntimeError: Google session HTTP 403'},
		used_aoi=True,
		grid={'bounds_3857': list(GRID.bounds), 'width': GRID.width, 'height': GRID.height},
		seconds=9.5,
		details={'rules_version': 'georef-rules-v1', 'model_version': 'romav2.0.1'},
	)


@pytest.mark.unit
def test_check_row_keeps_versions_evidence_and_provider_errors():
	row = check_row(7, _check('poor', 'qualified', 22.0))
	assert (row['decision'], row['evidence_level'], row['p90_m'], row['rules_version']) == (
		'poor',
		'qualified',
		22.0,
		'georef-rules-v1',
	)
	assert row['reference_evidence'][0]['provider'] == 'esri'
	assert row['reference_errors'] == {'google': 'RuntimeError: Google session HTTP 403'}
	assert row['metadata']['seconds'] == 9.5


def _patch_check(monkeypatch, centre_lat, refs, first, retry=None):
	"""Run check.run_georef_check on a synthetic source with fixed matcher output:
	`first` for the unmasked pass, `retry` for the AOI-masked one."""
	import processor.src.georef_check.check as check
	from processor.src.georef_check.references import Reference
	from processor.src.georef_check.source import Source

	half = 70.0
	y = 6378137 * np.log(np.tan(np.pi / 4 + np.radians(centre_lat) / 2))
	grid = Grid((870000.0 - half, y - 50, 870000.0 + half, y + 50), 1400, 1000)
	mask = np.zeros((grid.height, grid.width), bool)
	mask[50:-50, 50:-50] = True
	image = np.full((grid.height, grid.width, 3), 90, np.uint8)
	source = Source(grid, image, mask, 0.05, used_aoi=True)
	monkeypatch.setattr(check, 'read_source', lambda *args: source)
	monkeypatch.setattr(
		check,
		'fetch_references',
		lambda *args: ([Reference(p, p, image, 18) for p in refs], {} if refs else {'esri': 'ConnectionError'}),
	)
	calls = []

	def fake_match(version, drone, reference):
		masked = bool((drone[~mask] == 127).all()) and len(calls) >= len(refs)
		calls.append(masked)
		return (retry if masked else first)(grid)

	monkeypatch.setattr(check, 'match', fake_match)
	return check, calls


def _shifted(shift_m, confident=True):
	def make(grid):
		rng = np.random.default_rng(0)
		a = np.column_stack((rng.uniform(0, grid.width, 3000), rng.uniform(0, grid.height, 3000)))
		return a, a + np.array([shift_m / grid.metres_per_pixel(), 0.0]), np.full(3000, 0.9 if confident else 0.1)

	return make


@pytest.mark.unit
def test_an_uncertain_first_pass_is_retried_inside_the_aoi_and_kept_only_if_it_decides(monkeypatch):
	check, calls = _patch_check(monkeypatch, 48.0, ['esri'], first=_shifted(4.0, confident=False), retry=_shifted(4.0))
	result = check.run_georef_check(V1, 'cog.tif', {'type': 'Polygon'}, None)
	assert calls == [False, True]
	assert (result.decision, result.details['aoi_masked_retry']) == ('good', True)

	check, calls = _patch_check(
		monkeypatch, 48.0, ['esri'], first=_shifted(4.0, confident=False), retry=_shifted(4.0, confident=False)
	)
	result = check.run_georef_check(V1, 'cog.tif', {'type': 'Polygon'}, None)
	assert (result.decision, result.details['aoi_masked_retry']) == ('uncertain', False)


@pytest.mark.unit
def test_lost_coordinates_need_fetched_references_that_match_nothing_on_the_null_line(monkeypatch):
	nothing = _shifted(0.0, confident=False)
	check, _ = _patch_check(monkeypatch, 0.0, ['esri'], first=nothing, retry=nothing)
	assert (check.run_georef_check(V1, 'cog.tif', None, None).assessment.evidence_level) == 'gross'
	# a provider outage on the equator is not evidence of lost coordinates
	check, _ = _patch_check(monkeypatch, 0.0, [], first=nothing, retry=nothing)
	assert check.run_georef_check(V1, 'cog.tif', None, None).decision == 'uncertain'
	# nor is unmatched imagery a few kilometres from the equator (closed tropical canopy)
	check, _ = _patch_check(monkeypatch, 0.03, ['esri'], first=nothing, retry=nothing)
	assert check.run_georef_check(V1, 'cog.tif', None, None).decision == 'uncertain'


@pytest.fixture
def georef_task(test_dataset_for_processing, standardized_local_ortho, test_processor_user):
	from shared.models import QueueTask, TaskTypeEnum

	return QueueTask(
		id=1,
		dataset_id=test_dataset_for_processing,
		user_id=test_processor_user,
		task_types=[TaskTypeEnum.cog, TaskTypeEnum.georef_check_v2],
		priority=1,
		is_processing=False,
		current_position=1,
		estimated_time=0.0,
	)


@pytest.mark.comprehensive
def test_stage_stores_the_check_and_marks_the_dataset_done(georef_task, auth_token):
	"""Full stage on the test ortho with real reference tiles (network) and the
	matcher asset: a check row and the done flag."""
	from shared.db import use_client
	from shared.settings import settings

	from processor.src.process_cog import process_cog
	from processor.src.georef_check.versions import V2
	from processor.src.process_georef_check import process_georef_check

	process_cog(georef_task, settings.processing_path)
	process_georef_check(V2, georef_task, auth_token, settings.processing_path)

	with use_client(auth_token) as client:
		check = (
			client.table(settings.georef_checks_table)
			.select('*')
			.eq('dataset_id', georef_task.dataset_id)
			.execute()
			.data
		)
		status = (
			client.table(settings.statuses_table).select('*').eq('dataset_id', georef_task.dataset_id).execute().data
		)
	assert status[0]['is_georef_check_done'] is True
	assert len(check) == 1 and check[0]['reference_evidence'], check
	assert (check[0]['model_version'], check[0]['rules_version']) == (V2.model_version, V2.rules_version)


@pytest.mark.unit
def test_provider_registry_is_well_formed():
	from shared.settings import settings
	from processor.src.georef_check.providers import REGISTRY

	names = [p.name for p in REGISTRY]
	assert len(names) == len(set(names))
	for p in REGISTRY:
		assert p.kind in ('xyz', 'wms', 'arcgis_export'), p.name
		assert p.url.startswith(('https://', 'http://')), p.name
		assert p.check_lonlat and p.covers(*p.check_lonlat), p.name
		if p.kind == 'xyz':
			assert '{q}' in p.url or ('{x}' in p.url and ('{y}' in p.url or '{-y}' in p.url)), p.name
		if p.kind == 'wms':
			assert p.wms_layers and p.wms_crs in ('EPSG:3857', 'EPSG:900913', 'EPSG:4326'), (
				p.name
			)  # 900913: legacy name of 3857
		if p.key_setting:
			assert hasattr(settings, p.key_setting), p.name
		else:
			assert p.licence, p.name  # every keyless service says what its terms are


@pytest.mark.unit
def test_every_keyless_mercator_tile_template_reaches_the_viewer_and_keys_stay_out():
	from processor.src.georef_check.providers import REGISTRY
	from processor.src.georef_check.references import _viewer

	# TMS rows and Bing quadkeys are filled in by the viewer
	for name in ('es-pnoa-ma', 'bing-aerial'):
		provider = next(p for p in REGISTRY if p.name == name)
		assert _viewer(provider) == {
			'kind': 'xyz',
			'url': provider.url,
			'max_zoom': provider.max_zoom,
			'attribution': provider.attribution,
		}
	assert all(_viewer(p) is None for p in REGISTRY if p.key_setting)
	wms = next(p for p in REGISTRY if p.name == 'de-bw-dop20')
	assert _viewer(wms)['kind'] == 'wms' and _viewer(wms)['layers'] == wms.wms_layers


@pytest.mark.unit
def test_missing_tiles_retry_up_to_two_zooms_lower():
	import io

	from PIL import Image

	from processor.src.georef_check.references import MissingTile, mosaic

	png = io.BytesIO()
	Image.new('RGB', (256, 256), (90, 120, 60)).save(png, format='PNG')
	asked = []

	class Session:
		def __init__(self, top):
			self.top = top

		def get(self, url, params=None, timeout=None):
			z = int(url)
			asked.append(z)
			return SimpleNamespace(status_code=200 if z <= self.top else 404, content=png.getvalue(), headers={})

	grid = Grid((870000.0, 6100000.0, 870140.0, 6100100.0), 140, 100)  # 1 m pixels: z17
	image, z = mosaic(grid, lambda z, x, y: (str(z), None), 19, Session(top=16))
	assert z == 16 and image.shape == (100, 140, 3) and sorted(set(asked), reverse=True) == [17, 16]
	with pytest.raises(MissingTile):
		mosaic(grid, lambda z, x, y: (str(z), None), 19, Session(top=14))


@pytest.mark.unit
def test_wayback_lookup_runs_beside_the_providers_and_keeps_the_reference_order(monkeypatch):
	import threading

	from processor.src.georef_check import references
	from processor.src.georef_check.providers import Provider

	looked_up = threading.Event()
	providers = [Provider(f'p{i}', f'g{i}', 'xyz', f'https://tiles.example/{i}/{{z}}/{{x}}/{{y}}') for i in range(3)]
	captures = [
		{'release': 1, 'capture_date': '2015-06-01', 'zoom': 18},
		{'release': 2, 'capture_date': '2019-06-01', 'zoom': 19},
		{'release': 3, 'capture_date': '2023-06-01', 'zoom': 19},
	]
	zooms = {}

	def render(grid, provider, session):
		# The slow Wayback lookup must not wait for the provider tiles.
		if not provider.name.startswith('wayback') and not looked_up.wait(timeout=10):
			raise RuntimeError('wayback lookup did not run beside the providers')
		zooms[provider.name] = provider.max_zoom
		return np.random.default_rng(len(provider.name)).integers(0, 255, (4, 4, 3), dtype=np.uint8), 17

	def wayback_captures(lon, lat, zoom, session):
		looked_up.set()
		return captures

	monkeypatch.setattr(references, 'applicable', lambda lon, lat: providers)
	monkeypatch.setattr(references, '_render', render)
	monkeypatch.setattr(references, 'wayback_captures', wayback_captures)

	refs, errors = references.fetch_references(GRID, (7.85, 47.99), date(2018, 7, 1))

	assert errors == {}
	assert [r.provider for r in refs] == ['p0', 'p1', 'p2', 'wayback-2', 'wayback-1']
	# a capture's tiles start at the zoom its date was found at
	assert (zooms['wayback-1'], zooms['wayback-2']) == (18, 19)


@pytest.mark.unit
def test_a_wayback_release_without_imagery_at_the_zoom_is_dated_up_to_two_zooms_lower():
	from processor.src.georef_check.references import WAYBACK_CONFIG, wayback_captures

	# the metadata layer of a zoom answers only where the release has imagery at it
	top = {'old': 17, 'mid': 18, 'new': 19, 'coarse': 16}
	asked = []

	class Session:
		def get(self, url, params=None, timeout=None):
			if url == WAYBACK_CONFIG:
				catalog = {
					str(i): {'itemTitle': f'World Imagery (Wayback {year}-06-01)', 'metadataLayerUrl': name}
					for i, (name, year) in enumerate([('old', 2014), ('mid', 2017), ('new', 2021), ('coarse', 2023)])
				}
				return SimpleNamespace(status_code=200, json=lambda: catalog)
			name, layer = url.split('/')[0], int(url.split('/')[1])
			z = 23 - layer
			asked.append((name, z))
			features = [{'attributes': {'SRC_DATE2': 1_500_000_000_000 + top[name]}}] if z <= top[name] else []
			return SimpleNamespace(status_code=200, json=lambda: {'features': features})

	captures = {c['release']: c for c in wayback_captures(7.85, 47.99, 19, Session())}
	assert [(captures[i]['zoom'], captures[i]['capture_date'] is not None) for i in range(4)] == [
		(17, True),
		(18, True),
		(19, True),
		(None, False),  # nothing within two zooms: no capture, as before
	]
	assert sorted(z for name, z in asked if name == 'coarse') == [17, 18, 19]


@pytest.mark.unit
def test_quadkeys():
	from processor.src.georef_check.references import quadkey

	assert quadkey(3, 5, 3) == '213'  # Bing's documented example


@pytest.mark.unit
def test_matching_runs_at_highest_precision_and_restores_the_workers_setting(monkeypatch):
	"""The AOI stage leaves float32 matmul precision at 'high'; RoMa needs 'highest'."""
	import torch

	import processor.src.georef_check.matcher as matcher

	seen = []

	class FakeRoma:
		def match(self, a, b):
			seen.append(torch.get_float32_matmul_precision())
			return None

		def sample(self, warp, n):
			return torch.zeros((1, 4)), torch.ones(1), None, None

		def to_pixel_coordinates(self, matches, *size):
			return torch.zeros((1, 2)), torch.zeros((1, 2))

	monkeypatch.setattr(matcher, 'load_matcher', lambda version: FakeRoma())
	torch.set_float32_matmul_precision('high')
	try:
		matcher.match('georef_check_v2', np.zeros((8, 8, 3), np.uint8), np.zeros((8, 8, 3), np.uint8))
		assert seen == ['highest'] and torch.get_float32_matmul_precision() == 'high'
	finally:
		torch.set_float32_matmul_precision('highest')


@pytest.mark.unit
def test_storing_the_check_retries_a_dns_failure(monkeypatch):
	# 11908, 2535, 11101 (DT-1636): the store RPC after matching failed on a brief DNS outage.
	from contextlib import contextmanager

	import httpx

	from processor.src import process_georef_check as module

	calls, delays = [], []
	errors = [httpx.ConnectError('[Errno -3] Temporary failure in name resolution')]

	class _Client:
		def rpc(self, name, params):
			calls.append(name)

			class _Request:
				def execute(self):
					if errors:
						raise errors.pop(0)

			return _Request()

	@contextmanager
	def fake_client(_token):
		yield _Client()

	monkeypatch.setattr(module, 'use_client', fake_client)
	monkeypatch.setattr('shared.retry.time.sleep', delays.append)

	module._store('token', SimpleNamespace(dataset_id=7), {'dataset_id': 7})

	assert calls == ['store_georef_check'] * 2
	assert delays == [1.0]


@pytest.mark.unit
def test_every_check_version_is_a_task_type_with_its_own_model_asset():
	from shared.asset_manifest import GEOREF_CHECK_VERSIONS, required_processor_asset_files
	from shared.models import TaskTypeEnum

	from processor.src.georef_check.versions import VERSIONS

	assert tuple(VERSIONS) == GEOREF_CHECK_VERSIONS
	assert len({(v.model_version, v.rules_version) for v in VERSIONS.values()}) == len(VERSIONS)
	for name in VERSIONS:
		TaskTypeEnum(name)
		assert f'models/{name}/romav2.safetensors' in required_processor_asset_files()
		assert f'models/{name}/romav2.safetensors' not in required_processor_asset_files({name})


@pytest.mark.unit
def test_placeholder_tiles_are_missing_tiles():
	import hashlib
	import io

	from PIL import Image

	from processor.src.georef_check import references
	from processor.src.georef_check.references import MissingTile, mosaic

	png = io.BytesIO()
	Image.new('RGB', (256, 256), (90, 120, 60)).save(png, format='PNG')
	esri = b'x' * references.ESRI_PLACEHOLDER_BYTES

	class Session:
		def __init__(self, top, empty):
			self.top, self.empty = top, empty

		def get(self, url, params=None, timeout=None):
			z = int(url)
			if z <= self.top:
				return SimpleNamespace(status_code=200, content=png.getvalue(), headers={})
			return SimpleNamespace(status_code=200, **self.empty)

	grid = Grid((870000.0, 6100000.0, 870140.0, 6100100.0), 140, 100)  # z17
	bing = {'content': png.getvalue(), 'headers': {'X-VE-Tile-Info': 'no-tile'}}
	assert mosaic(grid, lambda z, x, y: (str(z), None), 19, Session(16, bing))[1] == 16
	real = hashlib.sha256(esri).hexdigest()
	try:
		references.ESRI_PLACEHOLDER_SHA256 = real
		assert mosaic(grid, lambda z, x, y: (str(z), None), 19, Session(16, {'content': esri, 'headers': {}}))[1] == 16
		with pytest.raises(MissingTile):
			mosaic(grid, lambda z, x, y: (str(z), None), 19, Session(14, {'content': esri, 'headers': {}}))
	finally:
		references.ESRI_PLACEHOLDER_SHA256 = '9eafd300d61393184a4abc1d458564cfd1cd9b6f9c4e9c74687045c0a0e5b858'


@pytest.mark.unit
def test_a_failed_request_is_tried_once_more():
	import requests

	from processor.src.georef_check.references import _get

	class Session:
		def __init__(self, answers):
			self.answers = list(answers)

		def get(self, url, **kwargs):
			answer = self.answers.pop(0)
			if isinstance(answer, Exception):
				raise answer
			return SimpleNamespace(status_code=answer)

	assert _get(Session([requests.ReadTimeout(), 200]), 'u').status_code == 200
	assert _get(Session([504, 200]), 'u').status_code == 200
	assert _get(Session([404]), 'u').status_code == 404  # an answer, not a failure
	with pytest.raises(requests.ConnectionError):
		_get(Session([requests.ConnectionError(), requests.ConnectionError()]), 'u')


@pytest.mark.unit
def test_a_wms_service_exception_names_its_code(monkeypatch):
	from processor.src.georef_check import references
	from processor.src.georef_check.providers import Provider

	body = '<ServiceExceptionReport><ServiceException code="LayerNotDefined">no layer</ServiceException></ServiceExceptionReport>'

	class Session:
		def get(self, url, params=None, timeout=None):
			return SimpleNamespace(status_code=200, headers={'content-type': 'text/xml;charset=UTF-8'}, text=body)

	wms = Provider('de-bw-dop20', 'de-bw-dop20', 'wms', 'https://wms.example', wms_layers='x')
	with pytest.raises(RuntimeError, match='render HTTP 200 text/xml;charset=UTF-8 LayerNotDefined'):
		references._render(GRID, wms, Session())


@pytest.mark.unit
def test_a_failed_wayback_year_leaves_the_other_years():
	import requests

	from processor.src.georef_check.references import WAYBACK_CONFIG, wayback_captures

	class Session:
		def get(self, url, params=None, timeout=None):
			if url == WAYBACK_CONFIG:
				catalog = {
					str(i): {'itemTitle': f'World Imagery (Wayback {year}-06-01)', 'metadataLayerUrl': name}
					for i, (name, year) in enumerate([('slow', 2016), ('fine', 2020)])
				}
				return SimpleNamespace(status_code=200, json=lambda: catalog)
			if url.startswith('slow'):
				raise requests.ReadTimeout()
			return SimpleNamespace(status_code=200, json=lambda: {'features': [{'attributes': {'SRC_DATE2': 1.5e12}}]})

	captures = {c['release']: c for c in wayback_captures(7.85, 47.99, 19, Session())}
	assert captures[0] == {'release': 0, 'capture_date': None, 'zoom': None, 'error': 'ReadTimeout'}
	assert captures[1]['capture_date'] is not None



@pytest.mark.unit
def test_an_unavailable_provider_leaves_the_references_incomplete_and_a_failed_one_does_not(monkeypatch):
	import requests

	from processor.src.georef_check import references
	from processor.src.georef_check.providers import Provider

	answers = {
		'fine': lambda: (np.random.default_rng(0).integers(0, 255, (4, 4, 3), dtype=np.uint8), 17),
		'broken': references.MissingTile,  # nothing here: the same every run
		'erroring': lambda: (_ for _ in ()).throw(RuntimeError('render HTTP 500 text/html')),
	}

	def render(grid, provider, session):
		answer = answers[provider.name]
		if isinstance(answer, type):
			raise answer('tile HTTP 404')
		return answer()

	monkeypatch.setattr(references, '_render', render)
	monkeypatch.setattr(references, 'wayback_captures', lambda lon, lat, zoom, session: [])

	def providers(*names):
		chosen = [Provider(n, n, 'xyz', f'https://tiles.example/{n}/{{z}}/{{x}}/{{y}}') for n in names]
		monkeypatch.setattr(references, 'applicable', lambda lon, lat: chosen)

	providers('fine', 'broken', 'erroring')
	refs, errors = references.fetch_references(GRID, (7.85, 47.99), None)
	assert [r.provider for r in refs] == ['fine']
	assert errors == {'broken': 'MissingTile: tile HTTP 404', 'erroring': 'RuntimeError: render HTTP 500 text/html'}

	for unavailable, error in (
		(lambda: (_ for _ in ()).throw(requests.ReadTimeout()), 'ReadTimeout'),
		(lambda: (_ for _ in ()).throw(references.Unavailable('tile HTTP 429')), 'Unavailable: tile HTTP 429'),
	):
		answers['slow'] = unavailable
		providers('fine', 'slow')
		with pytest.raises(references.ReferencesUnavailable) as raised:
			references.fetch_references(GRID, (7.85, 47.99), None)
		assert raised.value.errors == {'slow': error}


@pytest.mark.unit
def test_a_gateway_error_or_429_after_the_retry_makes_the_provider_unavailable():
	from processor.src.georef_check import references
	from processor.src.georef_check.providers import Provider

	class Session:
		def __init__(self, status):
			self.status = status

		def get(self, url, params=None, timeout=None):
			return SimpleNamespace(status_code=self.status, headers={'content-type': 'text/html'}, text='')

	wms = Provider('de-bw-dop20', 'de-bw-dop20', 'wms', 'https://wms.example', wms_layers='x')
	for status in (429, 503):
		with pytest.raises(references.Unavailable, match=f'render HTTP {status}'):
			references._render(GRID, wms, Session(status))
	with pytest.raises(RuntimeError, match='render HTTP 500') as raised:
		references._render(GRID, wms, Session(500))
	assert not isinstance(raised.value, references.Unavailable)


@pytest.mark.unit
def test_a_failed_wayback_year_or_catalog_leaves_the_references_incomplete(monkeypatch):
	from processor.src.georef_check import references

	monkeypatch.setattr(references, 'applicable', lambda lon, lat: [])
	monkeypatch.setattr(
		references,
		'wayback_captures',
		lambda lon, lat, zoom, session: [
			{'release': 1, 'capture_date': '2015-06-01', 'zoom': 18},
			{'release': 2, 'capture_date': None, 'zoom': None, 'error': 'ReadTimeout'},
		],
	)
	with pytest.raises(references.ReferencesUnavailable) as raised:
		references.fetch_references(GRID, (7.85, 47.99), None)
	assert raised.value.errors == {'wayback': '1 of 2 capture lookups failed: ReadTimeout'}

	def no_catalog(lon, lat, zoom, session):
		raise ValueError('not json')

	monkeypatch.setattr(references, 'wayback_captures', no_catalog)
	with pytest.raises(references.ReferencesUnavailable) as raised:
		references.fetch_references(GRID, (7.85, 47.99), None)
	assert raised.value.errors == {'wayback': 'catalog ValueError'}


@pytest.fixture
def stage_without_db(monkeypatch):
	"""process_georef_check with its database and storage calls recorded instead of made."""
	import processor.src.process_georef_check as stage

	calls = []
	monkeypatch.setattr(stage, 'login_verified', lambda *a: ('token', SimpleNamespace(id='processor')))
	monkeypatch.setattr(stage, 'login', lambda *a: 'token')
	monkeypatch.setattr(
		stage, '_fetch_inputs', lambda token, dataset_id: (SimpleNamespace(aquisition_year=None), None, None)
	)
	monkeypatch.setattr(stage, '_local_cog', lambda *a: 'cog.tif')
	monkeypatch.setattr(stage, 'update_status', lambda token, **kw: calls.append(('status', kw)))
	monkeypatch.setattr(stage, '_store', lambda token, task, row: calls.append(('store', row)))
	monkeypatch.setattr(
		stage, '_queue_retry', lambda token, task, version, not_before: calls.append(('retry', task.attempt + 1, not_before))
	)
	monkeypatch.setattr(stage, 'logger', SimpleNamespace(info=lambda *a: None, warning=lambda *a: None, error=lambda *a: None))

	def unavailable(*a):
		from processor.src.georef_check.references import ReferencesUnavailable

		raise ReferencesUnavailable({'wayback': 'catalog ReadTimeout'})

	monkeypatch.setattr('processor.src.georef_check.check.run_georef_check', unavailable)
	return stage, calls


@pytest.mark.unit
def test_an_incomplete_check_is_not_stored_but_queued_again_later(stage_without_db):
	from datetime import datetime, timezone

	stage, calls = stage_without_db
	task = SimpleNamespace(id=1, dataset_id=7, attempt=1)
	before = datetime.now(timezone.utc)

	stage.process_georef_check(V2, task, 'token', '/tmp')

	assert [c[0] for c in calls] == ['status', 'retry', 'status']
	_, attempt, not_before = calls[1]
	assert attempt == 2 and not_before - before >= stage.RETRY_DELAYS[1]
	assert calls[2][1] == {'dataset_id': 7, 'current_status': stage.StatusEnum.idle}  # not done


@pytest.mark.unit
def test_after_the_last_retry_the_check_is_stored_as_unavailable(stage_without_db):
	stage, calls = stage_without_db
	task = SimpleNamespace(id=1, dataset_id=7, attempt=len(stage.RETRY_DELAYS))

	stage.process_georef_check(V2, task, 'token', '/tmp')

	assert [c[0] for c in calls] == ['status', 'store', 'status']
	row = calls[1][1]
	assert (row['decision'], row['evidence_level'], row['reason']) == ('unavailable', 'unavailable', 'references_unavailable')
	assert (row['model_version'], row['rules_version']) == (V2.model_version, V2.rules_version)
	assert row['reference_errors'] == {'wayback': 'catalog ReadTimeout'}
	assert calls[2][1]['is_georef_check_done'] is True
