from pathlib import Path

from shapely.geometry import shape

from shared.db import login, login_verified, use_client
from shared.labels import read_model_preferences
from shared.logger import logger
from shared.logging import LogCategory, LogContext
from shared.models import LabelDataEnum, LabelSourceEnum, Ortho, QueueTask, StatusEnum
from shared.retry import retry_on_transient_error
from shared.settings import settings
from shared.status import update_status
from shared.tile_crops import audit_rpc, read_boxes

from .exceptions import AuthenticationError, DatasetError, ProcessingError
from .utils.local_ortho import ensure_local_ortho
from .utils.stored_inputs import stored_aoi, tile_rows

STORE_PART = 2000  # tiles per store_patch_quality_tiles call
LABEL_DATA = (LabelDataEnum.deadwood.value, LabelDataEnum.forest_cover.value)  # in head.LAYERS order


def process_patch_quality(task: QueueTask, token: str, temp_dir: Path):
	"""Give every CLIP tile a verdict for each prediction layer this classifier version has not
	scored yet (docs/patch-quality.md).

	Reads the standardized local ortho the embedding stage tiled (so the geotiff stage must run
	in the same queue entry), the dataset's CLIP tiles, its AOI and its active prediction labels.
	A dataset the embedding stage left without tiles has nothing to score and is done.
	Each unscored label is scored with the preferred model's label of the other layer as context.
	Each scoring's verdicts are stored, then switched to, which replaces an earlier scoring of
	the same label and version. Writes nothing else.
	"""
	import torch

	from .patch_quality_v1.model import PatchQualityModel, model_version
	from .patch_quality_v1.sweep import GridTile, score_tiles

	token, user = login_verified(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	if not user:
		raise AuthenticationError('Invalid token')

	def ctx(extra=None):
		return LogContext(
			category=LogCategory.PATCH_QUALITY, dataset_id=task.dataset_id, user_id=user.id, token=token, extra=extra
		)

	version = model_version()
	try:
		ortho, aoi, rows, labels, preferences, scored = _fetch_inputs(token, task.dataset_id, version)
	except Exception as e:
		logger.error('Failed to fetch patch quality inputs', ctx({'error': str(e)}))
		raise DatasetError(f'Error fetching dataset: {e}', dataset_id=task.dataset_id, task_id=task.id)
	# the embedding stage keeps no tile with more than 1% nodata, so a narrow ortho may have none
	scorings = plan_scorings(labels, preferences, scored) if rows else []
	update_status(
		token, dataset_id=task.dataset_id, current_status=StatusEnum.patch_quality, is_patch_quality_done=False
	)
	try:
		if scorings:
			local = ensure_local_ortho(
				local_path=Path(temp_dir) / ortho.ortho_file_name,
				ortho_file_name=ortho.ortho_file_name,
				token=token,
				dataset_id=task.dataset_id,
				log_context=ctx(),
			)
			tiles = [GridTile(pixel_window=_window(r)) for r in rows]
			model = PatchQualityModel()
			try:
				timings = score_tiles(str(local), tiles, shape(aoi) if aoi else None, scorings, polygons, model.probs)
				grid_epsg = timings.pop('grid_epsg')
				device = model.device
			finally:
				del model
				if torch.cuda.is_available():
					torch.cuda.empty_cache()
			token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
			for i, s in enumerate(scorings):
				store(token, {
					'dataset_id': task.dataset_id,
					'label_id': s.label_id,
					'context_label_id': s.context_label_id,
					'model_version': version,
					'ortho_sha256': ortho.sha256,
					'grid_epsg': grid_epsg,
					'tiles': len(tiles),
					'metadata': {'device': device, **timings},
				}, [t.row(i) for t in tiles])  # fmt: skip
			logger.info('Patch quality scored', ctx({**timings, 'labels': [s.label_id for s in scorings]}))
		elif not rows:
			logger.info('Patch quality: the dataset has no CLIP tiles, nothing to score', ctx())
		else:
			logger.info('Patch quality: every prediction label is scored with this version', ctx())
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.idle, is_patch_quality_done=True)
	except Exception as e:
		logger.error('Patch quality failed', ctx({'error': str(e)}))
		raise ProcessingError(str(e), task_type='patch_quality', task_id=task.id, dataset_id=task.dataset_id)


