from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from shared.db import login, login_verified, use_client
from shared.logger import logger
from shared.logging import LogCategory, LogContext
from shared.models import Cog, Dataset, QueueTask, StatusEnum
from shared.retry import retry_on_transient_error
from shared.settings import settings
from shared.status import update_status

from .exceptions import AuthenticationError, DatasetError, ProcessingError
from .georef_check.references import ReferencesUnavailable
from .georef_check.versions import CheckVersion
from .utils.stored_inputs import local_cog as _local_cog
from .utils.stored_inputs import select_aoi

# When a reference provider is unavailable the check is not stored but queued again,
# after these waits; after the last one it is stored as unavailable.
RETRY_DELAYS = (timedelta(hours=1), timedelta(hours=6), timedelta(hours=24), timedelta(hours=24))


def process_georef_check(version: CheckVersion, task: QueueTask, token: str, temp_dir: Path):
	"""Measure the georeferencing offset for the audit's georeferencing check.

	Matches the dataset's COG (inside its AOI) against Esri World Imagery, its
	dated Wayback captures and any keyed provider, and stores the per-reference
	evidence and the Good/Poor/uncertain call in v2_georef_checks. The audit
	reads its georeferencing output from that row; this stage writes nothing else.
	Every version writes the same row, so the last check run replaces the earlier.

	A check is stored only when every provider answered. When one was unavailable
	(a timeout, a 429 or a gateway error), nothing is stored and the processor queues
	this stage again at the lowest priority, not before RETRY_DELAYS[attempt] has passed;
	the rest of the task carries on. When the retries are used up, the check is stored
	as unavailable with the failing providers; it never replaces an earlier check.
	"""
	import torch

	from .georef_check.check import run_georef_check

	token, user = login_verified(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	if not user:
		raise AuthenticationError('Invalid token')

	def ctx(extra=None):
		return LogContext(
			category=LogCategory.GEOREF, dataset_id=task.dataset_id, user_id=user.id, token=token, extra=extra
		)

	try:
		dataset, cog, aoi = _fetch_inputs(token, task.dataset_id)
	except Exception as e:
		logger.error('Failed to fetch georeferencing-check inputs', ctx({'error': str(e)}))
		raise DatasetError(f'Error fetching dataset: {e}', dataset_id=task.dataset_id, task_id=task.id)

	update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.georef_check, is_georef_check_done=False)
	try:
		cog_path = _local_cog(cog, Path(temp_dir), token, task.dataset_id, ctx())
		try:
			check = run_georef_check(version, str(cog_path), aoi, flight_date(dataset))
		except ReferencesUnavailable as e:
			token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
			if task.attempt < len(RETRY_DELAYS):
				not_before = datetime.now(timezone.utc) + RETRY_DELAYS[task.attempt]
				_queue_retry(token, task, version, not_before)
				logger.info(
					'Reference imagery unavailable; georeferencing check queued again',
					ctx({'unavailable': e.errors, 'attempt': task.attempt + 1, 'not_before': not_before.isoformat()}),
				)
				update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.idle)
				return
			_store(token, task, unavailable_row(task.dataset_id, version, e.errors))
			logger.warning('Reference imagery unavailable after every retry', ctx({'unavailable': e.errors}))
			update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.idle, is_georef_check_done=True)
			return
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		_store(token, task, check_row(task.dataset_id, check))
		a = check.assessment
		logger.info(
			'Georeferencing check completed',
			ctx(
				{
					'version': version.name,
					'decision': a.decision,
					'evidence_level': a.evidence_level,
					'p90_m': a.p90_m,
					'references': [e.provider for e in check.references],
					'reference_errors': check.reference_errors,
					'seconds': check.seconds,
				}
			),
		)
		if torch.cuda.is_available():
			torch.cuda.empty_cache()
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
		update_status(token, dataset_id=task.dataset_id, current_status=StatusEnum.idle, is_georef_check_done=True)
	except Exception as e:
		if torch.cuda.is_available():
			torch.cuda.empty_cache()
		logger.error('Georeferencing check failed', ctx({'error': str(e)}))
		raise ProcessingError(str(e), task_type='georef_check', task_id=task.id, dataset_id=task.dataset_id)


def flight_date(dataset: Dataset) -> date | None:
	"""The recorded flight date, mid-month or mid-year when less precise; it picks
	the Wayback capture closest in time."""
	if not dataset.aquisition_year:
		return None
	return date(
		dataset.aquisition_year,
		dataset.aquisition_month or 7,
		dataset.aquisition_day or (15 if dataset.aquisition_month else 1),
	)


@retry_on_transient_error
def _fetch_inputs(token: str, dataset_id: int):
	"""Reads only, so a brief network or DNS failure is retried."""
	with use_client(token) as client:
		dataset = Dataset(**client.table(settings.datasets_table).select('*').eq('id', dataset_id).execute().data[0])
		cogs = client.table(settings.cogs_table).select('*').eq('dataset_id', dataset_id).execute().data
		aois = (
			client.table(settings.aois_table)
			.select('geometry,is_whole_image,source,created_at')
			.eq('dataset_id', dataset_id)
			.execute()
			.data
		)
	if not cogs:
		raise ValueError('dataset has no COG; run the cog stage first')
	return dataset, Cog(**cogs[0]), select_aoi(aois)


def unavailable_row(dataset_id: int, version: CheckVersion, errors: dict) -> dict:
	"""A check that could not run because providers stayed unavailable through every retry."""
	return {
		'dataset_id': dataset_id,
		'model_version': version.model_version,
		'rules_version': version.rules_version,
		'decision': 'unavailable',
		'evidence_level': 'unavailable',
		'reason': 'references_unavailable',
		'reference_errors': errors,
		'updated_at': datetime.now(timezone.utc).isoformat(),
	}


def check_row(dataset_id: int, check) -> dict:
	a = check.assessment
	return {
		'dataset_id': dataset_id,
		'model_version': check.details['model_version'],
		'rules_version': check.details['rules_version'],
		'decision': a.decision,
		'evidence_level': a.evidence_level,
		'reason': a.reason,
		'p90_m': a.p90_m,
		'evidence_groups': a.groups,
		'support': a.support,
		'edge_support': a.edge_support,
		'used_aoi': check.used_aoi,
		'reference_evidence': [e.as_dict() for e in check.references],
		'reference_errors': check.reference_errors,
		'metadata': {**check.details, 'grid': check.grid, 'seconds': check.seconds},
		'updated_at': datetime.now(timezone.utc).isoformat(),
	}


@retry_on_transient_error
def _store(token: str, task: QueueTask, row: dict) -> None:
	"""Store the check, retrying a brief network or DNS failure (11908, 2535, 11101: DT-1636).

	A repeat is safe: store_georef_check upserts the dataset's one row on dataset_id.
	"""
	with use_client(token) as client:
		client.rpc('store_georef_check', {'p_check': row}).execute()


@retry_on_transient_error
def _queue_retry(token: str, task: QueueTask, version: CheckVersion, not_before: datetime) -> None:
	"""Queue this check again; a repeat is safe, a dataset has at most one waiting retry."""
	with use_client(token) as client:
		client.rpc(
			'queue_georef_retry',
			{
				'p_dataset_id': task.dataset_id,
				'p_task_type': version.name,
				'p_attempt': task.attempt + 1,
				'p_not_before': not_before.isoformat(),
			},
		).execute()
