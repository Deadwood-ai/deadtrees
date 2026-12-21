"""Core-team members may upload private datasets without a license; nobody else may.

An unlicensed dataset stays private until a license is set by a direct database write.
"""

import pytest
from postgrest.exceptions import APIError

from shared.db import use_client, use_service_client
from shared.settings import settings


@pytest.fixture(scope='module')
def core_team(access_accounts):
	"""The 'admin' access account, given the core-team (can_audit) privilege."""
	account = access_accounts['admin']
	with use_service_client() as client:
		client.table('privileged_users').insert({'user_id': account['id'], 'can_audit': True}).execute()
	yield account
	with use_service_client() as client:
		client.table('privileged_users').delete().eq('user_id', account['id']).execute()


def _insert(token: str, user_id: str, data_access: str, license: str | None) -> dict:
	row = {
		'user_id': user_id,
		'file_name': 'optional-license.tif',
		'platform': 'drone',
		'authors': ['Optional License Test'],
		'data_access': data_access,
	}
	if license is not None:
		row['license'] = license
	with use_client(token) as client:
		return client.table(settings.datasets_table).insert(row).execute().data[0]


def _unlicensed_private(core_team) -> int:
	return _insert(core_team['token'], core_team['id'], 'private', None)['id']


def test_core_team_creates_private_datasets_without_a_license(core_team):
	assert _insert(core_team['token'], core_team['id'], 'private', None)['license'] is None


@pytest.mark.parametrize('data_access', ['public', 'viewonly'])
def test_core_team_cannot_create_visible_datasets_without_a_license(core_team, data_access):
	with pytest.raises(APIError, match='v2_datasets_unlicensed_stays_private'):
		_insert(core_team['token'], core_team['id'], data_access, None)


@pytest.mark.parametrize('data_access', ['private', 'public', 'viewonly'])
def test_others_always_need_a_license(access_accounts, data_access):
	owner = access_accounts['owner']
	with pytest.raises(APIError, match='row-level security'):
		_insert(owner['token'], owner['id'], data_access, None)
	assert _insert(owner['token'], owner['id'], data_access, 'CC BY')['license'] == 'CC BY'


@pytest.mark.parametrize('data_access', ['public', 'viewonly'])
def test_unlicensed_datasets_stay_private(core_team, data_access):
	dataset_id = _unlicensed_private(core_team)
	with use_client(core_team['token']) as client:
		with pytest.raises(APIError, match='without a license stays private'):
			client.rpc('set_dataset_visibility', {'p_dataset_id': dataset_id, 'p_data_access': data_access}).execute()
		row = client.table(settings.datasets_table).select('data_access').eq('id', dataset_id).single().execute().data
	assert row['data_access'] == 'private'
	# The service role bypasses RLS and functions, but not the check constraint.
	with use_service_client() as client:
		with pytest.raises(APIError, match='v2_datasets_unlicensed_stays_private'):
			client.table(settings.datasets_table).update({'data_access': data_access}).eq('id', dataset_id).execute()


def test_owners_cannot_change_a_license(core_team, access_accounts):
	unlicensed = _unlicensed_private(core_team)
	with use_client(core_team['token']) as client:
		with pytest.raises(APIError, match='license cannot be changed'):
			client.table(settings.datasets_table).update({'license': 'CC BY'}).eq('id', unlicensed).execute()
	owner = access_accounts['owner']
	licensed = _insert(owner['token'], owner['id'], 'private', 'CC BY')['id']
	with use_client(owner['token']) as client:
		for license in [None, 'MIT']:
			with pytest.raises(APIError, match='license cannot be changed'):
				client.table(settings.datasets_table).update({'license': license}).eq('id', licensed).execute()
		# Other owner edits keep working.
		client.table(settings.datasets_table).update({'additional_information': 'edited'}).eq('id', licensed).execute()


def test_a_licensed_dataset_can_leave_private(core_team):
	"""After a direct database write sets the license, the owner may share the dataset."""
	dataset_id = _unlicensed_private(core_team)
	with use_service_client() as client:
		client.table(settings.datasets_table).update({'license': 'CC BY'}).eq('id', dataset_id).execute()
	with use_client(core_team['token']) as client:
		client.rpc('set_dataset_visibility', {'p_dataset_id': dataset_id, 'p_data_access': 'viewonly'}).execute()
		row = client.table(settings.datasets_table).select('data_access').eq('id', dataset_id).single().execute().data
	assert row['data_access'] == 'viewonly'
