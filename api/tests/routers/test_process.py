import pytest
from fastapi.testclient import TestClient

from api.src.server import app
from shared.db import use_client, use_service_client, login
from shared.settings import settings
from shared.models import LicenseEnum, PlatformEnum, DatasetAccessEnum, StatusEnum

client = TestClient(app)


@pytest.fixture(scope='function')
def test_dataset(auth_token, test_user):
	"""Create a temporary test dataset for process testing"""
	dataset_id = None

	try:
		# Create test dataset
		with use_client(auth_token) as supabaseClient:
			# Create dataset
			dataset_data = {
				'file_name': 'test-process.tif',
				'user_id': test_user,
				'license': LicenseEnum.cc_by,
				'platform': PlatformEnum.drone,
				'authors': ['Test Author'],
				'data_access': DatasetAccessEnum.public,
				'aquisition_year': 2024,
				'aquisition_month': 1,
				'aquisition_day': 1,
			}
			response = supabaseClient.table(settings.datasets_table).insert(dataset_data).execute()
			dataset_id = response.data[0]['id']

			# Create initial status entry
			status_data = {
				'dataset_id': dataset_id,
				'is_upload_done': True,  # Set to True so processing can begin
				'current_status': StatusEnum.idle,
			}
			supabaseClient.table(settings.statuses_table).insert(status_data).execute()

			yield dataset_id

	finally:
		# Ensure cleanup happens even if tests fail
		if dataset_id:
			with use_client(auth_token) as supabaseClient:
				# Delete from queue table first (this will cascade to queue_positions view)
				supabaseClient.table(settings.queue_table).delete().eq('dataset_id', dataset_id).execute()
				# Delete the status entry
				supabaseClient.table(settings.statuses_table).delete().eq('dataset_id', dataset_id).execute()
				# Delete the dataset
				supabaseClient.table(settings.datasets_table).delete().eq('id', dataset_id).execute()


def test_create_processing_task(test_dataset, auth_token):
	"""Test creating a new processing task for a dataset"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog', 'thumbnail']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200
	data = response.json()

	assert data['dataset_id'] == test_dataset
	assert 'geotiff' in data['task_types']
	assert 'cog' in data['task_types']
	assert 'thumbnail' in data['task_types']
	assert not data['is_processing']

	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert len(response.data) == 1
		assert response.data[0]['dataset_id'] == test_dataset
		assert 'geotiff' in response.data[0]['task_types']
		assert 'cog' in response.data[0]['task_types']
		assert 'thumbnail' in response.data[0]['task_types']

		status_response = (
			supabaseClient.table(settings.statuses_table)
			.select('is_aoi_required')
			.eq('dataset_id', test_dataset)
			.execute()
		)
		assert status_response.data[0]['is_aoi_required'] is False


def test_create_processing_task_marks_aoi_required(test_dataset, auth_token):
	"""AOI applicability is persisted so completion logic only waits for AOI when requested."""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog', 'thumbnail', 'aoi_v2']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200

	with use_client(auth_token) as supabaseClient:
		status_response = (
			supabaseClient.table(settings.statuses_table)
			.select('is_aoi_required')
			.eq('dataset_id', test_dataset)
			.execute()
		)
		assert status_response.data[0]['is_aoi_required'] is True


def test_create_processing_task_preserves_existing_aoi_requirement(test_dataset, auth_token):
	"""Partial reruns should not silently drop an outstanding AOI requirement."""
	with use_service_client() as service_client:
		service_client.table(settings.statuses_table).update({'is_aoi_required': True}).eq('dataset_id', test_dataset).execute()

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200

	with use_client(auth_token) as supabaseClient:
		status_response = (
			supabaseClient.table(settings.statuses_table)
			.select('is_aoi_required')
			.eq('dataset_id', test_dataset)
			.execute()
		)
		assert status_response.data[0]['is_aoi_required'] is True


def test_create_processing_task_tolerates_missing_status_row(auth_token, test_user):
	"""Datasets without a status row should continue to enqueue non-AOI tasks."""
	dataset_id = None
	try:
		with use_client(auth_token) as supabaseClient:
			response = supabaseClient.table(settings.datasets_table).insert({
				'file_name': 'missing-status-process.tif',
				'user_id': test_user,
				'license': LicenseEnum.cc_by,
				'platform': PlatformEnum.drone,
				'authors': ['Test Author'],
				'data_access': DatasetAccessEnum.public,
				'aquisition_year': 2024,
			}).execute()
			dataset_id = response.data[0]['id']

		response = client.put(
			f'/datasets/{dataset_id}/process',
			json={'task_types': ['metadata']},
			headers={'Authorization': f'Bearer {auth_token}'},
		)

		assert response.status_code == 200

		with use_client(auth_token) as supabaseClient:
			status_response = (
				supabaseClient.table(settings.statuses_table)
				.select('id')
				.eq('dataset_id', dataset_id)
				.execute()
			)
			assert status_response.data == []
	finally:
		if dataset_id:
			with use_client(auth_token) as supabaseClient:
				supabaseClient.table(settings.queue_table).delete().eq('dataset_id', dataset_id).execute()
				supabaseClient.table(settings.datasets_table).delete().eq('id', dataset_id).execute()


def test_create_processing_task_rejects_downstream_without_geotiff(test_dataset, auth_token):
	"""Downstream raster/model stages require geotiff in the same transient processing job."""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['thumbnail', 'deadwood_treecover_combined_v2']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 400
	detail = response.json()['detail']
	assert 'require geotiff in the same processing request' in detail
	assert 'thumbnail' in detail
	assert 'deadwood_treecover_combined_v2' in detail


def test_create_processing_task_unauthorized(test_dataset):
	"""Test process creation without authentication"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		params={'task_types': ['cog', 'thumbnail']},
		headers={},
	)
	assert response.status_code == 401


