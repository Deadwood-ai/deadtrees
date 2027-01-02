"""The excluded datasets (audit.excluded_dataset_ids, audit.is_dataset_excluded) are read from people's
reviews alone, because row policies ask on every read (DT-1707). These tests hold them to the evaluation
decision (audit.evaluation_decisions) and hold the decision to what makes that shortcut right: only a
person's review excludes."""

import pytest

from api.tests.db.test_acquisition_date_estimates import (  # noqa: F401
	act_as_anon,
	as_admin,
	create_dataset,
	create_user,
	db,
)
from api.tests.db.test_audit_checks import add_labels
from api.tests.db.test_audit_review import review
from api.tests.db.test_dataset_evaluation import add_ortho, write_gate


def excluded(db, datasets):
	"""The names of the excluded datasets, after checking that the set, the single check and the decision agree."""
	as_admin(db)
	ids = list(datasets.values())
	rows = db.execute(
		"""SELECT d.id, d.id IN (SELECT audit.excluded_dataset_ids()), audit.is_dataset_excluded(d.id),
			coalesce(e.decision = 'exclude', false)
		FROM public.v2_datasets d LEFT JOIN audit.evaluation_decisions e ON e.dataset_id = d.id
		WHERE d.id = ANY(%s)""",
		(ids,),
	).fetchall()
	names = {dataset: name for name, dataset in datasets.items()}
	by_set, by_dataset, by_decision = ({names[row[0]] for row in rows if row[column]} for column in (1, 2, 3))
	assert by_set == by_dataset == by_decision
	assert len(rows) == len(ids)
	return by_set


@pytest.fixture
def datasets(db):
	owner = create_user(db)
	names = (
		'nothing',
		'gate_keeps',
		'gate_reviews',
		'gate_empty',
		'excluded',
		'excluded_gate_keeps',
		'excluded_archived',
		'excluded_then_kept',
		'kept_then_excluded',
		'excluded_other_ortho',
		'excluded_without_ortho',
		'kept',
		'georef_not_passed',
	)
	return {name: create_dataset(db, owner) for name in names}


def decide(db, datasets):
	auditor = create_user(db, can_audit=True)
	for name, dataset in datasets.items():
		if name not in ('nothing', 'excluded_without_ortho'):
			add_ortho(db, dataset)
	write_gate(db, datasets['gate_keeps'], 0.1)
	write_gate(db, datasets['gate_empty'], None, empty=True)
	write_gate(db, datasets['excluded_gate_keeps'], 0.1)
	for name in (
		'gate_reviews',
		'excluded',
		'excluded_then_kept',
		'kept_then_excluded',
		'excluded_other_ortho',
		'kept',
	):
		write_gate(db, datasets[name], 0.9)
	for name in datasets:
		if name.startswith('excluded'):
			review(db, auditor, datasets[name], decision='exclude', exclude_reason='blurry')
	# the newest review counts; both are written in one transaction, so its time is set by hand
	for name, first, last in (
		('excluded_then_kept', None, 'keep'),
		('kept_then_excluded', 'keep', 'exclude'),
		('kept', None, 'keep'),
	):
		if first:
			review(db, auditor, datasets[name], decision=first)
		db.execute(
			"UPDATE audit.dataset_human_reviews SET created_at = now() - interval '1 day' WHERE dataset_id=%s",
			(datasets[name],),
		)
		review(db, auditor, datasets[name], decision=last)
	review(db, auditor, datasets['georef_not_passed'], check='georef', georef_status='not_passed')
	db.execute('UPDATE public.v2_datasets SET archived = true WHERE id=%s', (datasets['excluded_archived'],))
	add_ortho(db, datasets['excluded_other_ortho'], 'b' * 64)


def test_the_excluded_datasets_are_the_ones_the_decision_excludes(db, datasets):
	decide(db, datasets)
	current = {'excluded', 'excluded_gate_keeps', 'excluded_archived', 'kept_then_excluded', 'excluded_without_ortho'}
	assert excluded(db, datasets) == current
	# a new ortho makes the review stale, the reviewed ortho makes it count again
	add_ortho(db, datasets['excluded'], 'c' * 64)
	add_ortho(db, datasets['excluded_without_ortho'])
	assert excluded(db, datasets) == current - {'excluded', 'excluded_without_ortho'}
	add_ortho(db, datasets['excluded'])
	assert excluded(db, datasets) == current - {'excluded_without_ortho'}
	# a dataset that does not exist is not excluded
	assert db.execute('SELECT audit.is_dataset_excluded(-1)').fetchone() == (False,)


def test_a_gate_that_says_exclude_still_excludes_nothing(db, datasets):
	"""Should a gate ever answer exclude, the decision ignores it: a person decides every exclusion."""
	decide(db, datasets)
	before = excluded(db, datasets)
	db.execute(
		"""CREATE OR REPLACE FUNCTION audit.evaluation_gate_output_v1(p_gate public.v2_evaluation_gates, p_ortho_sha256 text)
		RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT '{"status": "exclude"}'::jsonb $$"""
	)
	assert excluded(db, datasets) == before


def test_the_decision_has_no_source_the_excluded_datasets_do_not_read(db):
	"""audit.excluded_dataset_ids and audit.is_dataset_excluded read the reviews only. A new source of the
	decision (a gate v2, an import) fails here: teach both functions about it if it may exclude."""
	assert {
		name
		for (name,) in db.execute(
			"""SELECT DISTINCT d.refobjid::regclass::text FROM pg_rewrite r
			JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass
			WHERE r.ev_class = 'audit.evaluation_decisions'::regclass AND d.refobjid <> r.ev_class"""
		)
	} == {'audit.current_dataset_human_reviews', 'v2_evaluation_gates', 'v2_orthos'}


def test_public_reads_hide_the_excluded_datasets_without_working_out_the_gate(db, datasets):
	"""The gate's output of every scored dataset was worked out on each map tile, label read and archive list."""
	decide(db, datasets)
	hidden = excluded(db, datasets)
	labels = {add_labels(db, dataset)['deadwood']: name for name, dataset in datasets.items()}
	names = {dataset: name for name, dataset in datasets.items()}
	act_as_anon(db)
	assert {
		names[row[0]]
		for row in db.execute('SELECT id FROM public.v2_full_dataset_view_public WHERE id = ANY(%s)', (list(names),))
	} == set(datasets) - hidden
	as_admin(db)
	db.execute(
		"""CREATE OR REPLACE FUNCTION audit.evaluation_gate_output_v1(p_gate public.v2_evaluation_gates, p_ortho_sha256 text)
		RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'gate read'; END $$"""
	)
	act_as_anon(db)
	assert {
		labels[row[0]] for row in db.execute('SELECT id FROM public.v2_labels WHERE id = ANY(%s)', (list(labels),))
	} == set(datasets) - hidden
	db.execute('SELECT count(*) FROM public.public_dataset_archive_items')
	db.execute('SELECT * FROM public.public_home_stats')
	db.execute(
		'SELECT public.get_deadwood_tiles_with_corrections(14, 8547, 5663, %s, 4096, null)', (next(iter(labels)),)
	)
