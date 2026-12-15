"""The patch classifier's verdicts (docs/patch-quality.md): the processor opens a scoring of a
prediction label, stores its tiles, then completes it, which replaces the label's earlier
scoring of the same classifier version."""

import json

import psycopg

from api.tests.db.test_acquisition_date_estimates import (  # noqa: F401
	PROCESSOR_EMAIL,
	act_as,
	as_admin,
	create_dataset,
	create_user,
	db,
	processor_user,
)
from api.tests.db.test_audit_checks import SHA, add_labels, create_operator, raises

VERSION = 'patch_quality_v1'
COMBINED = {'module': 'deadwood_treecover_combined_v2'}
CURRENT = (
	'SELECT t.pixel_x0, t.verdict::text, round(t.p_major::numeric, 3)::float FROM public.v2_patch_quality q '
	'JOIN public.v2_patch_quality_tiles t ON t.scoring_id = q.id '
	'WHERE q.label_id=%s AND q.model_version=%s AND q.complete ORDER BY t.pixel_x0'
)


def add_grid(db, dataset, n):
	"""n CLIP tiles in a row, 51.2 m each."""
	as_admin(db)
	for i in range(n):
		x = 7.8 + i * 0.0007
		db.execute(
			'INSERT INTO public.v2_tile_embeddings(dataset_id,geometry,embedding,pixel_x0,pixel_y0,pixel_x1,pixel_y1) '
			'VALUES (%s, ST_MakeEnvelope(%s, 48.0, %s, 48.0005, 4326), %s::vector, %s, 0, %s, 512)',
			(dataset, x, x + 0.0007, '[' + ','.join(['0'] * 1024) + ']', 512 * i, 512 * (i + 1)),
		)


def tile(x0, major=0.5, aoi_share=1.0):
	return {
		'pixel_x0': x0,
		'pixel_y0': 0,
		'aoi_share': aoi_share,
		'verdict': 'major' if major > 0.5 else 'ok',
		'probs': [(1 - major) / 2, (1 - major) / 2, major, 0.0],
	}


def scoring(dataset, label, tiles, version=VERSION):
	return {
		'dataset_id': dataset,
		'label_id': label,
		'context_label_id': None,
		'model_version': version,
		'ortho_sha256': SHA,
		'grid_epsg': 32632,
		'tiles': tiles,
		'metadata': {'device': 'cpu'},
	}


def start(db, dataset, label, n, version=VERSION):
	return db.execute(
		'SELECT public.start_patch_quality(%s::jsonb)', (json.dumps(scoring(dataset, label, n, version)),)
	).fetchone()[0]


def store(db, dataset, label, majors, version=VERSION, aoi_shares=None):
	"""Store a scoring the way the stage does; returns its id."""
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	scoring_id = start(db, dataset, label, len(majors), version)
	tiles = [tile(512 * i, m, (aoi_shares or [1.0] * len(majors))[i]) for i, m in enumerate(majors)]
	db.execute('SELECT public.store_patch_quality_tiles(%s, %s::jsonb)', (scoring_id, json.dumps(tiles)))
	db.execute('SELECT public.complete_patch_quality(%s)', (scoring_id,))
	as_admin(db)
	return scoring_id


