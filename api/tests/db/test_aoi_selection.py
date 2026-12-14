"""Every AOI version is kept and one effective AOI counts per dataset (DT-1676): the reviewer's pick,
else a person's AOI, else the newest model version's. Checked on isolated PostgreSQL."""

import json
import uuid
from urllib.parse import urlparse

import psycopg
import pytest

from shared.settings import settings

AOI = {
	'type': 'MultiPolygon',
	'coordinates': [[[[13.4, 52.5], [13.41, 52.5], [13.41, 52.51], [13.4, 52.51], [13.4, 52.5]]]],
}
PROCESSOR_EMAIL = 'processor@deadtrees.earth'


@pytest.fixture
def db():
	assert urlparse(settings.SUPABASE_DB_URL).hostname in {'localhost', '127.0.0.1', 'host.docker.internal'}, (
		'Local database required'
	)
	with psycopg.connect(settings.SUPABASE_DB_URL, user='supabase_admin') as conn:
		try:
			yield conn
		finally:
			conn.rollback()


def create_user(db, can_audit=False):
	user = uuid.uuid4()
	db.execute('INSERT INTO auth.users(id,email) VALUES (%s,%s)', (user, f'{user}@example.invalid'))
	if can_audit:
		db.execute('INSERT INTO public.privileged_users(user_id,can_audit) VALUES (%s,true)', (user,))
	return user


def create_dataset(db, owner):
	dataset = db.execute(
		"INSERT INTO public.v2_datasets(user_id,file_name,license,platform,data_access) VALUES (%s,'aoi.tif','CC BY','drone','public') RETURNING id",
		(owner,),
	).fetchone()[0]
	db.execute('INSERT INTO public.v2_statuses(dataset_id) VALUES (%s)', (dataset,))
	return dataset


def add_aoi(db, dataset, user, source, model_version=None, created_at='2026-01-01'):
	return db.execute(
		'INSERT INTO public.v2_aois(dataset_id,user_id,geometry,source,model_version,created_at) VALUES (%s,%s,%s,%s,%s,%s) RETURNING id',
		(dataset, user, json.dumps(AOI), source, model_version, created_at),
	).fetchone()[0]


def act_as(db, user, email=None):
	db.execute('RESET ROLE')
	db.execute('SET LOCAL ROLE authenticated')
	claims = {'sub': str(user), 'role': 'authenticated', **({'email': email} if email else {})}
	db.execute("SELECT set_config('request.jwt.claims',%s,true)", (json.dumps(claims),))
	db.execute("SELECT set_config('request.headers','{}',true)")


def as_admin(db):
	db.execute('RESET ROLE')
	db.execute('SELECT set_config(\'request.jwt.claims\',\'{"role":"service_role"}\',true)')


def effective(db, dataset):
	return db.execute('SELECT id, is_selected FROM public.v2_dataset_aoi WHERE dataset_id = %s', (dataset,)).fetchone()


def test_newest_model_version_counts_until_a_person_draws_one(db):
	owner = create_user(db)
	dataset = create_dataset(db, owner)
	# v2 is older than v1 here: the version decides, not the time
	v2 = add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v2', '2026-01-01')
	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1', '2026-02-01')
	assert effective(db, dataset) == (v2, False)

	manual = add_aoi(db, dataset, owner, 'manual', None, '2025-12-01')
	assert effective(db, dataset) == (manual, False)


def test_a_reviewers_pick_counts_and_survives_a_new_model_version(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	v1 = add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1')
	add_aoi(db, dataset, owner, 'manual', None)

	act_as(db, auditor)
	db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, v1))
	as_admin(db)
	assert effective(db, dataset) == (v1, True)

	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v2', '2026-06-01')
	assert effective(db, dataset) == (v1, True)
	outcome = db.execute(
		'SELECT aoi_id, aoi_selected, aoi_model_version FROM audit.dataset_outcomes WHERE dataset_id = %s', (dataset,)
	).fetchone()
	assert outcome == (v1, True, 'aoi_segmentation_v1')
	# the list's Frozen AOI filter
	assert db.execute('SELECT aoi_selected FROM audit.review_list WHERE dataset_id = %s', (dataset,)).fetchone() == (True,)

	# deleting the picked AOI returns the dataset to the default
	db.execute('DELETE FROM public.v2_aois WHERE id = %s', (v1,))
	assert effective(db, dataset)[1] is False


def test_only_auditors_pick_and_only_their_datasets_aois(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset, other = create_dataset(db, owner), create_dataset(db, owner)
	aoi = add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1')
	other_aoi = add_aoi(db, other, owner, 'ml_prediction', 'aoi_segmentation_v1')

	act_as(db, owner)
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		with db.transaction():
			db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, aoi))

	act_as(db, auditor)
	with pytest.raises(psycopg.errors.ForeignKeyViolation):
		with db.transaction():
			db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, other_aoi))
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		with db.transaction():
			db.execute(
				'INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id,selected_by) VALUES (%s,%s,%s)',
				(dataset, aoi, owner),
			)


def test_a_model_version_has_one_prediction_per_dataset(db):
	owner = create_user(db)
	dataset = create_dataset(db, owner)
	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1')
	with pytest.raises(psycopg.errors.UniqueViolation):
		with db.transaction():
			add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1')
	# people's AOIs carry no model version and are not limited
	add_aoi(db, dataset, owner, 'manual')
	add_aoi(db, dataset, owner, 'manual')


