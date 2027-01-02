import pytest
from fastapi.testclient import TestClient
from shared.db import use_client, use_service_client
from shared.settings import settings
from shared.models import TaskTypeEnum, LicenseEnum, PlatformEnum, DatasetAccessEnum, StatusEnum

from api.src.server import app

client = TestClient(app)


# Import the test_dataset fixture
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


@pytest.fixture
def auth_headers(auth_token):
	return {'Authorization': f'Bearer {auth_token}'}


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
		json={'task_types': ['metadata'], 'priority': 5},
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
	"""Test that tasks are ordered correctly by priority"""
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
					'file_name': f'test_priority_db_{i}.zip',  # Required field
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


def test_owner_reads_positions_of_own_datasets_in_one_request(auth_token, test_user, test_user2):
	"""My Datasets (useQueuePositions.ts) joins the queue view to v2_datasets by owner through PostgREST.

	The join must follow the dataset's owner, not whoever queued the run, and give the same
	rows as asking for each dataset ID.
	"""
	dataset_ids = {}
	with use_service_client() as service:
		try:
			for name, owner, requester in [
				('own', test_user, test_user),
				('queued-by-someone-else', test_user, test_user2),
				('not-queued', test_user, None),
				('foreign', test_user2, test_user),
			]:
				dataset = {
					'user_id': owner,
					'file_name': f'{name}.tif',
					'license': LicenseEnum.cc_by.value,
					'platform': PlatformEnum.drone.value,
					'data_access': DatasetAccessEnum.public.value,
					'authors': ['test_author'],
				}
				dataset_ids[name] = service.table(settings.datasets_table).insert(dataset).execute().data[0]['id']
				if requester:
					service.table(settings.queue_table).insert(
						{'dataset_id': dataset_ids[name], 'user_id': requester, 'task_types': ['metadata'], 'priority': 1}
					).execute()

			with use_client(auth_token) as owner_client:
				by_owner = (
					owner_client.table(settings.queue_position_table)
					.select('dataset_id,current_position,v2_datasets!inner()')
					.eq('v2_datasets.user_id', test_user)
					.order('current_position')
					.execute()
				).data
				by_id = (
					owner_client.table(settings.queue_position_table)
					.select('dataset_id,current_position')
					.in_('dataset_id', [dataset_ids[name] for name in ('own', 'queued-by-someone-else', 'not-queued')])
					.order('current_position')
					.execute()
				).data
			assert by_owner == by_id
			assert [row['dataset_id'] for row in by_owner] == [dataset_ids['own'], dataset_ids['queued-by-someone-else']]
		finally:
			for dataset_id in dataset_ids.values():
				service.table(settings.datasets_table).delete().eq('id', dataset_id).execute()