def test_create_processing_task_rejects_public_non_owner_without_mutating_status(test_dataset, test_user2):
	with use_service_client() as service_client:
		initial_status = {
			'current_status': 'idle',
			'has_error': True,
			'error_message': 'existing failure',
			'is_metadata_done': True,
			'is_aoi_required': False,
		}
		service_client.table(settings.statuses_table).update(initial_status).eq('dataset_id', test_dataset).execute()

	non_owner_token = login(settings.TEST_USER_EMAIL2, settings.TEST_USER_PASSWORD2, use_cached_session=False)
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata']},
		headers={'Authorization': f'Bearer {non_owner_token}'},
	)

	assert response.status_code == 403
	with use_service_client() as service_client:
		status = (
			service_client.table(settings.statuses_table)
			.select(','.join(initial_status))
			.eq('dataset_id', test_dataset)
			.single()
			.execute()
			.data
		)
		queue = service_client.table(settings.queue_table).select('id').eq('dataset_id', test_dataset).execute().data
	assert status == initial_status
	assert queue == []


def test_privileged_non_owner_rerun_adds_to_the_owners_task(test_dataset, auth_token, test_user, test_user2):
	"""A privileged rerun adds its stages to the owner's waiting task, not a second task."""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200

	with use_service_client() as service_client:
		service_client.table('privileged_users').insert({'user_id': test_user2, 'can_view_all_private': True}).execute()
	try:
		privileged_token = login(settings.TEST_USER_EMAIL2, settings.TEST_USER_PASSWORD2, use_cached_session=False)
		response = client.put(
			f'/datasets/{test_dataset}/process',
			json={'task_types': ['geotiff', 'cog']},
			headers={'Authorization': f'Bearer {privileged_token}'},
		)
	finally:
		with use_service_client() as service_client:
			service_client.table('privileged_users').delete().eq('user_id', test_user2).execute()

	assert response.status_code == 200
	with use_service_client() as service_client:
		queue = service_client.table(settings.queue_table).select('id,user_id,task_types').eq('dataset_id', test_dataset).execute().data
	assert queue == [{'id': response.json()['id'], 'user_id': test_user, 'task_types': ['geotiff', 'metadata', 'cog']}]


