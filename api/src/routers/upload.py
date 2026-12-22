from pathlib import Path
from typing import Annotated, Optional, List

import time
from fastapi import UploadFile, Depends, HTTPException, Form, APIRouter, Path as PathParam
from fastapi.security import OAuth2PasswordBearer

from shared.models import StatusEnum, LicenseEnum, PlatformEnum, DatasetAccessEnum
from shared.db import verify_token
from shared.hash import get_file_identifier
from shared.settings import settings
from shared.status import update_status
from shared.logging import LogCategory, LogContext, UnifiedLogger, SupabaseHandler
from shared.upload_duplicates import DuplicateUploadError, reject_duplicate_upload
from shared.upload_validation import UnprocessableUploadError, ensure_georeferenced_geotiff, ensure_processable_zip
from shared.zip_utils import (
	ensure_supported_zip_compression,
	UnsupportedZipCompressionError,
	InvalidZipArchiveError,
)

from ..upload.upload import check_license_choice, create_dataset_entry
from ..upload.abandoned_uploads import UPLOAD_ID_PATTERN, retention_days
from ..upload.chunk_session import MAX_CHUNK_BYTES, MAX_CHUNKS, UPLOAD_SESSIONS_DIR, locked_chunk_session, measure_chunk
from ..upload.upload_status import UploadStatus, list_unfinished_uploads, read_upload_status
from ..upload.geotiff_processor import process_geotiff_upload
from ..upload.raw_images_processor import process_raw_images_upload
from ..utils.file_utils import UploadType, detect_upload_type


router = APIRouter()

oauth2_scheme = OAuth2PasswordBearer(tokenUrl='token')

# Create logger instance
logger = UnifiedLogger(__name__)
# Add Supabase handler after initialization
logger.add_supabase_handler(SupabaseHandler())


UploadIdParam = Annotated[str, PathParam(pattern=UPLOAD_ID_PATTERN.pattern)]


def _authenticated_user_id(token: str) -> str:
	user = verify_token(token)
	if not user:
		raise HTTPException(status_code=401, detail='Invalid token')
	return str(user.id)


def _upload_dirs() -> list[Path]:
	return [settings.archive_path, settings.raw_images_path]


@router.get('/datasets/uploads', response_model=list[UploadStatus])
def list_my_unfinished_uploads(token: Annotated[str, Depends(oauth2_scheme)]):
	"""The caller's chunked uploads that can still be resumed, or that stopped while finishing."""
	return list_unfinished_uploads(
		settings.base_path / UPLOAD_SESSIONS_DIR,
		_authenticated_user_id(token),
		_upload_dirs(),
		max_age_seconds=retention_days() * 24 * 3600,
	)


@router.get('/datasets/uploads/{upload_id}', response_model=UploadStatus)
def get_upload_status(upload_id: UploadIdParam, token: Annotated[str, Depends(oauth2_scheme)]):
	"""Which chunks of one of the caller's uploads the server holds; see docs/playbooks/upload-retry-contract.md."""
	status = read_upload_status(
		settings.base_path / UPLOAD_SESSIONS_DIR, upload_id, _authenticated_user_id(token), _upload_dirs()
	)
	if status is None:
		raise HTTPException(status_code=404, detail='Upload not found')
	return status


