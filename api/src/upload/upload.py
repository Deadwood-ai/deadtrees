from typing import List, Optional

from fastapi import HTTPException

from shared.models import Dataset, LicenseEnum, PlatformEnum, DatasetAccessEnum
from shared.db import use_client
from shared.settings import settings
from shared.logger import logger

from ..access.privileges import user_is_core_team


def check_license_choice(license: Optional[LicenseEnum], data_access: DatasetAccessEnum, user_id: str) -> None:
	"""Only core-team members may upload without a license, and only as a private dataset.

	The database enforces the same rule (v2_datasets_unlicensed_stays_private and the insert
	policy); checking it here rejects the upload before any chunk is stored.
	"""
	if license is not None:
		return
	if not user_is_core_team(user_id):
		raise HTTPException(status_code=403, detail='Choose a license for this dataset')
	if data_access != DatasetAccessEnum.private:
		raise HTTPException(status_code=422, detail='A dataset without a license must be private')


def create_dataset_entry(
	user_id: str,
	file_name: str,
	license: Optional[LicenseEnum],
	platform: PlatformEnum,
	authors: List[str],
	project_id: Optional[str],
	aquisition_year: Optional[int],
	aquisition_month: Optional[int],
	aquisition_day: Optional[int],
	additional_information: Optional[str],
	data_access: DatasetAccessEnum,
	citation_doi: Optional[str],
	upload_fingerprint: str,
	token: str,
) -> Dataset:
	"""Create a new dataset entry in the database"""
	data = {
		'user_id': user_id,
		'file_name': file_name,
		'license': license,
		'platform': platform,
		'authors': authors,
		'project_id': project_id,
		'aquisition_year': aquisition_year,
		'aquisition_month': aquisition_month,
		'aquisition_day': aquisition_day,
		'additional_information': additional_information,
		'data_access': data_access,
		'citation_doi': citation_doi,
		'upload_fingerprint': upload_fingerprint,
	}

	dataset = Dataset(**data)

	with use_client(token) as client:
		try:
			send_data = {k: v for k, v in dataset.model_dump().items() if k != 'id' and v is not None}
			response = client.table(settings.datasets_table).insert(send_data).execute()
			return Dataset(**response.data[0])
		except Exception as e:
			logger.exception(f'Error creating dataset entry: {str(e)}', extra={'token': token})
			raise HTTPException(status_code=400, detail=f'Error creating dataset entry: {str(e)}')
