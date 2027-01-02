"""Georeferencing checks: access, the decision invariant, and the check output in the audit."""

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

RESULT = 'SELECT georef_status, georef_source, review_required FROM audit.dataset_outcomes WHERE dataset_id=%s'


def reference(p90, inliers=500, inlier_fraction=0.9, cells=12, provider='esri'):
	"""A reference's evidence; the processor's flags and vote are left out: the audit does not read them."""
	return {'provider': provider, 'inliers': inliers, 'inlier_fraction': inlier_fraction, 'cells': cells, 'p90_m': p90}


def check_json(dataset, decision, level, p90=None, refs=None, reason=None):
	if refs is None:
		# an uncertain check: its one reference has plenty of matches, bunched in two grid cells
		refs = [reference(p90 or 14.0, cells=2 if decision == 'uncertain' else 12)]
	return {
		'dataset_id': dataset,
		'model_version': 'romav2.0.1',
		'rules_version': 'georef-rules-v1',
		'decision': decision,
		'evidence_level': level,
		'reason': reason or ('unstable_near_threshold' if decision == 'uncertain' else 'references_agree'),
		'p90_m': p90,
		'reference_evidence': refs,
	}


def write_check(db, dataset, decision, level, p90=None, refs=None, reason=None):
	"""Store a check the way the processor stage does."""
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	db.execute(
		'SELECT public.store_georef_check(%s::jsonb)',
		(json.dumps(check_json(dataset, decision, level, p90, refs, reason)),),
	)
	as_admin(db)


def georef_output(db, dataset):
	return db.execute(
		'SELECT georef_status, georef_offset_m, review_required FROM audit.dataset_outcomes WHERE dataset_id=%s',
		(dataset,),
	).fetchone()


def test_the_check_stores_only_its_row_and_the_audit_reads_it(db):
	dataset = create_dataset(db, create_user(db))
	write_check(db, dataset, 'uncertain', 'conflict')
	assert db.execute(RESULT, (dataset,)).fetchone() == ('needs_review', 'check', ['georef'])
	# a rerun replaces the row; the output is worked out again at once
	write_check(db, dataset, 'good', 'strong', 2.7)
	assert db.execute(RESULT, (dataset,)).fetchone() == ('estimated', 'check', [])
	assert db.execute('SELECT count(*) FROM public.v2_georef_checks WHERE dataset_id=%s', (dataset,)).fetchone() == (1,)


def test_the_check_estimates_an_offset_and_judges_none(db):
	dataset = create_dataset(db, create_user(db))
	# far over 15 m is an estimate too, not a verdict
	write_check(db, dataset, 'poor', 'strong', 22.6, refs=[reference(22.6)])
	assert georef_output(db, dataset) == ('estimated', 22.6, [])
	# 15426: the processor called it uncertain (one reference flips across 15 m under its
	# holdouts); the offset is the median of the references that matched well
	refs = [
		reference(31.0, provider='esri_clarity'),
		reference(5.0, provider='esri'),
		reference(3.0, provider='bing'),
		reference(8.0, provider='dop'),
		reference(80.0, inliers=40, provider='yandex'),  # too few matches: does not count
	]
	write_check(db, dataset, 'uncertain', 'conflict', 6.5, refs=refs)
	assert georef_output(db, dataset) == ('estimated', 6.5, [])


def test_plenty_of_poor_matches_need_a_person(db):
	dataset = create_dataset(db, create_user(db))
	# plenty of matches, but inconsistent or bunched in one corner: no estimate
	refs = [reference(9.0, inlier_fraction=0.3), reference(30.0, cells=2, provider='bing')]
	write_check(db, dataset, 'uncertain', 'insufficient', refs=refs, reason='no_qualified_reference')
	assert georef_output(db, dataset) == ('needs_review', None, ['georef'])


def test_no_reference_imagery_is_said_and_needs_no_review(db):
	dataset = create_dataset(db, create_user(db))
	write_check(db, dataset, 'uncertain', 'insufficient', refs=[], reason='no_qualified_reference')
	assert georef_output(db, dataset) == ('no_reference', None, [])
	# a reference with few matches is no reference either
	write_check(
		db, dataset, 'uncertain', 'insufficient', refs=[reference(None, inliers=12, inlier_fraction=0.2, cells=1)]
	)
	assert georef_output(db, dataset) == ('no_reference', None, [])