@router.post('/datasets/chunk')
def upload_chunk(
	file: UploadFile,
	chunk_index: Annotated[int, Form(ge=0)],
	chunks_total: Annotated[int, Form(gt=0, le=MAX_CHUNKS)],
	upload_id: Annotated[str, Form(pattern=UPLOAD_ID_PATTERN.pattern)],
	token: Annotated[str, Depends(oauth2_scheme)],
	# Dataset required fields
	platform: Annotated[PlatformEnum, Form()],
	authors: Annotated[List[str], Form()],  # List of authors
	# Dataset optional fields
	# Left out only by core-team members uploading a private dataset (check_license_choice).
	license: Annotated[Optional[LicenseEnum], Form()] = None,
	project_id: Annotated[Optional[str], Form()] = None,
	aquisition_year: Annotated[Optional[int], Form()] = None,
	aquisition_month: Annotated[Optional[int], Form()] = None,
	aquisition_day: Annotated[Optional[int], Form()] = None,
	additional_information: Annotated[Optional[str], Form()] = None,
	data_access: Annotated[DatasetAccessEnum, Form()] = DatasetAccessEnum.public,
	citation_doi: Annotated[Optional[str], Form()] = None,
	upload_type: Annotated[Optional[UploadType], Form()] = None,
	# Opt-in override: accept a file that is already on the platform as a new dataset.
	allow_duplicate: Annotated[bool, Form()] = False,
	# Declared by clients that send chunks in parallel: chunk i holds bytes from i * chunk_size.
	chunk_size: Annotated[Optional[int], Form(gt=0, le=MAX_CHUNK_BYTES)] = None,
):
	"""Handle chunked upload of files (GeoTIFF or ZIP) with auto-detection and simplified processing"""
	user = verify_token(token)
	if not user:
		logger.error('Invalid token provided for upload', LogContext(category=LogCategory.AUTH, token=token))
		raise HTTPException(status_code=401, detail='Invalid token')
	check_license_choice(license, data_access, str(user.id))

	# Auto-detect upload type if not provided (backward compatibility)
	if upload_type is None:
		upload_type = detect_upload_type(file.filename)

	# Continue with upload processing for both types
	# Start upload timer
	t1 = time.time()

	if chunk_index >= chunks_total:
		raise HTTPException(status_code=422, detail='Chunk index must be less than chunks_total')

	upload_file_name = f'{upload_id}.tmp'
	# Write raw images directly to raw_images path, GeoTIFF to archive path
	if upload_type == UploadType.RAW_IMAGES_ZIP:
		upload_target_path = settings.raw_images_path / upload_file_name
	else:
		upload_target_path = settings.archive_path / upload_file_name

	# Log chunk upload start
	logger.info(
		f'Processing chunk {chunk_index + 1}/{chunks_total} for file {file.filename}',
		LogContext(
			category=LogCategory.UPLOAD,
			user_id=user.id,
			token=token,
			extra={'upload_id': upload_id, 'chunk_index': chunk_index, 'chunks_total': chunks_total},
		),
	)

	# Bind every request to the same immutable upload contract. Tokens may refresh.
	metadata = {
		'file_name': file.filename,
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
	}
	# Hash outside the session lock: parallel chunks of one upload only take turns to write.
	measured = measure_chunk(file.file)
	# This synchronous route runs in FastAPI's worker pool. The lock remains held
	# through all disk/DB work, including when the caller disconnects.
	with locked_chunk_session(
		settings.base_path / UPLOAD_SESSIONS_DIR,
		upload_id,
		upload_target_path,
		str(user.id),
		# The override joins the contract only when set, so uploads in flight across a deploy keep their hash.
		{
			'chunks_total': chunks_total,
			'upload_type': upload_type.value,
			**({'allow_duplicate': True} if allow_duplicate else {}),
			**({'chunk_size': chunk_size} if chunk_size else {}),
			**metadata,
		},
	) as session:
		response = session.accept(chunk_index, file.file, measured)
		if response is not None:
			return response
		session.begin_finalization(
			validate=lambda path: validate_assembled_upload(upload_type, path, token, allow_duplicate)
		)
		dataset = None
		try:
			# Calculate upload runtime
			t2 = time.time()
			upload_runtime = t2 - t1

			logger.info(
				f'Creating dataset entry for {file.filename}',
				LogContext(
					category=LogCategory.UPLOAD,
					user_id=user.id,
					token=token,
					extra={'upload_id': upload_id, 'file_name': file.filename},
				),
			)

			# Create dataset entry
			dataset = create_dataset_entry(
				user_id=user.id,
				token=token,
				upload_fingerprint=get_file_identifier(upload_target_path),
				**metadata,
			)

			# Route to simplified processing based on upload type
			if upload_type == UploadType.GEOTIFF:
				# Call simplified GeoTIFF processing
				dataset = process_geotiff_upload(dataset, upload_target_path, token)
				file_name = f'{dataset.id}_ortho.tif'
				target_path = settings.archive_path / file_name
			elif upload_type == UploadType.RAW_IMAGES_ZIP:
				# Call simplified ZIP processing
				dataset = process_raw_images_upload(dataset, upload_target_path, token)
				file_name = f'{dataset.id}.zip'  # Actual ZIP filename
				target_path = settings.raw_images_path / file_name  # Actual file location, not directory

			file_size = target_path.stat().st_size

			logger.info(
				f'Upload completed successfully for dataset {dataset.id}',
				LogContext(
					category=LogCategory.UPLOAD,
					user_id=user.id,
					dataset_id=dataset.id,
					token=token,
					extra={
						'file_size': file_size,
						'upload_time': upload_runtime,
						'file_name': file_name,
					},
				),
			)

			response = dataset.model_dump(mode='json')
			session.complete(response)
			return response

		except HTTPException:
			raise
		except Exception as e:
			logger.error(
				f'Error processing final chunk: {str(e)}',
				LogContext(
					category=LogCategory.UPLOAD,
					user_id=user.id,
					dataset_id=dataset.id if dataset else None,
					token=token,
					extra={'upload_id': upload_id, 'file_name': file.filename, 'error': str(e)},
				),
			)
			# Update status to indicate error
			if dataset:
				update_status(
					token=token,
					dataset_id=dataset.id,
					current_status=StatusEnum.uploading,
					has_error=True,
					error_message=str(e),
				)
			raise HTTPException(status_code=500, detail=str(e))


def validate_assembled_upload(upload_type: UploadType, path: Path, token: str, allow_duplicate: bool = False):
	"""Reject unusable or already uploaded bytes before finalization; must stay side-effect free.

	`allow_duplicate` is the caller's explicit override for a file that is already on the platform.
	"""
	try:
		if upload_type == UploadType.RAW_IMAGES_ZIP:
			ensure_supported_zip_compression(path)
			ensure_processable_zip(path)
		elif upload_type == UploadType.GEOTIFF:
			ensure_georeferenced_geotiff(path)
	except (UnsupportedZipCompressionError, InvalidZipArchiveError, UnprocessableUploadError) as e:
		raise HTTPException(status_code=400, detail=str(e))
	if allow_duplicate:
		return
	try:
		reject_duplicate_upload(path, token)
	except DuplicateUploadError as e:
		raise HTTPException(status_code=409, detail=e.detail)