def plan_scorings(labels: list[dict], preferences: dict, scored: set[int]) -> list:
	"""The labels to score (those without a scoring of this version), each with its context:
	the preferred model's label of the other layer, as in training; without one, the same
	model's label of the other layer; else none. labels are the dataset's active prediction
	labels (id, label_data, model_config); preferences map LabelDataEnum to a model_config."""
	from .patch_quality_v1.sweep import Scoring

	def newest(layer: int, config) -> int | None:
		return max(
			(r['id'] for r in labels if r['label_data'] == LABEL_DATA[layer] and r['model_config'] == config),
			default=None,
		)

	scorings = []
	for r in sorted(labels, key=lambda r: r['id']):
		if r['id'] in scored or r['label_data'] not in LABEL_DATA:
			continue
		layer = LABEL_DATA.index(r['label_data'])
		other = 1 - layer
		context = newest(other, preferences[LabelDataEnum(LABEL_DATA[other])]) or newest(other, r['model_config'])
		scorings.append(Scoring(label_id=r['id'], layer=layer, context_label_id=context))
	return scorings


def store(token: str, scoring: dict, tiles: list[dict]) -> None:
	"""Store a scoring: open it, store its tiles in parts, then switch its label to it, which
	removes the label's earlier scoring of the same version. A failure before the switch leaves
	the earlier scoring current; the next start for the label removes the unfinished one."""
	scoring_id = _rpc(token, 'start_patch_quality', {'p_scoring': scoring})
	for i in range(0, len(tiles), STORE_PART):
		_rpc(token, 'store_patch_quality_tiles', {'p_scoring_id': scoring_id, 'p_tiles': tiles[i : i + STORE_PART]})
	_rpc(token, 'complete_patch_quality', {'p_scoring_id': scoring_id})


def polygons(label_id: int, boxes: list) -> list:
	"""Per WGS84 box the label's polygons cut to it (audit.prediction_quality_polygons), as
	shapely. A fresh login per call: a large ortho is scored for longer than a login lasts."""
	token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	with use_client(token) as client:
		found = read_boxes(audit_rpc(client), label_id, boxes)
	return [[shape(g) for g in cut] for cut in found]


def _window(row: dict) -> tuple[int, int, int, int]:
	return row['pixel_x0'], row['pixel_y0'], row['pixel_x1'], row['pixel_y1']


@retry_on_transient_error
def _fetch_inputs(token: str, dataset_id: int, version: str):
	"""Reads only, so a brief network or DNS failure is retried."""
	with use_client(token) as client:
		orthos = client.table(settings.orthos_table).select('*').eq('dataset_id', dataset_id).execute().data
		if not orthos:
			raise ValueError('dataset has no ortho')
		status = (
			client.table(settings.statuses_table)
			.select('is_embeddings_done')
			.eq('dataset_id', dataset_id)
			.execute()
			.data
		)
		if not (status and status[0]['is_embeddings_done']):
			raise ValueError('the embedding stage has not tiled the dataset yet')
		labels = (
			client.table(settings.labels_table)
			.select('id,label_data,model_config')
			.eq('dataset_id', dataset_id)
			.eq('label_source', LabelSourceEnum.model_prediction.value)
			.eq('is_active', True)
			.execute()
			.data
		)
		scored = (
			client.table('v2_patch_quality')
			.select('label_id')
			.eq('dataset_id', dataset_id)
			.eq('model_version', version)
			.eq('complete', True)
			.execute()
			.data
		)
		return (
			Ortho(**orthos[0]),
			stored_aoi(client, dataset_id),
			tile_rows(client, dataset_id),
			labels,
			read_model_preferences(client),
			{r['label_id'] for r in scored},
		)


@retry_on_transient_error
def _rpc(token: str, function: str, params: dict):
	"""A store call; each is safe to repeat (a start opens a fresh scoring, the tiles upsert,
	the switch is idempotent)."""
	with use_client(token) as client:
		return client.rpc(function, params).execute().data
