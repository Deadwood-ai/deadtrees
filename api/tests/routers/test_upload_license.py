"""The upload API accepts a missing license only from core-team members uploading a private dataset."""

import uuid

import numpy as np
import pytest
import rasterio
from fastapi.testclient import TestClient
from rasterio.transform import from_origin

from api.src.server import app
from shared.db import use_service_client
from shared.settings import settings

client = TestClient(app)


@pytest.fixture(scope='module')
def core_team(access_accounts):
	account = access_accounts['admin']
	with use_service_client() as db:
		db.table('privileged_users').insert({'user_id': account['id'], 'can_audit': True}).execute()
	yield account
	with use_service_client() as db:
		db.table('privileged_users').delete().eq('user_id', account['id']).execute()


@pytest.fixture
def geotiff(tmp_path):
	image = tmp_path / 'optional-license.tif'
	with rasterio.open(
		image,
		'w',
		driver='GTiff',
		width=64,
		height=64,
		count=3,
		dtype='uint8',
		crs='EPSG:32632',
		transform=from_origin(410000, 5315000, 1, 1),
	) as dst:
		dst.write(np.tile(np.arange(64, dtype=np.uint8), (3, 64, 1)))
	return image


def _upload(token: str, image, data_access: str, license: str | None = None):
	data = {
		'chunk_index': '0',
		'chunks_total': '1',
		'upload_id': str(uuid.uuid4()),
		'platform': 'drone',
		'authors': ['Optional License Test'],
		'data_access': data_access,
		'upload_type': 'geotiff',
		# The duplicate check would reject the same generated image on its second upload.
		'allow_duplicate': 'true',
	}
	if license is not None:
		data['license'] = license
	return client.post(
		'/datasets/chunk',
		files={'file': (image.name, image.read_bytes(), 'image/tiff')},
		data=data,
		headers={'Authorization': f'Bearer {token}'},
	)


def test_core_team_uploads_a_private_dataset_without_a_license(core_team, geotiff):
	response = _upload(core_team['token'], geotiff, 'private')
	assert response.status_code == 200, response.text
	dataset_id = response.json()['id']
	try:
		assert response.json()['license'] is None
		with use_service_client() as db:
			row = db.table(settings.datasets_table).select('license, data_access').eq('id', dataset_id).single()
			assert row.execute().data == {'license': None, 'data_access': 'private'}
	finally:
		(settings.archive_path / f'{dataset_id}_ortho.tif').unlink(missing_ok=True)


@pytest.mark.parametrize('data_access', ['public', 'viewonly'])
def test_core_team_needs_a_license_for_visible_datasets(core_team, geotiff, data_access):
	response = _upload(core_team['token'], geotiff, data_access)
	assert response.status_code == 422, response.text
	assert 'must be private' in response.text


@pytest.mark.parametrize('data_access', ['private', 'public', 'viewonly'])
def test_others_need_a_license(access_accounts, geotiff, data_access):
	response = _upload(access_accounts['owner']['token'], geotiff, data_access)
	assert response.status_code == 403, response.text
	assert 'Choose a license' in response.text
