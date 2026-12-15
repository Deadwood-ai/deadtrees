"""The audit framework (docs/audit-checks.md): audit tiles, the human reviews, the pictures of
reviewed tiles, who may read and write what, the LLM audit's history in audit_legacy and the
patch classifier stage's polygon read. Shared helpers for the audit tests."""

import json

import psycopg
import pytest

from api.tests.db.test_acquisition_date_estimates import (  # noqa: F401
	PROCESSOR_EMAIL,
	act_as,
	act_as_anon,
	as_admin,
	create_dataset,
	create_user,
	db,
	processor_user,
)

SHA = 'a' * 64
# the preferred models (v2_model_preferences): the audit counts their predictions
PREFERRED = {
	'deadwood': {
		'module': 'deadwood_segmentation_v1_moehring',
		'checkpoint_name': 'segformer_b5_full_epoch_100.safetensors',
	},
	'forest_cover': {'module': 'treecover_segmentation_oam_tcd', 'checkpoint_name': 'restor/tcd-segformer-mit-b5'},
}
# the LLM prediction quality audit until DT-1677
LEGACY = ('runs', 'check_versions', 'check_rules', 'tile_vlm_judgements', 'dataset_vlm_judgements', 'images')
TILE_DEG = 0.001
GRID_TILE = (
	'INSERT INTO public.v2_tile_embeddings(dataset_id,geometry,embedding,pixel_x0,pixel_y0,pixel_x1,pixel_y1) '
	'VALUES (%s,%s,array_fill(0,array[1024])::vector,%s,0,%s,512)'
)
TILE_REVIEW = (
	'INSERT INTO audit.tile_human_reviews(dataset_id,tile_id,layer,prediction_label_id,verdict,reviewed_by,in_benchmark) '
	"VALUES (%s,%s,'deadwood',%s,'minor',%s,%s)"
)
IMAGE = (
	'INSERT INTO audit.images(dataset_id,tile_id,prediction_label_id,kind,storage_path,content_type,width,height) '
	"VALUES (%s,%s,%s,%s,%s,'image/png',1024,1024)"
)


def as_worker(db):
	as_admin(db)
	act_as(db, processor_user(db), PROCESSOR_EMAIL)


def create_operator(db):
	user = create_user(db, can_audit=True)
	db.execute('UPDATE public.privileged_users SET can_operate=true WHERE user_id=%s', (user,))
	return user


def raises(db, error, sql, params=()):
	"""The statement fails with error and leaves the transaction usable."""
	db.execute('SAVEPOINT expect_error')
	with pytest.raises(error):
		db.execute(sql, params)
	db.execute('ROLLBACK TO SAVEPOINT expect_error')


def add_labels(db, dataset, config=None):
	"""A deadwood and a forest cover prediction of the dataset (of the preferred models unless
	config is given), as {layer: label id}."""
	as_admin(db)
	owner = db.execute('SELECT user_id FROM public.v2_datasets WHERE id=%s', (dataset,)).fetchone()[0]
	return {
		layer: db.execute(
			'INSERT INTO public.v2_labels(dataset_id,user_id,label_source,label_type,label_data,model_config) '
			"VALUES (%s,%s,'model_prediction','semantic_segmentation',%s,%s::jsonb) RETURNING id",
			(dataset, owner, layer, json.dumps(config or PREFERRED[layer])),
		).fetchone()[0]
		for layer in ('deadwood', 'forest_cover')
	}


def audit_tile(db, user, dataset, x0=0):
	"""The audit tile of the grid tile at window x0, as an auditor about to review it gets it."""
	act_as(db, user)
	tile_id = db.execute('SELECT audit.ensure_tile(%s, %s, 0)', (dataset, x0)).fetchone()[0]
	as_admin(db)
	return tile_id


def envelope(x0, y0=48.0, x1=None, y1=None):
	"""A WKT box from x0 (degrees east), one tile wide and high unless given."""
	x1, y1 = x1 if x1 is not None else x0 + TILE_DEG, y1 if y1 is not None else y0 + TILE_DEG
	return f'SRID=4326;POLYGON(({x0} {y0},{x1} {y0},{x1} {y1},{x0} {y1},{x0} {y0}))'


