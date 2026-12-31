"""The label GeoPackage export only includes an AOI of the label's own dataset."""

from contextlib import contextmanager
from types import SimpleNamespace

import json
import re

import fiona
import geopandas as gpd
from shapely import set_srid, to_wkb
from shapely.geometry import shape

from api.src.download import downloads
from api.src.download.jobs import ExportKind, JobState, Manifest, PreparedFileJob
from shared.models import Label, LabelDataEnum, LabelSourceEnum, LabelTypeEnum
from shared.settings import settings

SQUARE = {'type': 'Polygon', 'coordinates': [[[8, 48], [8.1, 48], [8.1, 48.1], [8, 48.1], [8, 48]]]}


class FakeQuery:
	"""Applies the filters, order and limit of a PostgREST query to in-memory rows, geometry as WKB
	hex where the select casts it to text, and counts the rows; other calls pass through."""

	def __init__(self, rows):
		self.rows = rows
		self.columns = ''
		self.filters = []
		self.ordering = []
		self.row_limit = None

	def select(self, columns='*', **__):
		self.columns = columns
		return self

	def _where(self, matches):
		self.filters.append(matches)
		return self

	def eq(self, column, value):
		assert value is not None, 'PostgREST has no eq.null, only is.null'
		return self._where(lambda row: row.get(column) == value)

	def gt(self, column, value):
		return self._where(lambda row: row[column] is not None and row[column] > value)

	def gte(self, column, value):
		return self._where(lambda row: row[column] is not None and row[column] >= value)

	def lte(self, column, value):
		return self._where(lambda row: row[column] is not None and row[column] <= value)

	def is_(self, column, value):
		assert value == 'null'
		return self._where(lambda row: row[column] is None)

	@property
	def not_(self):
		# the one negated filter of the export: the soft-deleted rows
		return SimpleNamespace(is_=lambda column, _: self._where(lambda row: row.get(column) is not True))

	def or_(self, expression):
		# the one shape shared.pagination.iter_pages_by_update sends
		at, same, row_id = re.fullmatch(r'updated_at\.gt\."(.+)",and\(updated_at\.eq\."(.+)",id\.gt\.(\d+)\)', expression).groups()
		assert at == same
		return self._where(lambda row: row['updated_at'] is not None and (row['updated_at'], row['id']) > (at, int(row_id)))

	def order(self, column):
		self.ordering.append(column)
		return self

	def limit(self, count):
		self.row_limit = count
		return self

	def execute(self):
		matching = [row for row in self.rows if all(matches(row) for matches in self.filters)]
		rows = sorted(matching, key=lambda row: [(row[column] is None, row[column] or 0) for column in self.ordering])
		if 'geometry::text' in self.columns:
			rows = [{**row, 'geometry': to_wkb(set_srid(shape(row['geometry']), 4326), hex=True, include_srid=True)} for row in rows[: self.row_limit]]
		return SimpleNamespace(data=rows[: self.row_limit], count=len(matching))


class FakeClient:
	def __init__(self, tables):
		self.tables = tables

	def table(self, name):
		return FakeQuery(self.tables.get(name, []))


def _export(tmp_path, monkeypatch, label_aoi_id):
	tables = {
		settings.deadwood_geometries_table: [
			{'id': 1, 'label_id': 10, 'updated_at': '2026-12-15T12:00:00+00:00', 'geometry': SQUARE, 'properties': {}},
		],
		settings.aois_table: [
			{'id': 100, 'dataset_id': 1, 'geometry': SQUARE, 'notes': 'own aoi', 'image_quality': 1},
			{'id': 200, 'dataset_id': 2, 'geometry': SQUARE, 'notes': 'other dataset', 'image_quality': 2},
		],
	}

	@contextmanager
	def fake_service_client():
		yield FakeClient(tables)

	monkeypatch.setattr(downloads, 'use_service_client', fake_service_client)

	label = Label(
		id=10,
		dataset_id=1,
		aoi_id=label_aoi_id,
		user_id='user',
		label_source=LabelSourceEnum.visual_interpretation,
		label_type=LabelTypeEnum.semantic_segmentation,
		label_data=LabelDataEnum.deadwood,
	)
	label_file = tmp_path / 'labels.gpkg'
	downloads.label_to_geopackage(str(label_file), label)
	return label_file


def test_export_includes_the_labels_own_aoi(tmp_path, monkeypatch):
	label_file = _export(tmp_path, monkeypatch, label_aoi_id=100)

	aoi = gpd.read_file(label_file, layer='aoi_deadwood')
	assert list(aoi['notes']) == ['own aoi']


def test_export_skips_an_aoi_of_another_dataset(tmp_path, monkeypatch):
	label_file = _export(tmp_path, monkeypatch, label_aoi_id=200)

	assert 'aoi_deadwood' not in fiona.listlayers(label_file)
	assert len(gpd.read_file(label_file, layer='deadwood_visual_interpretation')) == 1


def test_files_prepared_before_the_fix_are_no_longer_served(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	assert job.claim()
	job.run(lambda target: target.write_bytes(b'gpkg'), Manifest(ExportKind.LABELS, (1,)))
	assert job.status().state == JobState.COMPLETED

	payload = json.loads(job.manifest_path.read_text())
	payload['version'] = 1
	job.manifest_path.write_text(json.dumps(payload))

	assert job.status().state != JobState.COMPLETED