def test_only_the_processor_stores_patch_quality(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	label = add_labels(db, dataset)['deadwood']
	for user in (owner, auditor, create_operator(db)):
		act_as(db, user)
		raises(
			db,
			psycopg.errors.InsufficientPrivilege,
			'SELECT public.start_patch_quality(%s::jsonb)',
			(json.dumps(scoring(dataset, label, 1)),),
		)
		raises(
			db,
			psycopg.errors.InsufficientPrivilege,
			'SELECT public.store_patch_quality_tiles(1, %s::jsonb)',
			(json.dumps([tile(0)]),),
		)
		raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT public.complete_patch_quality(1)')
		raises(db, psycopg.errors.InsufficientPrivilege, 'DELETE FROM public.v2_patch_quality_tiles')


def test_a_rescoring_replaces_the_labels_scoring_of_that_version_only(db):
	dataset = create_dataset(db, create_user(db))
	labels = add_labels(db, dataset)
	store(db, dataset, labels['deadwood'], [0.9, 0.1, 0.3])
	store(db, dataset, labels['forest_cover'], [0.2])
	store(db, dataset, labels['deadwood'], [0.7], version='patch_quality_v2')
	assert db.execute(CURRENT, (labels['deadwood'], VERSION)).fetchall() == [
		(0, 'major', 0.9),
		(512, 'ok', 0.1),
		(1024, 'ok', 0.3),
	]
	store(db, dataset, labels['deadwood'], [0.2, 0.4])
	assert db.execute(CURRENT, (labels['deadwood'], VERSION)).fetchall() == [(0, 'ok', 0.2), (512, 'ok', 0.4)]
	assert db.execute(CURRENT, (labels['deadwood'], 'patch_quality_v2')).fetchall() == [(0, 'major', 0.7)]
	assert db.execute(CURRENT, (labels['forest_cover'], VERSION)).fetchall() == [(0, 'ok', 0.2)]
	# the replaced scoring's tiles are gone
	assert db.execute(
		'SELECT count(*) FROM public.v2_patch_quality_tiles t JOIN public.v2_patch_quality q ON q.id = t.scoring_id '
		'WHERE q.label_id=%s',
		(labels['deadwood'],),
	).fetchone() == (3,)


def test_a_scoring_is_completed_only_with_all_its_tiles(db):
	"""A scoring that failed while storing its tiles never becomes current; the next start for
	the label and version removes it."""
	dataset = create_dataset(db, create_user(db))
	label = add_labels(db, dataset)['deadwood']
	store(db, dataset, label, [0.9])
	processor = processor_user(db)
	act_as(db, processor, PROCESSOR_EMAIL)
	partial = start(db, dataset, label, 2)
	db.execute('SELECT public.store_patch_quality_tiles(%s, %s::jsonb)', (partial, json.dumps([tile(0, 0.1)])))
	raises(db, psycopg.errors.RaiseException, 'SELECT public.complete_patch_quality(%s)', (partial,))
	assert db.execute(CURRENT, (label, VERSION)).fetchall() == [(0, 'major', 0.9)]
	start(db, dataset, label, 1)
	assert db.execute('SELECT count(*) FROM public.v2_patch_quality WHERE id=%s', (partial,)).fetchone() == (0,)
	assert db.execute(CURRENT, (label, VERSION)).fetchall() == [(0, 'major', 0.9)]


def test_a_complete_scoring_takes_no_more_tiles_and_a_label_of_another_dataset_is_refused(db):
	dataset, other = create_dataset(db, create_user(db)), create_dataset(db, create_user(db))
	label = add_labels(db, dataset)['deadwood']
	done = store(db, dataset, label, [0.5])
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	raises(
		db,
		psycopg.errors.RaiseException,
		'SELECT public.store_patch_quality_tiles(%s, %s::jsonb)',
		(done, json.dumps([tile(512)])),
	)
	raises(
		db,
		psycopg.errors.RaiseException,
		'SELECT public.start_patch_quality(%s::jsonb)',
		(json.dumps(scoring(other, label, 1)),),
	)


def test_a_tile_has_a_verdict_and_four_probabilities(db):
	dataset = create_dataset(db, create_user(db))
	label = add_labels(db, dataset)['deadwood']
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	scoring_id = start(db, dataset, label, 1)
	for bad, error in (
		({'probs': [0.0, 0.0, 1.5, 0.0]}, psycopg.errors.CheckViolation),
		({'probs': [0.5, 0.5, 0.0]}, psycopg.errors.NotNullViolation),
		({'verdict': 'not_assessable'}, psycopg.errors.InvalidTextRepresentation),
	):
		raises(
			db,
			error,
			'SELECT public.store_patch_quality_tiles(%s, %s::jsonb)',
			(scoring_id, json.dumps([{**tile(0), **bad}])),
		)


def test_a_labels_scorings_go_with_the_label(db):
	dataset = create_dataset(db, create_user(db))
	label = add_labels(db, dataset)['deadwood']
	store(db, dataset, label, [0.5, 0.5])
	db.execute('DELETE FROM public.v2_labels WHERE id=%s', (label,))
	assert db.execute('SELECT count(*) FROM public.v2_patch_quality WHERE label_id=%s', (label,)).fetchone() == (0,)


def test_auditors_read_patch_quality_and_the_owner_does_not(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	scoring_id = store(db, dataset, add_labels(db, dataset)['deadwood'], [0.5])
	for read in (
		'SELECT count(*) FROM public.v2_patch_quality WHERE id=%s',
		'SELECT count(*) FROM public.v2_patch_quality_tiles WHERE scoring_id=%s',
	):
		act_as(db, auditor)
		assert db.execute(read, (scoring_id,)).fetchone() == (1,)
		act_as(db, owner)
		assert db.execute(read, (scoring_id,)).fetchone() == (0,)


def test_the_dataset_counts_the_preferred_labels_tiles_inside_the_aoi(db):
	auditor = create_user(db, can_audit=True)
	dataset = create_dataset(db, create_user(db))
	preferred, combined = add_labels(db, dataset), add_labels(db, dataset, COMBINED)
	# deadwood: two majors and an ok inside the AOI, a major at the AOI edge that does not count
	store(db, dataset, preferred['deadwood'], [0.9, 0.8, 0.1, 0.9], aoi_shares=[1.0, 0.95, 1.0, 0.5])
	store(db, dataset, preferred['forest_cover'], [0.1, 0.1])
	store(db, dataset, combined['deadwood'], [0.9, 0.9, 0.9])
	act_as(db, auditor)
	layers = db.execute(
		'SELECT label_id, layer, model, is_preferred, inside, major FROM audit.patch_quality_layers '
		'WHERE dataset_id=%s ORDER BY label_id',
		(dataset,),
	).fetchall()
	assert layers == [
		(preferred['deadwood'], 'deadwood', 'deadwood_segmentation_v1_moehring', True, 3, 2),
		(preferred['forest_cover'], 'forest_cover', 'treecover_segmentation_oam_tcd', True, 2, 0),
		(combined['deadwood'], 'deadwood', 'deadwood_treecover_combined_v2', False, 3, 3),
	]
	assert db.execute(
		'SELECT deadwood_total, deadwood_major, deadwood_ok, forest_cover_total, forest_cover_major '
		'FROM audit.dataset_outcomes WHERE dataset_id=%s',
		(dataset,),
	).fetchone() == (3, 2, 1, 2, 0)
	assert db.execute(
		'SELECT deadwood_major_share, forest_cover_major_share, major_share FROM audit.review_list WHERE dataset_id=%s',
		(dataset,),
	).fetchone() == (67, 0, 67)
	summary = db.execute('SELECT public.get_dataset_audit_summary(%s)', (dataset,)).fetchone()[0]
	assert (summary['deadwood_total'], summary['deadwood_major']) == (3, 2) and 'deadwood_reasoning' not in summary


def test_auditors_list_a_scorings_tiles_and_get_their_audit_tile(db):
	auditor, someone = create_user(db, can_audit=True), create_user(db)
	dataset = create_dataset(db, create_user(db))
	add_grid(db, dataset, 3)
	scoring_id = store(db, dataset, add_labels(db, dataset)['deadwood'], [0.2, 0.9, 0.5])
	act_as(db, auditor)
	tiles = db.execute(
		'SELECT pixel_x0, verdict::text, tile_id, geometry ->> %s FROM audit.patch_quality_tiles(%s)',
		('type', scoring_id),
	).fetchall()
	assert tiles == [(512, 'major', None, 'Polygon'), (1024, 'ok', None, 'Polygon'), (0, 'ok', None, 'Polygon')]
	tile_id = db.execute('SELECT audit.ensure_tile(%s, 512, 0)', (dataset,)).fetchone()[0]
	assert db.execute('SELECT audit.ensure_tile(%s, 512, 0)', (dataset,)).fetchone()[0] == tile_id
	assert db.execute(
		'SELECT tile_id FROM audit.patch_quality_tiles(%s) WHERE pixel_x0 = 512', (scoring_id,)
	).fetchone() == (tile_id,)
	act_as(db, someone)
	raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT * FROM audit.patch_quality_tiles(%s)', (scoring_id,))
	raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT audit.ensure_tile(%s, 0, 0)', (dataset,))


def test_benchmark_tiles_are_drawn_from_the_preferred_labels_tiles_inside_the_aoi(db):
	dataset = create_dataset(db, create_user(db))
	add_grid(db, dataset, 3)
	labels = add_labels(db, dataset)
	store(db, dataset, labels['deadwood'], [0.2, 0.9, 0.5], aoi_shares=[1.0, 0.5, 1.0])
	act_as(db, create_operator(db))
	drawn = set()
	for _ in range(20):
		rows = db.execute(
			"SELECT dataset_id, tile_id FROM audit.draw_target('deadwood') WHERE dataset_id=%s", (dataset,)
		).fetchall()
		drawn |= {r[1] for r in rows}
	as_admin(db)
	windows = {db.execute('SELECT pixel_x0 FROM audit.tiles WHERE id=%s', (t,)).fetchone()[0] for t in drawn}
	assert windows <= {0, 1024}  # never the tile at the AOI edge