def test_create_processing_task_invalid_dataset(auth_token):
	"""Test process creation for non-existent dataset"""
	response = client.put(
		'/datasets/99999/process',
		json={'task_types': ['geotiff', 'cog', 'thumbnail']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 404


def test_create_processing_task_empty_types(test_dataset, auth_token):
	"""Test creating a task with empty task types list"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': []},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 400


def test_create_processing_task_accepts_legacy_task_type_aliases(test_dataset, auth_token):
	"""Legacy task names should continue to enqueue their v1 task equivalents."""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'deadwood', 'treecover']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200
	data = response.json()
	assert 'geotiff' in data['task_types']
	assert 'deadwood_v1' in data['task_types']
	assert 'treecover_v1' in data['task_types']

	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert response.data[0]['task_types'] == ['geotiff', 'deadwood_v1', 'treecover_v1']


# Priority tests added from test_process_priority.py
def test_process_default_priority(test_dataset, auth_token):
	"""Test that process request uses default priority (2) when none specified"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		headers={'Authorization': f'Bearer {auth_token}'},
		json={'task_types': ['metadata']},
	)
	assert response.status_code == 200
	data = response.json()
	assert data['priority'] == 2


def test_process_custom_priority(test_dataset, auth_token):
	"""Test that process request accepts custom priority"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		headers={'Authorization': f'Bearer {auth_token}'},
		json={'task_types': ['metadata'], 'priority': 5},  # Higher priority (5)
	)
	assert response.status_code == 200
	data = response.json()
	assert data['priority'] == 5


def test_process_priority_schema_documents_descending_priority():
	"""OpenAPI docs should match v2_queue_positions priority DESC ordering."""
	schema = app.openapi()
	priority_schema = schema['components']['schemas']['ProcessRequest']['properties']['priority']

	assert priority_schema['description'] == 'Task priority (5=highest, 1=lowest)'


def test_process_invalid_priority(test_dataset, auth_token):
	"""Test that process request rejects invalid priority values"""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		headers={'Authorization': f'Bearer {auth_token}'},
		json={
			'task_types': ['metadata'],
			'priority': 0,  # Invalid priority
		},
	)
	assert response.status_code == 422  # Validation error


def test_priority_queue_order(auth_token, test_user):
	"""Test that tasks are ordered correctly by priority (higher numbers = higher priority)"""
	# Create three datasets with different priorities
	# Note: Each dataset can only have one queue entry, so we need 3 separate datasets
	priorities = [2, 5, 1]  # Default, Highest, Lowest
	task_ids = []
	dataset_ids = []

	try:
		# Create 3 test datasets
		with use_client(auth_token) as supabaseClient:
			for i, priority in enumerate(priorities):
				# Create test dataset
				dataset_data = {
					'user_id': test_user,
					'license': LicenseEnum.cc_by.value,
					'platform': PlatformEnum.drone.value,
					'data_access': DatasetAccessEnum.public.value,
					'authors': ['test_author'],
					'file_name': f'test_priority_{i}.zip',  # Required field
				}
				dataset_response = supabaseClient.table(settings.datasets_table).insert(dataset_data).execute()
				dataset_id = dataset_response.data[0]['id']
				dataset_ids.append(dataset_id)

				# Create status entry
				status_data = {'dataset_id': dataset_id}
				supabaseClient.table(settings.statuses_table).insert(status_data).execute()

				# Create queue task with specific priority
				response = client.put(
					f'/datasets/{dataset_id}/process',
					headers={'Authorization': f'Bearer {auth_token}'},
					json={'task_types': ['metadata'], 'priority': priority},
				)
				assert response.status_code == 200
				task_ids.append(response.json()['id'])

		# Check queue positions across all datasets
		with use_client(auth_token) as clientNew:
			# Order by priority DESC to match the database view's ordering
			# Filter by our test dataset IDs
			response = (
				clientNew.table(settings.queue_position_table)
				.select('*')
				.in_('dataset_id', dataset_ids)
				.order('priority', desc=True)
				.execute()
			)
			tasks = response.data

			# Verify order matches priority DESC ordering from the view
			assert len(tasks) == 3
			assert tasks[0]['priority'] == 5  # Highest priority (5) comes first
			assert tasks[1]['priority'] == 2  # Default priority (2) in middle
			assert tasks[2]['priority'] == 1  # Lowest priority (1) comes last

	finally:
		# Cleanup datasets (cascade deletes queue items and status entries)
		with use_client(auth_token) as supabaseClient:
			for dataset_id in dataset_ids:
				supabaseClient.table(settings.datasets_table).delete().eq('id', dataset_id).execute()


def test_rerun_adds_to_the_waiting_queue_item(test_dataset, auth_token):
	"""A rerun of a dataset with a waiting task adds its stages to that task: nothing waiting is lost."""
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog', 'thumbnail'], 'priority': 2},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200
	first_task_id = response.json()['id']

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata'], 'priority': 1},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200
	assert response.json()['id'] == first_task_id

	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert len(response.data) == 1
		assert response.data[0]['id'] == first_task_id
		assert response.data[0]['task_types'] == ['geotiff', 'metadata', 'cog', 'thumbnail']
		assert response.data[0]['priority'] == 2


def test_rerun_blocks_active_processing(test_dataset, auth_token, test_user):
	"""Test that rerunning a dataset that's actively processing returns 409 Conflict"""
	# Instead of creating via API then updating, directly insert a queue item with is_processing=True
	# This simulates what the processor does when it picks up a task
	processor_token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	task_id = None
	with use_client(auth_token) as supabaseClient:
		task_data = {
			'dataset_id': test_dataset,
			'user_id': test_user,
			'task_types': ['geotiff', 'cog', 'thumbnail'],
			'priority': 2,
			'is_processing': True,  # Already being processed
		}
		response = supabaseClient.table(settings.queue_table).insert(task_data).execute()
		task_id = response.data[0]['id']

	# Try to rerun while processing (should fail with 409)
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 409
	assert 'currently being processed' in response.json()['detail']
	assert 'stop the active processing container' in response.json()['detail'].lower()

	# Verify old task is still there and unchanged
	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert len(response.data) == 1
		assert response.data[0]['id'] == task_id
		assert response.data[0]['is_processing'] is True


def test_rerun_succeeds_after_failed_processing(test_dataset, auth_token):
	"""Test that a dataset can be successfully rerun after failed processing"""
	# Create initial task
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200
	first_task_id = response.json()['id']

	# Simulate failed processing: task exists but is_processing=False (simulating completion/failure)
	with use_service_client() as supabaseClient:
		# Update status to indicate error
		supabaseClient.table(settings.statuses_table).update(
			{
				'has_error': True,
				'error_message': 'Simulated processing failure',
				'current_status': StatusEnum.idle,
				'is_ortho_done': True,
				'is_cog_done': True,
				'is_thumbnail_done': True,
				'is_metadata_done': True,
			}
		).eq('dataset_id', test_dataset).execute()

	# Rerun should succeed; the waiting task gains the stages
	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog', 'thumbnail', 'metadata'], 'priority': 1},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200
	second_task_id = response.json()['id']
	assert second_task_id == first_task_id

	# Verify new task is in queue with correct task types
	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert len(response.data) == 1
		assert response.data[0]['id'] == second_task_id
		assert 'geotiff' in response.data[0]['task_types']
		assert 'cog' in response.data[0]['task_types']
		assert 'thumbnail' in response.data[0]['task_types']
		assert 'metadata' in response.data[0]['task_types']
		assert response.data[0]['priority'] == 2  # the waiting task's higher priority
		assert response.data[0]['is_processing'] is False

		status_response = supabaseClient.table(settings.statuses_table).select('*').eq('dataset_id', test_dataset).execute()
		status = status_response.data[0]
		assert status['has_error'] is False
		assert status['error_message'] is None
		assert status['current_status'] == StatusEnum.idle
		assert status['is_ortho_done'] is False
		assert status['is_cog_done'] is False
		assert status['is_thumbnail_done'] is False
		assert status['is_metadata_done'] is False


def test_rerun_combined_task_resets_only_combined_prediction_flag(test_dataset, auth_token):
	"""Rerunning the combined model should not reset legacy model completion flags."""
	with use_service_client() as supabaseClient:
		supabaseClient.table(settings.statuses_table).update(
			{
				'has_error': True,
				'error_message': 'Simulated combined processing failure',
				'current_status': StatusEnum.idle,
				'is_ortho_done': True,
				'is_deadwood_done': True,
				'is_forest_cover_done': True,
				'is_combined_model_done': True,
			}
		).eq('dataset_id', test_dataset).execute()

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'deadwood_treecover_combined_v2']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200

	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.statuses_table).select('*').eq('dataset_id', test_dataset).execute()
		status = response.data[0]
		assert status['has_error'] is False
		assert status['error_message'] is None
		assert status['is_ortho_done'] is False
		assert status['is_deadwood_done'] is True
		assert status['is_forest_cover_done'] is True
		assert status['is_combined_model_done'] is False


