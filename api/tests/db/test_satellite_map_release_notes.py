"""Everyone reads the satellite map release notes; only operators edit them (DT-1574)."""

import json
import uuid
from urllib.parse import urlparse

import psycopg
import pytest
from psycopg.types.json import Jsonb

from shared.settings import settings

TABLE = 'public.satellite_map_release_notes'
SLUG = 'sentinel-2-satellite-map'
UPSERT = (
	f'INSERT INTO {TABLE} (slug,content) VALUES (%s,%s) '
	'ON CONFLICT (slug) DO UPDATE SET slug=excluded.slug, content=excluded.content'
)


def content(intro):
	return Jsonb({'intro': intro, 'versions': []})


@pytest.fixture
def db():
	assert urlparse(settings.SUPABASE_DB_URL).hostname in {'localhost', '127.0.0.1', 'host.docker.internal'}, (
		'Local database required'
	)
	with psycopg.connect(settings.SUPABASE_DB_URL, user='supabase_admin') as connection:
		try:
			connection.execute(f'DELETE FROM {TABLE}')
			yield connection
		finally:
			connection.rollback()


def act_as(db, user):
	db.execute('RESET ROLE')
	db.execute('SET LOCAL ROLE authenticated')
	db.execute(
		"SELECT set_config('request.jwt.claims',%s,true)", (json.dumps({'sub': str(user), 'role': 'authenticated'}),)
	)


def create_user(db, can_operate=False):
	db.execute('RESET ROLE')
	user = uuid.uuid4()
	db.execute('INSERT INTO auth.users(id,email) VALUES (%s,%s)', (user, f'{user}@example.invalid'))
	if can_operate:
		db.execute('INSERT INTO public.privileged_users(user_id,can_operate) VALUES (%s,true)', (user,))
	return user


def stored(db):
	db.execute('RESET ROLE')
	return db.execute(f"SELECT content->>'intro', updated_by FROM {TABLE}").fetchall()


def test_operator_saves_and_edits_with_upsert(db):
	operator = create_user(db, can_operate=True)
	act_as(db, operator)
	db.execute(UPSERT, (SLUG, content('First')))
	db.execute(UPSERT, (SLUG, content('Second')))
	assert stored(db) == [('Second', operator)]


def test_everyone_reads_the_text(db):
	act_as(db, create_user(db, can_operate=True))
	db.execute(UPSERT, (SLUG, content('Hello')))
	db.execute('RESET ROLE')
	db.execute('SET LOCAL ROLE anon')
	assert db.execute(f"SELECT content->>'intro' FROM {TABLE}").fetchall() == [('Hello',)]


def test_other_users_cannot_save_or_change_it(db):
	act_as(db, create_user(db, can_operate=True))
	db.execute(UPSERT, (SLUG, content('Original')))
	act_as(db, create_user(db))
	with pytest.raises(psycopg.errors.InsufficientPrivilege), db.transaction():
		db.execute(UPSERT, (SLUG, content('Vandalised')))
	db.execute(f'UPDATE {TABLE} SET content=%s', (content('Vandalised'),))
	assert stored(db)[0][0] == 'Original'


def test_only_the_satellite_map_page_and_a_valid_shape_are_accepted(db):
	act_as(db, create_user(db, can_operate=True))
	with pytest.raises(psycopg.errors.CheckViolation), db.transaction():
		db.execute(UPSERT, ('other-page', content('x')))
	with pytest.raises(psycopg.errors.CheckViolation), db.transaction():
		db.execute(UPSERT, (SLUG, Jsonb({'intro': 'x'})))