def test_the_stored_output_follows_the_check_whoever_writes_it(db):
	"""v2_georef_checks.audit_output is always audit.georef_output_v1 of the row; no writer sets it."""
	dataset = create_dataset(db, create_user(db))
	stored = 'SELECT audit_output, audit_output = audit.georef_output_v1(c) FROM public.v2_georef_checks c WHERE dataset_id=%s'
	made_up = {'audit_output': {'status': 'estimated', 'offset_m': 99}}
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	# a first check and a rerun, each bringing its own output: the row's is worked out all the same
	for decision, level, p90, output in (
		('uncertain', 'conflict', None, {'status': 'needs_review', 'offset_m': None}),
		('good', 'strong', 2.7, {'status': 'estimated', 'offset_m': 2.7}),
	):
		check = check_json(dataset, decision, level, p90) | made_up
		db.execute('SELECT public.store_georef_check(%s::jsonb)', (json.dumps(check),))
		assert db.execute(stored, (dataset,)).fetchone() == (output, True)
	# nor can the processor change the output alone, which would pass a check no one reviewed
	db.execute(
		'UPDATE public.v2_georef_checks SET audit_output=%s::jsonb WHERE dataset_id=%s',
		(json.dumps({'status': 'passed', 'offset_m': 0}), dataset),
	)
	assert db.execute(stored, (dataset,)).fetchone() == ({'status': 'estimated', 'offset_m': 2.7}, True)
	as_admin(db)
	db.execute("UPDATE public.v2_georef_checks SET reference_evidence='[]' WHERE dataset_id=%s", (dataset,))
	assert db.execute(stored, (dataset,)).fetchone() == ({'status': 'no_reference', 'offset_m': None}, True)
	db.execute(
		"UPDATE public.v2_georef_checks SET decision='unavailable', evidence_level='unavailable' WHERE dataset_id=%s",
		(dataset,),
	)
	assert db.execute(stored, (dataset,)).fetchone() == ({'status': 'unavailable', 'offset_m': None}, True)


def test_the_review_list_filters_and_sorts_without_reading_evidence(db):
	"""The list's filters read every dataset, so they call neither function that loads a whole row:
	the references' evidence and the gate's views are tens of kB per dataset."""
	act_as(db, create_user(db, can_audit=True))
	for query in (
		"SELECT count(*) FROM audit.review_list WHERE review_required <> '{}'",
		"SELECT count(*) FROM audit.review_list WHERE georef_status = 'estimated'",
		'SELECT dataset_id FROM audit.review_list ORDER BY georef_offset_m DESC NULLS LAST LIMIT 50',
		'SELECT dataset_id FROM audit.review_list ORDER BY evaluation_score DESC NULLS LAST LIMIT 50',
	):
		plan = json.dumps(db.execute(f'EXPLAIN (VERBOSE, FORMAT JSON) {query}').fetchone()[0])
		assert 'v2_georef_checks' in plan or 'v2_evaluation_gates' in plan
		for loads_the_row in ('georef_output_v1', 'evaluation_gate_output_v1'):
			assert loads_the_row not in plan, (query, loads_the_row)


def test_older_processors_sending_a_suggestion_fail_loudly(db):
	dataset = create_dataset(db, create_user(db))
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	with pytest.raises(psycopg.errors.UndefinedFunction):
		db.execute(
			'SELECT public.store_georef_check(%s::jsonb, NULL::jsonb, %s)',
			(json.dumps(check_json(dataset, 'good', 'strong', 2.0)), 'upload'),
		)


def test_read_access_follows_dataset_visibility_and_only_the_processor_writes(db):
	owner = create_user(db)
	public, private = create_dataset(db, owner), create_dataset(db, create_user(db), access='private')
	unchecked = create_dataset(db, owner)
	write_check(db, public, 'good', 'qualified', 4.0)
	write_check(db, private, 'poor', 'qualified', 30.0)

	act_as_anon(db)
	assert {
		r[0]
		for r in db.execute(
			'SELECT dataset_id FROM public.v2_georef_checks WHERE dataset_id IN (%s,%s)', (public, private)
		)
	} == {public}
	act_as(db, owner)
	assert (
		db.execute('UPDATE public.v2_georef_checks SET decision=%s WHERE dataset_id=%s', ('poor', public)).rowcount == 0
	)
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		db.execute(
			"INSERT INTO public.v2_georef_checks(dataset_id,model_version,rules_version,decision,evidence_level,reason) VALUES (%s,'x','x','good','strong','x')",
			(unchecked,),
		)


def test_uncertain_decisions_carry_an_uncertain_evidence_level(db):
	dataset = create_dataset(db, create_user(db))
	with pytest.raises(psycopg.errors.CheckViolation):
		write_check(db, dataset, 'uncertain', 'strong')


def test_a_failed_store_changes_nothing(db):
	dataset = create_dataset(db, create_user(db))
	write_check(db, dataset, 'poor', 'strong', 22.6)
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	db.execute('SAVEPOINT broken')
	with pytest.raises(psycopg.errors.CheckViolation):
		# an invalid check aborts the whole call, so the run is not stored alone
		db.execute(
			'SELECT public.store_georef_check(%s::jsonb)',
			(json.dumps(check_json(dataset, 'uncertain', 'strong')),),
		)
	db.execute('ROLLBACK TO SAVEPOINT broken')
	as_admin(db)
	assert db.execute('SELECT decision FROM public.v2_georef_checks WHERE dataset_id=%s', (dataset,)).fetchone() == (
		'poor',
	)


