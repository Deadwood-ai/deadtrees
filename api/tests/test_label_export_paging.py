"""A label export reads every polygon once, each page after the last row read (DT-1685, DT-1718)."""

from contextlib import contextmanager

import geopandas as gpd
import pytest

from api.src.download import downloads
from api.tests.test_label_export_aoi_scope import SQUARE, FakeClient, FakeQuery
from shared.models import Label, LabelDataEnum, LabelSourceEnum, LabelTypeEnum
from shared.settings import settings

# Before 2026-01-29 every row of a label got the same updated_at; split pieces share theirs too.
UPLOAD = '2026-10-26T07:53:16.441630+00:00'
SPLIT = '2026-12-15T12:18:19.992079+00:00'
NOW = '2026-12-31T12:00:00.000000+00:00'

LABEL = Label(
	id=10,
	dataset_id=1,
	user_id='user',
	label_source=LabelSourceEnum.model_prediction,
	label_type=LabelTypeEnum.semantic_segmentation,
	label_data=LabelDataEnum.deadwood,
)


def polygon(row_id, updated_at, label_id=10):
	return {'id': row_id, 'label_id': label_id, 'updated_at': updated_at, 'geometry': SQUARE, 'properties': {'piece': row_id}}


@pytest.fixture
def table(monkeypatch):
	"""The deadwood geometries table: its rows, the rows each read had to choose its page from,
	and what happens before the nth read."""

	class Table:
		rows, reads, before_read = [], [], {}

	class Query(FakeQuery):
		def range(self, start, end):
			raise AssertionError('an offset in id order walks the whole table for the first pages of a large label')

		def execute(self):
			Table.before_read.get(len(Table.reads) + 1, lambda: None)()
			response = super().execute()
			Table.reads.append(response.count)
			return response

	class Client(FakeClient):
		def table(self, name):
			assert name == settings.deadwood_geometries_table
			return Query(Table.rows)

	@contextmanager
	def fake_service_client():
		yield Client({})

	monkeypatch.setattr(downloads, 'use_service_client', fake_service_client)
	return Table


def export(tmp_path, on_page=lambda rows: None):
	downloads.label_to_geopackage(str(tmp_path / 'labels.gpkg'), LABEL, on_page)
	return gpd.read_file(tmp_path / 'labels.gpkg', layer='deadwood_model_prediction')


def test_every_polygon_is_written_once_across_pages_without_an_offset(tmp_path, table):
	# Pieces inserted in one transaction share their time (a split label, DT-1681),
	# ids interleave with other labels and run against the time order.
	times = [UPLOAD] * 600 + [SPLIT] * 1900
	mine = [polygon(5000 - 2 * i, at) for i, at in enumerate(times)]
	table.rows = mine + [polygon(5001 - 2 * i, at, label_id=11) for i, at in enumerate(times)]
	pages = []

	written = export(tmp_path, pages.append)

	assert pages == [1000, 1000, 500]
	assert sorted(written['piece']) == sorted(row['id'] for row in mine)
	assert written.crs == 'EPSG:4326'
	assert written.geometry.iloc[0].equals_exact(downloads.shapely.geometry.shape(SQUARE), 0)


def test_a_label_written_at_one_time_is_not_read_again_for_every_page(tmp_path, table):
	table.rows = [polygon(i, UPLOAD) for i in range(1, 9501)]

	written = export(tmp_path)

	assert list(written['piece']) == list(range(1, 9501))
	# The first three pages show that the label is one long run with consecutive ids; from then
	# on Postgres looks at a window of 2,000 ids. The last reads look for later and undated rows.
	assert table.reads == [9500, 8500, 7500] + [2000] * 5 + [1500, 500] + [0, 0, 0]


def test_a_gap_in_the_ids_of_a_label_written_at_one_time(tmp_path, table):
	table.rows = [polygon(i if i <= 4000 else i + 50_000, UPLOAD) for i in range(1, 6501)]

	assert list(export(tmp_path)['piece']) == [row['id'] for row in table.rows]


def test_rows_edited_during_the_export_are_neither_repeated_nor_missed(tmp_path, table):
	table.rows = [polygon(i, UPLOAD if i <= 1500 else SPLIT) for i in range(1, 3001)]
	by_id = {row['id']: row for row in table.rows}

	def edit():
		by_id[5]['updated_at'] = NOW  # read already
		by_id[2900]['updated_at'] = NOW  # not read yet
		by_id[7]['is_deleted'] = True  # read already
		by_id[2901]['is_deleted'] = True  # not read yet
		by_id[1000]['is_deleted'] = True  # the row the next page continues after
		table.rows.append(polygon(9000, NOW))

	table.before_read = {2: edit}

	written = export(tmp_path)

	assert sorted(written['piece']) == [*range(1, 2901), *range(2902, 3001), 9000]


def test_rows_without_an_update_time_are_exported(tmp_path, table):
	table.rows = [polygon(i, UPLOAD if i <= 1500 else None) for i in range(1, 6001)]

	assert list(export(tmp_path)['piece']) == list(range(1, 6001))


def test_pages_are_written_together_and_shrink_after_huge_polygons(tmp_path, table, monkeypatch):
	table.rows = [polygon(i, UPLOAD) for i in range(1, 3001)]
	writes, to_file = [], gpd.GeoDataFrame.to_file

	def count(self, *args, **kwargs):
		writes.append(len(self))
		return to_file(self, *args, **kwargs)

	monkeypatch.setattr(gpd.GeoDataFrame, 'to_file', count)
	assert len(export(tmp_path)) == 3000
	assert writes == [3000]

	(tmp_path / 'labels.gpkg').unlink()
	chars_per_row = 2 * (4 + 1 + 4 + 4 + 4 + 5 * 16)  # hex of byte order, type, SRID, ring and point counts, 5 vertices
	monkeypatch.setattr(downloads, 'GEOMETRY_BATCH_CHARS', 250 * chars_per_row)
	pages = []
	assert len(export(tmp_path, pages.append)) == 3000
	assert pages == [1000] + [250] * 8


def test_a_failed_page_fails_the_export(tmp_path, table):
	def drop_connection():
		raise ConnectionError('Server disconnected')

	table.rows = [polygon(i, UPLOAD) for i in range(1, 3001)]
	table.before_read = {3: drop_connection}

	with pytest.raises(ConnectionError):
		export(tmp_path)


def test_a_label_without_polygons_fails(tmp_path, table):
	table.rows = [{**polygon(1, UPLOAD), 'is_deleted': True}]

	with pytest.raises(ValueError, match='No geometries found for label 10'):
		export(tmp_path)
	assert not (tmp_path / 'labels.gpkg').exists()
