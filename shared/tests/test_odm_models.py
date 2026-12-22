import pytest
from datetime import datetime
from typing import Dict, Any

from shared.models import (
	DEFAULT_MODEL_PREFERENCES,
	DEADWOOD_V1_MODEL_CONFIG,
	Label,
	LabelDataEnum,
	LabelPayloadData,
	LabelSourceEnum,
	LabelTypeEnum,
	QueueTask,
	RawImages,
	TREECOVER_V1_MODEL_CONFIG,
	TaskTypeEnum,
	StatusEnum,
	Status,
)


# ============================================================================
# TaskType Enum Tests
# ============================================================================


def test_odm_processing_in_enum():
	"""Test that odm_processing is included in TaskTypeEnum"""
	assert TaskTypeEnum.odm_processing == 'odm_processing'
	assert 'odm_processing' in [task.value for task in TaskTypeEnum]


def test_all_expected_task_types_present():
	"""Test that all expected task types are present"""
	expected_values = {
		'cog',
		'thumbnail',
		'deadwood_v1',
		'treecover_v1',
		'deadwood_treecover_combined_v2',
		'geotiff',
		'metadata',
		'odm_processing',
	}
	actual_values = {task.value for task in TaskTypeEnum}
	assert expected_values.issubset(actual_values)


def test_legacy_task_type_aliases_normalize_to_v1_tasks():
	assert TaskTypeEnum('deadwood') == TaskTypeEnum.deadwood_v1
	assert TaskTypeEnum('treecover') == TaskTypeEnum.treecover_v1
	assert TaskTypeEnum.from_string('deadwood') == TaskTypeEnum.deadwood_v1
	assert TaskTypeEnum.from_string('treecover') == TaskTypeEnum.treecover_v1


def test_each_aoi_model_version_runs_as_named():
	"""A queued model version runs as that version; it is never a former name of another (DT-1680)."""
	assert TaskTypeEnum('aoi_v1') == TaskTypeEnum.aoi_v1 != TaskTypeEnum.aoi_v2
	assert QueueTask(
		id=1,
		dataset_id=1,
		user_id='u',
		task_types=['geotiff', 'aoi_v1'],
		priority=2,
		is_processing=False,
		current_position=1,
		estimated_time=0.0,
	).task_types == [TaskTypeEnum.geotiff, TaskTypeEnum.aoi_v1]


def test_label_model_config_input_alias_deserializes_to_model_metadata():
	model_config = {'module': 'deadwood_treecover_combined_v2', 'checkpoint_name': 'test.safetensors'}
	label = Label(
		id=1,
		dataset_id=2,
		user_id='user-id',
		label_source=LabelSourceEnum.model_prediction,
		label_type=LabelTypeEnum.segmentation,
		label_data=LabelDataEnum.deadwood,
		model_config=model_config,
	)

	assert label.model_metadata == model_config
	assert label.model_dump(by_alias=True)['model_config'] == model_config


def test_label_payload_model_config_input_alias_deserializes_to_model_metadata():
	model_config = {'module': 'deadwood_treecover_combined_v2', 'checkpoint_name': 'test.safetensors'}
	payload = LabelPayloadData(
		dataset_id=2,
		label_source=LabelSourceEnum.model_prediction,
		label_type=LabelTypeEnum.segmentation,
		label_data=LabelDataEnum.deadwood,
		model_config=model_config,
		geometry={
			'type': 'MultiPolygon',
			'coordinates': [[[[0, 0], [0, 1], [1, 1], [0, 0]]]],
		},
	)

	assert payload.model_metadata == model_config
	assert payload.model_dump(by_alias=True)['model_config'] == model_config


def test_default_model_preferences_use_legacy_model_for_both_label_types():
	assert DEFAULT_MODEL_PREFERENCES[LabelDataEnum.deadwood] == DEADWOOD_V1_MODEL_CONFIG
	assert DEFAULT_MODEL_PREFERENCES[LabelDataEnum.forest_cover] == TREECOVER_V1_MODEL_CONFIG


# ============================================================================
# Status Enum Tests
# ============================================================================


def test_odm_processing_in_status_enum():
	"""Test that odm_processing is included in StatusEnum"""
	assert StatusEnum.odm_processing == 'odm_processing'
	assert 'odm_processing' in [status.value for status in StatusEnum]


def test_all_expected_status_values_present():
	"""Test that core status values are present"""
	expected_values = {
		'idle',
		'uploading',
		'ortho_processing',
		'cog_processing',
		'metadata_processing',
		'odm_processing',
		'thumbnail_processing',
		'deadwood_treecover_combined_segmentation',
	}
	actual_values = {status.value for status in StatusEnum}
	assert expected_values.issubset(actual_values)


# ============================================================================
# Status Model Tests
# ============================================================================