def pq_inputs(db, tiles=5):
	"""A private dataset with grid tiles in a row eastwards from 7.8, and its deadwood and forest
	predictions (deadwood on the left half of tile 0, a deleted deadwood polygon on tile 1,
	another label's deadwood on tile 2, forest twice over tile 1)."""
	dataset = create_dataset(db, create_user(db), access='private')
	as_admin(db)
	for n in range(tiles):
		db.execute(GRID_TILE, (dataset, envelope(7.8 + n * TILE_DEG), 512 * n, 512 * (n + 1)))
	labels = add_labels(db, dataset)
	other = add_labels(db, dataset)['deadwood']
	for label, geometry, deleted, table in (
		(labels['deadwood'], envelope(7.8, x1=7.8005), False, 'deadwood'),
		(labels['deadwood'], envelope(7.801), True, 'deadwood'),
		(other, envelope(7.802), False, 'deadwood'),
		(labels['forest_cover'], envelope(7.801), False, 'forest_cover'),
		(labels['forest_cover'], envelope(7.801), False, 'forest_cover'),
	):
		db.execute(
			f'INSERT INTO public.v2_{table}_geometries(label_id,geometry,is_deleted) VALUES (%s,%s,%s)',
			(label, geometry, deleted),
		)
	return dataset, labels


# ---------------------------------------------------------------------------
# Tiles, reviews and pictures
# ---------------------------------------------------------------------------


def test_a_tile_is_its_window_and_footprint(db):
	"""A window is a pixel box of one ortho: after a rewrite that moves the image it is another place."""
	auditor = create_user(db, can_audit=True)
	dataset, _ = pq_inputs(db, tiles=1)

	def regrid(x0):
		"""The embedding stage runs again and finds window 0 at x0 degrees east."""
		as_admin(db)
		db.execute(GRID_TILE, (dataset, envelope(x0), 0, 512))
		return audit_tile(db, auditor, dataset)

	first = audit_tile(db, auditor, dataset)
	assert audit_tile(db, auditor, dataset) == first
	assert regrid(7.8001) != first
	assert regrid(7.8) == first
	assert db.execute('SELECT count(*) FROM audit.tiles WHERE dataset_id=%s', (dataset,)).fetchone() == (2,)
	# a window the grid does not have has no tile, and nobody writes tiles directly
	act_as(db, auditor)
	raises(db, psycopg.errors.RaiseException, 'SELECT audit.ensure_tile(%s, 512, 0)', (dataset,))
	raises(db, psycopg.errors.InsufficientPrivilege, 'UPDATE audit.tiles SET mpp=1 WHERE id=%s', (first,))


def test_auditors_read_the_audit_and_other_users_see_nothing(db):
	auditor, stranger = create_user(db, can_audit=True), create_user(db)
	dataset, labels = pq_inputs(db)
	tile_id = audit_tile(db, auditor, dataset)
	act_as(db, auditor)
	db.execute(TILE_REVIEW, (dataset, tile_id, labels['deadwood'], auditor, False))
	db.execute(
		"INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,georef_status) VALUES (%s,'georef','passed')",
		(dataset,),
	)
	as_admin(db)
	db.execute(IMAGE, (dataset, tile_id, None, 'raw', f'audit/tiles/{tile_id}/raw.png'))
	tables = ('tiles', 'tile_human_reviews', 'dataset_human_reviews', 'current_dataset_human_reviews', 'images')
	act_as(db, auditor)
	for table in tables:
		assert db.execute(f'SELECT count(*) > 0 FROM audit.{table} WHERE dataset_id=%s', (dataset,)).fetchone() == (
			True,
		), table
	act_as(db, stranger)
	for table in tables:
		assert db.execute(f'SELECT count(*) FROM audit.{table} WHERE dataset_id=%s', (dataset,)).fetchone() == (0,), (
			table
		)
	act_as_anon(db)
	raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT * FROM audit.tiles')