def test_rerun_folds_duplicate_queue_items_into_one(test_dataset, auth_token, test_user):
	"""Duplicate waiting tasks of a dataset are folded into the oldest with the rerun's stages."""
	task_ids = []
	with use_client(auth_token) as supabaseClient:
		for _ in range(3):
			task_data = {
				'dataset_id': test_dataset,
				'user_id': test_user,
				'task_types': ['geotiff', 'cog'],
				'priority': 2,
				'is_processing': False,
			}
			response = supabaseClient.table(settings.queue_table).insert(task_data).execute()
			task_ids.append(response.data[0]['id'])

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['metadata']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 200
	assert response.json()['id'] == min(task_ids)

	with use_client(auth_token) as supabaseClient:
		response = supabaseClient.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute()
		assert [(r['id'], r['task_types']) for r in response.data] == [(min(task_ids), ['geotiff', 'metadata', 'cog'])]


def test_rerun_of_a_failed_dataset_must_redo_the_failed_stage(test_dataset, auth_token):
	"""An audit backfill cannot clear a real failure: the API answers 409 and changes nothing."""
	with use_service_client() as supabaseClient:
		supabaseClient.table(settings.statuses_table).update(
			{'has_error': True, 'error_message': 'cog processing failed: x', 'error_stage': 'cog'}
		).eq('dataset_id', test_dataset).execute()

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'patch_quality_v1'], 'priority': 1},
		headers={'Authorization': f'Bearer {auth_token}'},
	)
	assert response.status_code == 409
	assert 'cog_processing' in response.json()['detail']

	with use_service_client() as supabaseClient:
		status = supabaseClient.table(settings.statuses_table).select('has_error').eq('dataset_id', test_dataset).execute()
		queue = supabaseClient.table(settings.queue_table).select('id').eq('dataset_id', test_dataset).execute()
	assert status.data[0]['has_error'] is True and queue.data == []


