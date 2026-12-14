from datetime import datetime, timezone
from pathlib import Path

from shared.logger import logger
from shared.logging import LogContext, LogCategory
from shared.models import AOI, aoi_insert_payload
from shared.db import login, use_client
from shared.retry import retry_on_transient_error
from shared.settings import settings

from ..exceptions import ProcessingError
from ..utils.segmentation import polygons_to_multipolygon_geojson
from ..utils.geometry_validation import validate_and_fix_polygons
from .inference import AOIInference
from .versions import AoiModelVersion

PROJECT_ROOT = Path(__file__).parent.parent.parent.parent
ASSETS_DIR = PROJECT_ROOT / 'assets'


def predict_aoi(version: AoiModelVersion, dataset_id: int, file_path: Path, user_id: str, token: str):
	"""Generate and store an Area-of-Interest polygon for a dataset.

	Runs ``version`` of the SegFormer-B1 AOI model on the orthomosaic, cleans the predicted
	boundary into the AOI parts, and writes them to ``v2_aois`` as that version's AOI.

	It runs even where a person drew an AOI: every version's AOI is kept, a person's AOI
	stays the dataset's effective one (public.v2_dataset_aoi), and audit reviewers can
	pick any of them.
	"""
	try:
		log = lambda msg, **extra: logger.info(
			msg,
			LogContext(category=LogCategory.AOI, dataset_id=dataset_id, user_id=user_id, token=token, extra=extra),
		)

		log('Initializing AOI inference model')
		model = AOIInference(model_path=str(ASSETS_DIR / 'models' / version.checkpoint_name), version=version)

		log('Running AOI inference', file_path=str(file_path))
		polygons = model.inference(str(file_path), log=log)

		# Inference can run longer than the JWT lifetime (~1h), which would make
		# the subsequent AOI writes fail with PGRST303 'JWT expired'. Refresh the
		# token now that the long-running work is done and DB writes are imminent.
		token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)

		_save_aoi(
			version=version,
			polygons=polygons,
			dataset_id=dataset_id,
			user_id=user_id,
			token=token,
		)

	except Exception as e:
		logger.error(
			f'Error in predict_aoi: {str(e)}',
			LogContext(category=LogCategory.AOI, dataset_id=dataset_id, user_id=user_id, token=token),
		)
		raise ProcessingError(str(e), task_type='aoi_segmentation', dataset_id=dataset_id)


def _save_aoi(version: AoiModelVersion, polygons, dataset_id, user_id, token):
	log_ctx = LogContext(category=LogCategory.AOI, dataset_id=dataset_id, user_id=user_id, token=token)

	# Polygons are already in EPSG:4326 from inference; validate/repair geometry. No polygon
	# is a result too: the model found no usable area, which is stored as an empty AOI.
	polygons, _ = validate_and_fix_polygons(polygons, min_area=0.0, dataset_id=dataset_id, label_type='aoi')
	if not polygons:
		logger.info('The model found no usable area; storing an empty AOI', log_ctx)

	aoi_id = _store_prediction(
		dataset_id, predicted_aoi_row(version, dataset_id, user_id, polygons_to_multipolygon_geojson(polygons)), token
	)
	logger.info(f'Stored the {version.model_version} AOI {aoi_id}', log_ctx)


@retry_on_transient_error
def _store_prediction(dataset_id: int, row: dict, token: str) -> int:
	"""Store ``row`` as the dataset's AOI of this model version and return its id.

	A rerun updates the version's existing AOI in place, so a reviewer's pick or a
	correction that points at it stays valid. Other versions' AOIs and people's AOIs are
	never touched. A brief network or DNS failure is retried (DT-1632); a repeat after a
	lost response finds the row the earlier attempt wrote and updates it.
	"""
	changes = {'geometry': row['geometry'], 'notes': row['notes'], 'updated_at': datetime.now(timezone.utc).isoformat()}
	with use_client(token) as client:
		updated = (
			client.table(settings.aois_table)
			.update(changes)
			.eq('dataset_id', dataset_id)
			.eq('source', 'ml_prediction')
			.eq('model_version', row['model_version'])
			.execute()
		)
		if updated.data:
			return updated.data[0]['id']
		return client.table(settings.aois_table).insert(row).execute().data[0]['id']


def predicted_aoi_row(version: AoiModelVersion, dataset_id: int, user_id: str, geometry: dict) -> dict:
	"""The v2_aois row of a predicted AOI. The database trigger assigns source ml_prediction
	(the payload leaves provenance out, see aoi_insert_payload); the row names its model."""
	aoi = AOI(dataset_id=dataset_id, user_id=user_id, geometry=geometry, is_whole_image=False, notes=version.notes)
	return {**aoi_insert_payload(aoi), 'model_version': version.model_version}
