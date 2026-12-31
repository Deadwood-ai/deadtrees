import tempfile
import uuid
from functools import partial
from pathlib import Path, PurePosixPath

from shared.db import login, login_verified, use_client
from shared.logger import logger
from shared.logging import LogCategory, LogContext
from shared.models import QueueTask, StatusEnum
from shared.retry import retry_on_transient_error
from shared.settings import settings
from shared.status import update_status

from .exceptions import AuthenticationError, DatasetError, ProcessingError
from .utils.ssh import StorageConnection
from .utils.stored_inputs import ortho_sha256, read_stored_cog, stored_cog


def process_evaluation_gate(task: QueueTask, token: str, temp_dir: Path):
	"""Score the upload with the evaluation gate (docs/evaluation-gate.md).

	Cuts the gate's views from the stored COG, scores them and stores the score with every
	view's score in v2_evaluation_gates, replacing the previous row (store()). The audit's
	dataset evaluation reads its call from that row; this stage writes nothing else.
	"""
	import torch

	from .evaluation_gate_v1.gate import run_gate
	from .evaluation_gate_v1.model import GateModel

	token, user = login_verified(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	if not user:
		raise AuthenticationError('Invalid token')

	def ctx(extra=None):
		return LogContext(
			category=LogCategory.EVALUATION_GATE, dataset_id=task.dataset_id, user_id=user.id, token=token, extra=extra
		)

	try:
		cog, sha256 = _fetch_inputs(token, task.dataset_id)
	except Exception as e:
		logger.error('Failed to fetch evaluation gate inputs', ctx({'error': str(e)}))
		raise DatasetError(f'Error fetching dataset: {e}', dataset_id=task.dataset_id, task_id=task.id)

	update_status(
		token, dataset_id=task.dataset_id, current_status=StatusEnum.evaluation_gate, is_evaluation_gate_done=False
	)
	try:
		model = GateModel()
		try:
			with tempfile.TemporaryDirectory(prefix='evaluation-gate-', dir=temp_dir) as folder:
				result = read_stored_cog(
					partial(run_gate, model=model), cog, Path(folder), token, task.dataset_id, ctx()
				)
			version, thresholds = model.version, model.thresholds
		finally:
			del model  # the stage's reference to CLIP; a failure's traceback may still hold one
			if torch.cuda.is_available():
				torch.cuda.empty_cache()
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		row = gate_row(task.dataset_id, sha256, version, thresholds, result, new_image_folder(task.dataset_id))
		connection = StorageConnection()  # one session for the images and the cleanup
		try:
			store(connection, token, row, result)
		finally:
			connection.close()
		logger.info('Evaluation gate scored', ctx({'score': result.score, 'empty': result.empty, **result.metadata}))
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.idle, is_evaluation_gate_done=True)
	except Exception as e:
		logger.error('Evaluation gate failed', ctx({'error': str(e)}))
		raise ProcessingError(str(e), task_type='evaluation_gate', task_id=task.id, dataset_id=task.dataset_id)


def new_image_folder(dataset_id: int) -> str:
	"""A new folder for a dataset's gate images, relative to the storage server's data directory;
	under audit/, so the Audit Review's signed image links reach them. Each scoring gets its own,
	so the images a row points at are always the ones scored with it."""
	return f'audit/evaluation_gate/{dataset_id}/{uuid.uuid4().hex[:12]}'


def gate_row(dataset_id: int, sha256: str, model_version: str, thresholds: dict, result, folder: str) -> dict:
	"""The argument of store_evaluation_gate: one row of v2_evaluation_gates, its images in `folder`."""
	return {
		'dataset_id': dataset_id,
		'model_version': model_version,
		'ortho_sha256': sha256,
		'score': result.score,
		'thresholds': thresholds,
		'empty': result.empty,
		'overview_path': f'{folder}/overview.jpg',
		'views': [{**v, 'image': f'{folder}/{v["image"]}.jpg' if v['image'] else None} for v in result.views],
		'metadata': result.metadata,
	}


def store(connection: StorageConnection, token: str, row: dict, result, replace: bool = True) -> bool:
	"""Upload the row's images (result.overview and result.images: stem and JPEG bytes), store
	the row, then remove the images of the row it replaced, as the database reports them. With
	replace=False (an import) a dataset that has a row keeps it, and the new images are removed.
	A failure before the row is stored leaves the stored row and its images as they were.
	Returns whether the row was stored."""
	dataset_id = row['dataset_id']
	folder = str(PurePosixPath(row['overview_path']).parent)
	with tempfile.TemporaryDirectory(prefix='evaluation-gate-images-') as tmp:
		for stem, data in [('overview', result.overview), *((i.stem, i.data) for i in result.images)]:
			local = Path(tmp) / f'{stem}.jpg'
			local.write_bytes(data)
			connection.push(str(local), f'{settings.STORAGE_SERVER_DATA_PATH}/{folder}/{stem}.jpg', token, dataset_id)
	stored = _store(token, row, replace)
	if not stored['stored']:  # the dataset kept its row: these images belong to no row
		connection.remove_folder(f'{settings.STORAGE_SERVER_DATA_PATH}/{folder}', token, dataset_id)
		return False
	old = previous_folder(dataset_id, stored['replaced_overview_path'])
	if old and old != folder:
		connection.remove_folder(f'{settings.STORAGE_SERVER_DATA_PATH}/{old}', token, dataset_id)
	return True


def previous_folder(dataset_id: int, overview_path: str | None) -> str | None:
	"""The image folder of a stored row, when it is one of this dataset's gate folders."""
	if not overview_path:
		return None
	folder = PurePosixPath(overview_path).parent
	if folder.parent != PurePosixPath(f'audit/evaluation_gate/{dataset_id}') or folder.name in ('', '.', '..'):
		return None
	return str(folder)


@retry_on_transient_error
def _fetch_inputs(token: str, dataset_id: int):
	"""Reads only, so a brief network or DNS failure is retried."""
	with use_client(token) as client:
		return stored_cog(client, dataset_id), ortho_sha256(client, dataset_id)


@retry_on_transient_error
def _store(token: str, row: dict, replace: bool) -> dict:
	"""{stored, replaced_overview_path} of store_evaluation_gate. A repeat is safe: it upserts the
	dataset's one row on dataset_id (a repeat then reports this row's own folder as replaced,
	which store() leaves alone)."""
	with use_client(token) as client:
		return client.rpc('store_evaluation_gate', {'p_gate': row, 'p_replace': replace}).execute().data
