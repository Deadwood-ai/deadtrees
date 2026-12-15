"""A label export reports how much of the GeoPackage is written (DT-1681)."""

from contextlib import contextmanager

from api.src.download import downloads
from api.src.download.jobs import ExportKind, JobState, Manifest, PreparedFileJob
from api.src.routers.download import DownloadStatusEnum, _status_response
from api.tests.test_label_export_aoi_scope import SQUARE, FakeClient
from shared.models import Label, LabelDataEnum, LabelSourceEnum, LabelTypeEnum
from shared.settings import settings

AT = '2026-12-15T12:00:00+00:00'


def test_a_running_build_reports_its_progress_and_clears_it_when_done(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	assert job.claim()
	assert job.status().progress is None

	job.report_progress(250, 1000)
	assert job.status().state == JobState.PROCESSING
	assert job.status().progress == 0.25

	job.run(lambda target: target.write_bytes(b'gpkg'), Manifest(ExportKind.LABELS, (1,)))
	assert job.status().state == JobState.COMPLETED
	assert not job.progress_path.exists()


def test_unreadable_or_empty_progress_is_not_reported(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	assert job.claim()

	job.report_progress(0, 0)
	assert job.status().progress is None
	job.progress_path.write_text('{"done": 3')
	assert job.status().progress is None


def test_a_new_claim_drops_the_progress_of_an_earlier_build(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	job.progress_path.write_text('{"done": 9, "total": 10}')

	assert job.claim()
	assert job.status().progress is None


def test_processing_status_shows_the_share_prepared(tmp_path):
	job = PreparedFileJob(tmp_path / 'labels.gpkg')
	assert job.claim()
	job.report_progress(1, 3)

	status = _status_response(job, 'labels_1', 'Labels GeoPackage', 'user')

	assert status.status == DownloadStatusEnum.PROCESSING
	assert status.progress == 1 / 3
	assert status.message == 'Labels GeoPackage is being prepared (33%)'


def test_the_export_reports_every_page_against_the_total_of_all_labels(tmp_path, monkeypatch):
	deadwood = [{'id': i, 'label_id': 10, 'created_at': AT, 'geometry': SQUARE, 'properties': {}} for i in range(1, 2501)]
	forest = [{'id': i, 'label_id': 11, 'created_at': AT, 'geometry': SQUARE, 'properties': {}} for i in range(1, 501)]
	tables = {settings.deadwood_geometries_table: deadwood, settings.forest_cover_geometries_table: forest}

	@contextmanager
	def fake_service_client():
		yield FakeClient(tables)

	monkeypatch.setattr(downloads, 'use_service_client', fake_service_client)
	monkeypatch.setattr(downloads, 'get_model_preferences', dict)
	labels = [
		Label(
			id=label_id,
			dataset_id=1,
			user_id='user',
			label_source=LabelSourceEnum.visual_interpretation,
			label_type=LabelTypeEnum.semantic_segmentation,
			label_data=label_data,
		)
		for label_id, label_data in ((10, LabelDataEnum.deadwood), (11, LabelDataEnum.forest_cover))
	]
	reports = []

	downloads.create_consolidated_geopackage(
		1, downloads.ExportScope(labels=labels, aois=[]), tmp_path / 'labels.gpkg', lambda done, total: reports.append((done, total))
	)

	assert reports == [(0, 3000), (1000, 3000), (2000, 3000), (2500, 3000), (3000, 3000)]