def test_tile_search_follows_the_pick(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	far = {'type': 'MultiPolygon', 'coordinates': [[[[0, 0], [0, 0.01], [0.01, 0.01], [0, 0]]]]}
	v1 = db.execute(
		"INSERT INTO public.v2_aois(dataset_id,user_id,geometry,source,model_version) VALUES (%s,%s,%s,'ml_prediction','aoi_segmentation_v1') RETURNING id",
		(dataset, owner, json.dumps(far)),
	).fetchone()[0]
	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v2')
	tile = db.execute(
		'INSERT INTO public.v2_tile_embeddings(dataset_id,geometry,embedding,pixel_x0,pixel_y0,pixel_x1,pixel_y1) VALUES (%s, ST_MakeEnvelope(13.401,52.501,13.402,52.502,4326), array_fill(0, array[1024])::vector, 0, 0, 1, 1) RETURNING id',
		(dataset,),
	).fetchone()[0]
	db.execute('SELECT public.recompute_tile_aoi_membership(%s)', (dataset,))
	in_aoi = 'SELECT in_aoi FROM public.v2_tile_aoi_membership WHERE tile_id = %s'
	assert db.execute(in_aoi, (tile,)).fetchone()[0] is True

	act_as(db, auditor)
	db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, v1))
	as_admin(db)
	assert db.execute(in_aoi, (tile,)).fetchone()[0] is False


def test_the_processor_reads_the_pick(db):
	owner, auditor, processor = create_user(db), create_user(db, can_audit=True), create_user(db)
	dataset = create_dataset(db, owner)
	v1 = add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1')
	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v2')
	act_as(db, auditor)
	db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, v1))

	act_as(db, processor, email=PROCESSOR_EMAIL)
	assert effective(db, dataset) == (v1, True)


def test_the_list_filters_on_the_aoi_in_use(db):
	owner = create_user(db)
	none, model, manual, other = (create_dataset(db, owner) for _ in range(4))
	add_aoi(db, model, owner, 'ml_prediction', 'aoi_segmentation_v1')
	add_aoi(db, model, owner, 'ml_prediction', 'aoi_segmentation_v2')
	add_aoi(db, manual, owner, 'ml_prediction', 'aoi_segmentation_v2')
	add_aoi(db, manual, owner, 'manual')
	add_aoi(db, other, owner, 'ml_prediction')
	versions = dict(
		db.execute(
			'SELECT dataset_id, aoi_version FROM audit.review_list WHERE dataset_id = ANY(%s)', ([none, model, manual, other],)
		).fetchall()
	)
	assert versions == {none: None, model: 'aoi_segmentation_v2', manual: 'manual', other: 'prediction'}


def mark_fallback(db, aoi, reason='no_model_shown'):
	db.execute('INSERT INTO public.v2_aoi_fallbacks(aoi_id,reason) VALUES (%s,%s)', (aoi, reason))


def test_a_fallback_counts_only_without_a_model_aoi(db):
	"""A manual AOI drawn without a model AOI ranks below every model version, above other
	predictions, and below a reviewer's pick (DT-1682)."""
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	restored = add_aoi(db, dataset, owner, 'ml_prediction', None, '2026-02-01')
	fallback = add_aoi(db, dataset, owner, 'manual', None, '2025-12-01')
	mark_fallback(db, fallback)
	assert effective(db, dataset) == (fallback, False)

	v1 = add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v1', '2026-07-01')
	assert effective(db, dataset) == (v1, False)
	row = db.execute(
		'SELECT o.aoi_fallback, l.aoi_version FROM audit.dataset_outcomes o JOIN audit.review_list l USING (dataset_id) WHERE dataset_id = %s',
		(dataset,),
	).fetchone()
	assert row == (False, 'aoi_segmentation_v1')

	act_as(db, auditor)
	db.execute('INSERT INTO public.v2_aoi_selections(dataset_id,aoi_id) VALUES (%s,%s)', (dataset, fallback))
	as_admin(db)
	assert effective(db, dataset) == (fallback, True)
	row = db.execute(
		'SELECT o.aoi_fallback, l.aoi_version FROM audit.dataset_outcomes o JOIN audit.review_list l USING (dataset_id) WHERE dataset_id = %s',
		(dataset,),
	).fetchone()
	assert row == (True, 'fallback')
	assert restored != effective(db, dataset)[0]


def test_tile_search_follows_a_fallback_giving_way(db):
	owner = create_user(db)
	dataset = create_dataset(db, owner)
	far = {'type': 'MultiPolygon', 'coordinates': [[[[0, 0], [0, 0.01], [0.01, 0.01], [0, 0]]]]}
	manual = db.execute(
		"INSERT INTO public.v2_aois(dataset_id,user_id,geometry,source) VALUES (%s,%s,%s,'manual') RETURNING id",
		(dataset, owner, json.dumps(far)),
	).fetchone()[0]
	add_aoi(db, dataset, owner, 'ml_prediction', 'aoi_segmentation_v2')
	tile = db.execute(
		'INSERT INTO public.v2_tile_embeddings(dataset_id,geometry,embedding,pixel_x0,pixel_y0,pixel_x1,pixel_y1) VALUES (%s, ST_MakeEnvelope(13.401,52.501,13.402,52.502,4326), array_fill(0, array[1024])::vector, 0, 0, 1, 1) RETURNING id',
		(dataset,),
	).fetchone()[0]
	db.execute('SELECT public.recompute_tile_aoi_membership(%s)', (dataset,))
	in_aoi = 'SELECT in_aoi FROM public.v2_tile_aoi_membership WHERE tile_id = %s'
	assert db.execute(in_aoi, (tile,)).fetchone()[0] is False  # the far-away manual AOI counts

	mark_fallback(db, manual)
	assert db.execute(in_aoi, (tile,)).fetchone()[0] is True  # now the model's
