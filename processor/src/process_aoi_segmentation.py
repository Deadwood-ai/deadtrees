from pathlib import Path

from shared.db import use_client, login, login_verified
from shared.settings import settings
from shared.models import StatusEnum, Ortho, QueueTask
from shared.logger import logger
from shared.status import update_status
from shared.logging import LogContext, LogCategory
from shared.retry import retry_on_transient_error

from .utils.local_ortho import ensure_local_ortho
from .aoi_segmentation.predict_aoi import predict_aoi
from .aoi_segmentation.versions import AoiModelVersion
from .exceptions import AuthenticationError, DatasetError, ProcessingError


@retry_on_transient_error
def _fetch_ortho(dataset_id: int, token: str) -> Ortho:
	"""Read the dataset's ortho row; a read, so a brief network or DNS failure is retried."""
	with use_client(token) as client:
		response = client.table(settings.orthos_table).select('*').eq('dataset_id', dataset_id).execute()
	return Ortho(**response.data[0])


def process_aoi_segmentation(version: AoiModelVersion, task: QueueTask, token: str, temp_dir: Path):
	"""Generate an Area-of-Interest polygon for a dataset before it is audited.

	Mirrors the other segmentation stages: resolve the ortho, ensure it is
	available locally, run ``version`` of the SegFormer-B1 AOI model, and store the
	resulting polygon in ``v2_aois`` as that version's AOI.
	"""
	import torch

	token, user = login_verified(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	if not user:
		logger.error(
			'Invalid processor token',
			LogContext(category=LogCategory.AOI, dataset_id=task.dataset_id, user_id=task.user_id, token=token),
		)
		raise AuthenticationError('Invalid token')

	try:
		ortho = _fetch_ortho(task.dataset_id, token)
	except Exception as e:
		logger.error(
			'Failed to fetch ortho data',
			LogContext(
				category=LogCategory.AOI,
				dataset_id=task.dataset_id,
				user_id=user.id,
				token=token,
				extra={'error': str(e)},
			),
		)
		raise DatasetError(f'Error fetching dataset: {e}')

	update_status(
		token,
		dataset_id=ortho.dataset_id,
		current_status=StatusEnum.aoi_segmentation,
		is_aoi_done=False,
		is_aoi_required=True,
	)
	logger.info(
		'Starting AOI segmentation',
		LogContext(category=LogCategory.AOI, dataset_id=task.dataset_id, user_id=user.id, token=token),
	)

	file_path = Path(temp_dir) / ortho.ortho_file_name
	ensure_local_ortho(
		local_path=file_path,
		ortho_file_name=ortho.ortho_file_name,
		token=token,
		dataset_id=ortho.dataset_id,
		log_context=LogContext(
			category=LogCategory.AOI,
			dataset_id=task.dataset_id,
			user_id=user.id,
			token=token,
			extra={'file_path': str(file_path)},
		),
	)

	try:
		logger.info(
			'Running AOI prediction',
			LogContext(
				category=LogCategory.AOI,
				dataset_id=task.dataset_id,
				user_id=user.id,
				token=token,
				extra={'file_path': str(file_path)},
			),
		)
		predict_aoi(version, task.dataset_id, file_path, user.id, token)

		if torch.cuda.is_available():
			torch.cuda.empty_cache()

		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		update_status(
			token,
			dataset_id=ortho.dataset_id,
			current_status=StatusEnum.idle,
			is_aoi_done=True,
		)
		logger.info(
			'AOI segmentation completed successfully',
			LogContext(category=LogCategory.AOI, dataset_id=task.dataset_id, user_id=user.id, token=token),
		)

	except Exception as e:
		if torch.cuda.is_available():
			torch.cuda.empty_cache()
		logger.error(
			'AOI segmentation failed',
			LogContext(
				category=LogCategory.AOI,
				dataset_id=ortho.dataset_id,
				user_id=user.id,
				token=token,
				extra={'error': str(e)},
			),
		)
		raise ProcessingError(str(e), task_type='aoi_segmentation', task_id=task.id, dataset_id=ortho.dataset_id)
