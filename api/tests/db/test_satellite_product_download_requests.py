"""Signed-in users submit the satellite map download form and see only their own answers (DT-1574)."""

import json
import uuid
from urllib.parse import urlparse

import psycopg
import pytest

from shared.settings import settings

TABLE = 'public.satellite_product_download_requests'
INSERT = f'INSERT INTO {TABLE} (name,affiliation,intended_use,product_version) VALUES (%s,%s,%s,%s)'
VALID = ('Ada Lovelace', 'Example University', 'Mapping bark beetle outbreaks in our national park', 'v5')


@pytest.fixture
def db():
	assert urlparse(settings.SUPABASE_DB_URL).hostname in {'localhost', '127.0.0.1', 'host.docker.internal'}, (
		'Local database required'
	)
	with psycopg.connect(settings.SUPABASE_DB_URL, user='supabase_admin') as connection:
		try:
			yield connection
		finally:
			connection.rollback()


def as_anon(db):
	db.execute('RESET ROLE')
	db.execute('SET LOCAL ROLE anon')
	db.execute('SELECT set_config(\'request.jwt.claims\',\'{"role":"anon"}\',true)')


def act_as(db, user):
	db.execute('RESET ROLE')
	db.execute('SET LOCAL ROLE authenticated')
	db.execute(
		"SELECT set_config('request.jwt.claims',%s,true)", (json.dumps({'sub': str(user), 'role': 'authenticated'}),)
	)


def create_user(db):
	db.execute('RESET ROLE')
	user = uuid.uuid4()
	db.execute('INSERT INTO auth.users(id,email) VALUES (%s,%s)', (user, f'{user}@example.invalid'))
	return user


def test_anonymous_visitor_cannot_submit(db):
	as_anon(db)
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		db.execute(INSERT, VALID)


def test_signed_in_user_is_recorded_and_sees_only_own_requests(db):
	ada, grace = create_user(db), create_user(db)
	act_as(db, ada)
	db.execute(INSERT, VALID)
	act_as(db, grace)
	db.execute(INSERT, ('Grace Hopper', 'Navy', 'Finding dead trees near naval bases along the coastline', 'v5'))

	assert db.execute(f'SELECT user_id,name FROM {TABLE}').fetchall() == [(grace, 'Grace Hopper')]
	act_as(db, ada)
	assert db.execute(f'SELECT user_id,name FROM {TABLE}').fetchall() == [(ada, 'Ada Lovelace')]


def test_user_id_cannot_be_chosen_by_the_client(db):
	someone_else = create_user(db)
	act_as(db, create_user(db))
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		db.execute(
			f'INSERT INTO {TABLE} (user_id,name,affiliation,intended_use,product_version) VALUES (%s,%s,%s,%s,%s)',
			(someone_else, *VALID),
		)


@pytest.mark.parametrize(
	'index,value',
	[(0, '   '), (1, ''), (2, 'Too short'), (2, ' ' * 10 + 'x' * 49 + ' ' * 10), (2, 'x' * 2001), (3, 'v9')],
)
def test_invalid_answers_are_rejected(db, index, value):
	row = list(VALID)
	row[index] = value
	act_as(db, create_user(db))
	with pytest.raises(psycopg.errors.CheckViolation):
		db.execute(INSERT, row)