def test_lost_requeue_response_returns_the_task_a_worker_already_claimed(test_dataset, auth_token, monkeypatch):
	"""A committed requeue whose response is lost must not turn into a 409 once a worker claims it."""
	from contextlib import contextmanager

	import api.src.routers.process as process_router

	real_use_client = process_router.use_client
	rpc_calls = []

	class _LostResponse:
		def __init__(self, request):
			self._request = request

		def execute(self):
			rpc_calls.append(1)
			committed = self._request.execute()
			with use_service_client() as service:
				service.table(settings.queue_table).update(
					{'claimed_by': 'test-worker', 'is_processing': True}
				).eq('id', committed.data['id']).execute()
			raise Exception('Server disconnected without sending a response')

	class _LossyClient:
		def __init__(self, client):
			self._client = client

		def rpc(self, *args, **kwargs):
			return _LostResponse(self._client.rpc(*args, **kwargs))

		def __getattr__(self, name):
			return getattr(self._client, name)

	@contextmanager
	def lossy_use_client(token):
		with real_use_client(token) as supabase_client:
			yield _LossyClient(supabase_client)

	monkeypatch.setattr(process_router, 'use_client', lossy_use_client)
	monkeypatch.setattr('shared.retry.time.sleep', lambda _delay: None)

	response = client.put(
		f'/datasets/{test_dataset}/process',
		json={'task_types': ['geotiff', 'cog']},
		headers={'Authorization': f'Bearer {auth_token}'},
	)

	assert response.status_code == 200, response.text
	assert len(rpc_calls) == 1
	with use_service_client() as service:
		rows = service.table(settings.queue_table).select('*').eq('dataset_id', test_dataset).execute().data
	assert len(rows) == 1
	assert response.json()['id'] == rows[0]['id']
	assert rows[0]['claimed_by'] == 'test-worker'