def test_status_model_has_is_odm_done_field():
	"""Test that Status model includes is_odm_done field with correct default"""
	status = Status(dataset_id=1)
	assert hasattr(status, 'is_odm_done')
	assert status.is_odm_done is False
	assert isinstance(status.is_odm_done, bool)


def test_status_model_is_odm_done_serialization():
	"""Test that is_odm_done field serializes correctly"""
	status = Status(dataset_id=1, is_odm_done=True)
	status_dict = status.model_dump()
	assert 'is_odm_done' in status_dict
	assert status_dict['is_odm_done'] is True


def test_status_model_is_combined_model_done_serialization():
	"""Test that the dedicated combined-model flag serializes correctly."""
	status = Status(dataset_id=1, is_combined_model_done=True)
	status_dict = status.model_dump()
	assert 'is_combined_model_done' in status_dict
	assert status_dict['is_combined_model_done'] is True


def test_status_model_all_odm_flags():
	"""Test that Status model has all expected completion flags"""
	status = Status(dataset_id=1)
	expected_flags = [
		'is_upload_done',
		'is_ortho_done',
		'is_cog_done',
		'is_thumbnail_done',
		'is_deadwood_done',
		'is_forest_cover_done',
		'is_combined_model_done',
		'is_metadata_done',
		'is_odm_done',
	]
	for flag in expected_flags:
		assert hasattr(status, flag)
		assert isinstance(getattr(status, flag), bool)


# ============================================================================
# RawImages Model Tests
# ============================================================================


def test_raw_images_model_basic_validation():
	"""Test RawImages model with minimal required fields"""
	raw_images = RawImages(
		dataset_id=1, raw_image_count=10, raw_image_size_mb=150, raw_images_path='raw_images/1/images/'
	)
	assert raw_images.dataset_id == 1
	assert raw_images.raw_image_count == 10
	assert raw_images.raw_image_size_mb == 150
	assert raw_images.raw_images_path == 'raw_images/1/images/'
	assert raw_images.has_rtk_data is False
	assert raw_images.rtk_file_count == 0
	assert raw_images.version == 1


def test_raw_images_model_with_rtk_data():
	"""Test RawImages model with RTK data"""
	camera_metadata = {'camera_model': 'DJI Mavic 3', 'focal_length': 24}
	raw_images = RawImages(
		dataset_id=2,
		raw_image_count=25,
		raw_image_size_mb=300,
		raw_images_path='raw_images/2/images/',
		camera_metadata=camera_metadata,
		has_rtk_data=True,
		rtk_precision_cm=2.5,
		rtk_quality_indicator=8,
		rtk_file_count=3,
	)
	assert raw_images.has_rtk_data is True
	assert raw_images.rtk_precision_cm == 2.5
	assert raw_images.rtk_quality_indicator == 8
	assert raw_images.rtk_file_count == 3
	assert raw_images.camera_metadata == camera_metadata


def test_raw_images_model_serialization():
	"""Test RawImages model serialization includes all fields"""
	raw_images = RawImages(
		dataset_id=3,
		raw_image_count=5,
		raw_image_size_mb=75,
		raw_images_path='raw_images/3/images/',
		has_rtk_data=True,
		rtk_precision_cm=1.2,
	)

	serialized = raw_images.model_dump()
	required_fields = [
		'dataset_id',
		'raw_image_count',
		'raw_image_size_mb',
		'raw_images_path',
		'camera_metadata',
		'has_rtk_data',
		'rtk_precision_cm',
		'rtk_quality_indicator',
		'rtk_file_count',
		'version',
		'created_at',
	]

	for field in required_fields:
		assert field in serialized


def test_raw_images_model_datetime_serialization():
	"""Test RawImages model datetime serialization"""
	test_datetime = datetime(2024, 1, 15, 10, 30, 0)
	raw_images = RawImages(
		dataset_id=4,
		raw_image_count=8,
		raw_image_size_mb=120,
		raw_images_path='raw_images/4/images/',
		created_at=test_datetime,
	)

	serialized = raw_images.model_dump()
	assert serialized['created_at'] == test_datetime.isoformat()


def test_raw_images_model_optional_fields():
	"""Test RawImages model handles optional fields correctly"""
	raw_images = RawImages(
		dataset_id=5, raw_image_count=12, raw_image_size_mb=200, raw_images_path='raw_images/5/images/'
	)

	# Test that optional fields have correct default values
	assert raw_images.camera_metadata is None
	assert raw_images.rtk_precision_cm is None
	assert raw_images.rtk_quality_indicator is None
	assert raw_images.created_at is None

	# Test that optional fields can be set
	raw_images.camera_metadata = {'test': 'data'}
	raw_images.rtk_precision_cm = 0.5
	assert raw_images.camera_metadata == {'test': 'data'}
	assert raw_images.rtk_precision_cm == 0.5
