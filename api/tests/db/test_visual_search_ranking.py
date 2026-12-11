"""Archive visual search ranks datasets by their best matching tile."""

import math
from urllib.parse import urlparse

import psycopg
import pytest

from shared.db import use_anon_client
from shared.settings import settings

DIM = 1024
QUERY = [1.0] + [0.0] * (DIM - 1)
# One dataset with more near-identical close tiles than the old 500-tile candidate pool.
DOMINANT_TILES = 600


def vector(cosine, axis):
	"""A unit vector with the given cosine to QUERY, off-axis along ``axis``."""
	values = [0.0] * DIM
	values[0] = cosine
	values[axis] = math.sqrt(1 - cosine**2)
	return '[' + ','.join(f'{v:.6f}' for v in values) + ']'


def literal(values):
	return '[' + ','.join(str(v) for v in values) + ']'


@pytest.fixture
def archive(test_user2):
	assert urlparse(settings.SUPABASE_DB_URL).hostname in {'localhost', '127.0.0.1', 'host.docker.internal'}
	with psycopg.connect(settings.SUPABASE_DB_URL, autocommit=True) as db:
		ids = {}

		def dataset(name, access='public', tiles=()):
			"""tiles: (cosine to QUERY, in_aoi[, bg_sims]) per tile."""
			dataset_id = db.execute(
				'INSERT INTO public.v2_datasets(user_id,file_name,license,platform,data_access) '
				"VALUES(%s,%s,'CC BY','drone',%s) RETURNING id",
				(test_user2, f'visual-search-{name}.tif', access),
			).fetchone()[0]
			db.execute('INSERT INTO public.v2_statuses(dataset_id,is_embeddings_done) VALUES(%s,true)', (dataset_id,))
			for index, (cosine, in_aoi, *bg_sims) in enumerate(tiles):
				tile_id = db.execute(
					'INSERT INTO public.v2_tile_embeddings'
					'(dataset_id,geometry,embedding,pixel_x0,pixel_y0,pixel_x1,pixel_y1,bg_sims) '
					'VALUES(%s,ST_MakeEnvelope(8,48,8.001,48.001,4326),%s::vector,0,0,512,512,%s) RETURNING id',
					(dataset_id, vector(cosine, 1 + (dataset_id * 7 + index) % (DIM - 1)), bg_sims[0] if bg_sims else []),
				).fetchone()[0]
				db.execute(
					'INSERT INTO public.v2_tile_aoi_membership(tile_id,dataset_id,in_aoi) VALUES(%s,%s,%s) '
					'ON CONFLICT (tile_id) DO UPDATE SET in_aoi=excluded.in_aoi',
					(tile_id, dataset_id, in_aoi),
				)
			ids[name] = dataset_id
			return dataset_id

		try:
			dataset('dominant', tiles=[(0.99, True)] * DOMINANT_TILES)
			for rank, cosine in enumerate((0.9, 0.8, 0.7)):
				dataset(f'small-{rank}', tiles=[(cosine, True)])
			# Its closest tile lies outside the AOI; the dataset ranks by its best in-AOI tile.
			dataset('outside-aoi', tiles=[(0.95, False), (0.6, True)])
			# Calibrated against its background similarity, the closest tile is a weak
			# match (p ~ 0.62 at temperature 50); the second closest is a near-certain one.
			dataset('calibrated', tiles=[(0.55, True, [0.54]), (0.5, True, [0.0])])
			dataset('private', access='private', tiles=[(0.98, True)])
			yield ids
		finally:
			for dataset_id in ids.values():
				db.execute('DELETE FROM public.v2_datasets WHERE id=%s', (dataset_id,))


def test_each_visible_dataset_ranks_once_by_its_best_in_aoi_tile(archive):
	with use_anon_client() as client:
		rows = (
			client.rpc('search_datasets_by_embedding', {'query_embedding': literal(QUERY), 'match_count': 1000})
			.execute()
			.data
		)

	by_id = {archive[name]: name for name in archive}
	ranked = [(by_id[row['dataset_id']], round(row['similarity'], 3)) for row in rows if row['dataset_id'] in by_id]
	assert ranked == [
		('calibrated', 1.0),
		('dominant', 0.99),
		('small-0', 0.9),
		('small-1', 0.8),
		('small-2', 0.7),
		('outside-aoi', 0.6),
	]
	assert set(rows[0]) == {'dataset_id', 'similarity'}


def test_match_count_bounds_the_number_of_datasets(archive):
	with use_anon_client() as client:
		rows = (
			client.rpc('search_datasets_by_embedding', {'query_embedding': literal(QUERY), 'match_count': 2})
			.execute()
			.data
		)
	assert len(rows) == 2
	assert len({row['dataset_id'] for row in rows}) == 2