def test_only_the_processor_stores_checks(db):
	dataset = create_dataset(db, create_user(db))
	act_as(db, create_user(db, can_audit=True))
	with pytest.raises(psycopg.errors.InsufficientPrivilege):
		db.execute(
			'SELECT public.store_georef_check(%s::jsonb)',
			(json.dumps(check_json(dataset, 'good', 'strong', 2.0)),),
		)


@pytest.mark.parametrize('task_type', ['georef_check_v1', 'georef_check_v2'])
def test_each_check_version_is_a_known_stage_that_redoes_the_shared_done_flag(db, task_type):
	as_admin(db)
	assert db.execute(
		'SELECT public.factory_stage_position(%s), public.factory_failure_stage(%s, null)', (task_type, task_type)
	).fetchone() == (12, 'georef_check')
	owner = create_user(db)
	dataset = create_dataset(db, owner)
	db.execute(
		'INSERT INTO public.v2_statuses(dataset_id,has_error,is_georef_check_done,is_cog_done) VALUES (%s,true,true,true)',
		(dataset,),
	)
	act_as(db, owner)
	db.execute('SELECT public.requeue_dataset_processing(%s, %s)', (dataset, [task_type]))
	as_admin(db)
	assert db.execute(
		'SELECT is_georef_check_done, is_cog_done FROM public.v2_statuses WHERE dataset_id=%s', (dataset,)
	).fetchone() == (False, True)


def queue_retry(db, dataset, attempt=1, delay="interval '1 hour'"):
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	db.execute(f"SELECT public.queue_georef_retry(%s, 'georef_check_v2', %s, now() + {delay})", (dataset, attempt))
	as_admin(db)


def waiting(db, dataset):
	return db.execute(
		'SELECT task_types, priority, attempt FROM public.v2_queue WHERE dataset_id=%s ORDER BY id', (dataset,)
	).fetchall()


def test_a_retry_waits_out_of_sight_of_the_workers_and_is_queued_once(db):
	dataset = create_dataset(db, create_user(db))
	queue_retry(db, dataset, attempt=2)
	queue_retry(db, dataset, attempt=2)  # a repeat changes nothing
	assert waiting(db, dataset) == [(['georef_check_v2'], 1, 2)]
	visible = 'SELECT count(*) FROM public.v2_queue_positions WHERE dataset_id=%s'
	assert db.execute(visible, (dataset,)).fetchone() == (0,)
	db.execute("UPDATE public.v2_queue SET not_before = now() - interval '1 minute' WHERE dataset_id=%s", (dataset,))
	assert db.execute('SELECT attempt FROM public.v2_queue_positions WHERE dataset_id=%s', (dataset,)).fetchone() == (
		2,
	)


def test_only_the_processor_queues_retries_and_only_of_the_georeferencing_check(db):
	dataset = create_dataset(db, create_user(db))
	act_as(db, create_user(db, can_audit=True))
	with pytest.raises(psycopg.errors.InsufficientPrivilege), db.transaction():
		db.execute("SELECT public.queue_georef_retry(%s, 'georef_check_v2', 1, now())", (dataset,))
	as_admin(db)
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	with pytest.raises(psycopg.errors.InvalidParameterValue):
		db.execute("SELECT public.queue_georef_retry(%s, 'cog', 1, now())", (dataset,))


def test_a_requeue_keeps_a_waiting_retry_unless_it_runs_the_check(db):
	owner = create_user(db)
	dataset = create_dataset(db, owner)
	queue_retry(db, dataset)
	act_as(db, owner)
	db.execute("SELECT public.requeue_dataset_processing(%s, array['thumbnail'])", (dataset,))
	as_admin(db)
	assert [r[0] for r in waiting(db, dataset)] == [['georef_check_v2'], ['thumbnail']]
	act_as(db, owner)
	db.execute("SELECT public.requeue_dataset_processing(%s, array['georef_check_v2'])", (dataset,))
	as_admin(db)
	# the retry is gone; the check joins the waiting task
	assert waiting(db, dataset) == [(['thumbnail', 'georef_check_v2'], 2, 0)]


def test_an_unavailable_check_never_replaces_a_check_and_shows_as_unavailable(db):
	unavailable = {'decision': 'unavailable', 'evidence_level': 'unavailable', 'reason': 'references_unavailable'}

	def store(dataset, row):
		act_as(db, processor_user(db), PROCESSOR_EMAIL)
		db.execute(
			'SELECT public.store_georef_check(%s::jsonb)',
			(json.dumps({**check_json(dataset, 'good', 'strong', 3.0), **row}),),
		)
		as_admin(db)

	checked = create_dataset(db, create_user(db))
	write_check(db, checked, 'good', 'strong', 3.0)
	store(checked, unavailable)
	assert georef_output(db, checked) == ('estimated', 3.0, [])

	unchecked = create_dataset(db, create_user(db))
	store(unchecked, {**unavailable, 'reference_evidence': [], 'p90_m': None})
	assert georef_output(db, unchecked) == ('unavailable', None, [])
	with pytest.raises(psycopg.errors.CheckViolation):
		store(unchecked, {'decision': 'unavailable', 'evidence_level': 'strong'})