def test_auditors_add_their_own_reviews_and_only_operators_add_benchmark_labels(db):
	auditor, operator, stranger = create_user(db, can_audit=True), create_operator(db), create_user(db)
	dataset, labels = pq_inputs(db)
	tile_id = audit_tile(db, auditor, dataset)
	review = (
		'INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,decision,reviewed_by,in_benchmark) '
		"VALUES (%s,'dataset_evaluation','keep',%s,%s)"
	)
	act_as(db, auditor)
	db.execute(review, (dataset, auditor, False))
	db.execute(TILE_REVIEW, (dataset, tile_id, labels['deadwood'], auditor, False))
	# not in someone else's name, not as a benchmark label, not without the prediction it showed
	raises(db, psycopg.errors.InsufficientPrivilege, review, (dataset, operator, False))
	raises(db, psycopg.errors.InsufficientPrivilege, review, (dataset, auditor, True))
	raises(db, psycopg.errors.InsufficientPrivilege, TILE_REVIEW, (dataset, tile_id, labels['deadwood'], auditor, True))
	raises(db, psycopg.errors.InsufficientPrivilege, TILE_REVIEW, (dataset, tile_id, None, auditor, False))
	# the evidence key is the database's, and a review is never changed
	raises(
		db,
		psycopg.errors.InsufficientPrivilege,
		"INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,decision,evidence_key) VALUES (%s,'dataset_evaluation','keep','x')",
		(dataset,),
	)
	raises(
		db,
		psycopg.errors.InsufficientPrivilege,
		'UPDATE audit.dataset_human_reviews SET in_benchmark=true WHERE dataset_id=%s',
		(dataset,),
	)
	raises(
		db, psycopg.errors.InsufficientPrivilege, 'DELETE FROM audit.tile_human_reviews WHERE dataset_id=%s', (dataset,)
	)
	act_as(db, operator)
	db.execute(review, (dataset, operator, True))
	db.execute(TILE_REVIEW, (dataset, tile_id, labels['deadwood'], operator, True))
	act_as(db, stranger)
	raises(db, psycopg.errors.InsufficientPrivilege, review, (dataset, stranger, False))
	# reviewed_by defaults to the caller
	act_as(db, auditor)
	db.execute(
		"INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,georef_status) VALUES (%s,'georef','passed')",
		(dataset,),
	)
	as_admin(db)
	assert db.execute(
		"SELECT reviewed_by FROM audit.dataset_human_reviews WHERE dataset_id=%s AND check_key='georef'", (dataset,)
	).fetchone() == (auditor,)


def test_a_review_carries_only_the_columns_of_its_check(db):
	dataset = create_dataset(db, create_user(db))
	as_admin(db)
	for check, columns in (
		('dataset_evaluation', {'georef_status': 'passed'}),
		('dataset_evaluation', {'decision': 'keep', 'exclude_reason': 'blurry'}),
		('georef', {'decision': 'keep'}),
		('acquisition_date', {'georef_status': 'passed'}),
		('prediction_quality', {'decision': 'keep'}),
	):
		names = ','.join(columns)
		raises(
			db,
			psycopg.errors.CheckViolation,
			f'INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,{names}) VALUES (%s,%s{",%s" * len(columns)})',
			(dataset, check, *columns.values()),
		)


def test_a_tile_ticked_into_a_benchmark_keeps_its_frozen_crops(db):
	"""The raw crop, overlays and lossless masks per prediction, stored by the service without a run."""
	operator = create_operator(db)
	dataset, labels = pq_inputs(db)
	tile_id = audit_tile(db, operator, dataset)
	act_as(db, operator)
	db.execute(TILE_REVIEW, (dataset, tile_id, labels['deadwood'], operator, True))
	raises(db, psycopg.errors.InsufficientPrivilege, IMAGE, (dataset, tile_id, None, 'raw', 'audit/tiles/raw.png'))
	as_admin(db)
	for kind, layer in (
		('raw', None),
		('deadwood_overlay', 'deadwood'),
		('deadwood_mask', 'deadwood'),
		('forest_cover_mask', 'forest_cover'),
	):
		db.execute(IMAGE, (dataset, tile_id, labels.get(layer), kind, f'audit/tiles/{tile_id}/{kind}.png'))
	assert db.execute(
		'SELECT count(*) FROM audit.images WHERE tile_id=%s AND run_id IS NULL', (tile_id,)
	).fetchone() == (4,)
	# a file is frozen once, a picture belongs to a tile, and the raw crop to no prediction
	raises(db, psycopg.errors.UniqueViolation, IMAGE, (dataset, tile_id, None, 'raw', f'audit/tiles/{tile_id}/raw.png'))
	raises(db, psycopg.errors.NotNullViolation, IMAGE, (dataset, None, None, 'raw', 'audit/tiles/none.png'))
	raises(
		db, psycopg.errors.CheckViolation, IMAGE, (dataset, tile_id, labels['deadwood'], 'raw', 'audit/tiles/label.png')
	)


# ---------------------------------------------------------------------------
# Access
# ---------------------------------------------------------------------------


