"""A label export reads every polygon once, each page after the last row read (DT-1685)."""

from contextlib import contextmanager

import geopandas as gpd

from api.src.download import downloads
from api.tests.test_label_export_aoi_scope import SQUARE, FakeClient, FakeQuery
from shared.models import Label, LabelDataEnum, LabelSourceEnum, LabelTypeEnum
from shared.settings import settings


class NoOffsetQuery(FakeQuery):
	def range(self, start, end):
		raise AssertionError('an offset in id order walks the whole table for the first pages of a large label')


def test_every_polygon_is_written_once_across_pages_without_an_offset(tmp_path, monkeypatch):
	# Pieces inserted in one transaction share their creation time (a split label, DT-1681),
	# ids interleave with other labels and run against the creation order.
	created = ['2026-10-26T07:53:16.441630+00:00'] * 600 + ['2026-12-15T12:18:19.992079+00:00'] * 1900
	rows = [
		{'id': 5000 - 2 * i, 'label_id': 10, 'created_at': at, 'geometry': SQUARE, 'properties': {'piece': 5000 - 2 * i}}
		for i, at in enumerate(created)
	]
	other = [{'id': 5001 - 2 * i, 'label_id': 11, 'created_at': at, 'geometry': SQUARE, 'properties': {}} for i, at in enumerate(created)]

	class Client(FakeClient):
		def table(self, name):
			return NoOffsetQuery(self.tables.get(name, []))

	@contextmanager
	def fake_service_client():
		yield Client({settings.deadwood_geometries_table: rows + other})

	monkeypatch.setattr(downloads, 'use_service_client', fake_service_client)
	label = Label(
		id=10,
		dataset_id=1,
		user_id='user',
		label_source=LabelSourceEnum.model_prediction,
		label_type=LabelTypeEnum.semantic_segmentation,
		label_data=LabelDataEnum.deadwood,
	)
	pages = []

	downloads.label_to_geopackage(str(tmp_path / 'labels.gpkg'), label, pages.append)

	written = gpd.read_file(tmp_path / 'labels.gpkg', layer='deadwood_model_prediction')
	assert pages == [1000, 1000, 500]
	assert sorted(written['piece']) == sorted(row['id'] for row in rows)