def test_read_policies_evaluate_access_once_per_statement(db):
	"""A bare function call in USING runs per row; over large tables that hit the statement timeout (DT-1532)."""
	policies = db.execute(
		'SELECT tablename, policyname, qual FROM pg_policies '
		"WHERE (schemaname='audit' OR tablename IN ('v2_patch_quality','v2_patch_quality_tiles')) "
		"AND cmd IN ('SELECT','ALL','UPDATE') AND qual <> 'true'"
	).fetchall()
	assert len(policies) >= 9
	assert [(table, name) for table, name, qual in policies if not qual.startswith('( SELECT ')] == []


def test_analyst_reads_every_audit_table_and_view_without_writing(db):
	auditor = create_user(db, can_audit=True)
	dataset, labels = pq_inputs(db)
	tile_id = audit_tile(db, auditor, dataset)
	act_as(db, auditor)
	db.execute(TILE_REVIEW, (dataset, tile_id, labels['deadwood'], auditor, False))
	as_admin(db)
	relations = [
		r[0]
		for r in db.execute(
			"SELECT relname FROM pg_class WHERE relnamespace='audit'::regnamespace AND relkind IN ('r','v')"
		)
	]
	assert {
		'dataset_human_reviews',
		'tile_human_reviews',
		'dataset_outcomes',
		'evaluation_decisions',
		'patch_quality_layers',
	} <= set(relations)
	db.execute('SET SESSION AUTHORIZATION team_analyst')
	for relation in relations:
		db.execute(f'SELECT * FROM audit.{relation} LIMIT 1').fetchall()
	assert db.execute('SELECT count(*) FROM audit.tile_human_reviews WHERE dataset_id=%s', (dataset,)).fetchone() == (
		1,
	)
	raises(
		db, psycopg.errors.InsufficientPrivilege, 'DELETE FROM audit.tile_human_reviews WHERE dataset_id=%s', (dataset,)
	)
	raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT audit.ensure_tile(%s, 0, 0)', (dataset,))


def test_the_llm_audit_is_history_in_audit_legacy_that_only_analysts_read(db):
	"""Its runs, versions, rules, verdicts and every image row moved unchanged (DT-1677); the live
	audit.images keeps the pictures of tiles a person reviewed."""
	assert [
		db.execute(
			'SELECT to_regclass(%s) IS NOT NULL, to_regclass(%s) IS NOT NULL', (f'audit_legacy.{t}', f'audit.{t}')
		).fetchone()
		for t in LEGACY
	] == [(True, False)] * 5 + [(True, True)]
	assert db.execute(
		'SELECT count(*) FROM audit.images i WHERE NOT EXISTS (SELECT 1 FROM audit.tile_human_reviews h WHERE h.tile_id = i.tile_id)'
	).fetchone() == (0,)
	for user in (create_user(db, can_audit=True), create_operator(db)):
		act_as(db, user)
		for table in LEGACY:
			raises(db, psycopg.errors.InsufficientPrivilege, f'SELECT * FROM audit_legacy.{table}')
	as_admin(db)
	db.execute('SET SESSION AUTHORIZATION team_analyst')
	for table in LEGACY:
		db.execute(f'SELECT * FROM audit_legacy.{table} LIMIT 1').fetchall()


def test_the_old_objects_are_gone(db):
	assert (
		db.execute(
			"SELECT to_regclass('audit.assessments'), to_regclass('audit.crops'), to_regclass('audit.benchmarks'),"
			" to_regclass('audit.image_hashes'), to_regclass('public.dataset_audit_suggestions'), to_regclass('audit.dataset_results'),"
			" to_regtype('audit.check_mode'), to_regtype('audit.assessor_kind'),"
			" to_regprocedure('audit.store_dataset_evaluation(bigint,jsonb)'), to_regprocedure('audit.benchmark_split(bigint)')"
		).fetchone()
		== (None,) * 10
	)
	# the LLM audit's run machinery (DT-1677)
	assert (
		db.execute(
			"SELECT to_regclass('audit.current_runs'), to_regclass('audit.tile_calls'),"
			" to_regprocedure('audit.finish_run(bigint,jsonb)'), to_regprocedure('audit.queue_runs(text,bigint[],text,boolean)'),"
			" to_regprocedure('audit.activate_version(bigint)'), to_regprocedure('audit.activate_rules(bigint)'),"
			" to_regprocedure('audit.prediction_quality_candidates(bigint,jsonb,integer,double precision)'),"
			" to_regprocedure('audit.prediction_quality_cover(bigint,jsonb)')"
		).fetchone()
		== (None,) * 8
	)
	assert db.execute('SELECT enum_range(NULL::audit.verdict)::text[]').fetchone() == (
		['ok', 'minor', 'major', 'ambiguous', 'not_assessable'],
	)


# ---------------------------------------------------------------------------
# The patch classifier stage's polygon read (DT-1619)
# ---------------------------------------------------------------------------


def pq_polygons(db, label, boxes):
	return db.execute('SELECT audit.prediction_quality_polygons(%s,%s)', (label, json.dumps(boxes))).fetchone()[0]


def test_the_polygons_of_a_prediction_are_cut_to_each_box(db):
	dataset, labels = pq_inputs(db)
	as_worker(db)
	tile0, tile1, tile2, far = ([7.8 + n * TILE_DEG, 48.0, 7.8 + (n + 1) * TILE_DEG, 48.001] for n in (0, 1, 2, 9))
	half, deleted, other, nothing = pq_polygons(db, labels['deadwood'], [tile0, tile1, tile2, far])
	assert len(half) == 1 and deleted == other == nothing == []
	xs = {x for x, _ in half[0]['coordinates'][0]}
	assert xs == {7.8, 7.8005}
	# cut to the box: the left quarter of tile 0 holds the left quarter of the polygon
	(quarter,) = pq_polygons(db, labels['deadwood'], [[7.8, 48.0, 7.80025, 48.001]])[0]
	assert {x for x, _ in quarter['coordinates'][0]} == {7.8, 7.80025}
	forest = pq_polygons(db, labels['forest_cover'], [tile1])
	assert len(forest[0]) == 2 and pq_polygons(db, labels['deadwood'], []) == []


def test_an_invalid_prediction_polygon_is_cut_as_its_repaired_shape(db):
	"""A small self-intersecting polygon whose spike crosses the box edge came out as nearly the
	whole box (DT-1647): it is repaired before the cut, so it covers its own share."""
	_, labels = pq_inputs(db)
	as_admin(db)
	# a square of 0.2 x 0.2 tiles with a self-crossing spike out of the box's east edge
	spike = 'POLYGON(({0} 48.0004, {1} 48.0004, {1} 48.0006, {2} 48.0005, {1} 48.00055, {0} 48.0006, {0} 48.0004))'
	for table, x in (('deadwood', 7.803), ('forest_cover', 7.804)):
		wkt = spike.format(x + 0.0004, x + 0.0006, x + 0.0012)
		db.execute(
			f'INSERT INTO public.v2_{table}_geometries(label_id,geometry) VALUES (%s,ST_GeomFromText(%s,4326))',
			(labels[table], wkt),
		)
		assert db.execute('SELECT ST_IsValid(ST_GeomFromText(%s,4326))', (wkt,)).fetchone() == (False,)
	for layer, x in (('deadwood', 7.803), ('forest_cover', 7.804)):
		as_worker(db)
		(pieces,) = pq_polygons(db, labels[layer], [[x, 48.0, x + TILE_DEG, 48.001]])
		as_admin(db)
		(share,) = db.execute(
			'SELECT sum(ST_Area(ST_GeomFromGeoJSON(p))) / %s FROM jsonb_array_elements(%s::jsonb) p',
			(TILE_DEG**2, json.dumps(pieces)),
		).fetchone()
		assert 0.04 < share < 0.06


def test_only_the_processor_and_analysts_read_the_prediction_polygons(db):
	_, labels = pq_inputs(db)
	box = [[7.8, 48.0, 7.801, 48.001]]
	read = 'SELECT audit.prediction_quality_polygons(%s,%s)'
	for user in (create_user(db, can_audit=True), create_operator(db)):
		act_as(db, user)
		raises(db, psycopg.errors.InsufficientPrivilege, read, (labels['deadwood'], json.dumps(box)))
	act_as_anon(db)
	raises(db, psycopg.errors.InsufficientPrivilege, read, (labels['deadwood'], json.dumps(box)))
	# the analyst's benchmark runs of the stage read the same way
	as_admin(db)
	db.execute('SET SESSION AUTHORIZATION team_analyst')
	assert len(pq_polygons(db, labels['deadwood'], box)[0]) == 1
