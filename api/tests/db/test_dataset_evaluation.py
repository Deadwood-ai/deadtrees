"""The dataset evaluation is the evaluation gate (docs/evaluation-gate.md): the processor stores one
score per dataset in v2_evaluation_gates, audit.evaluation_gate_output_v1 keeps it or sends it to
review, and people decide every exclusion. Shared helpers for the gate's rows."""

import json

import psycopg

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
from api.tests.db.test_audit_checks import SHA, create_operator, raises

THRESHOLDS = {'85': 0.448, '90': 0.415, '95': 0.388}
OUTPUT = (
	"SELECT x ->> 'status', x ->> 'why', (x ->> 'threshold')::float, (x ->> 'target')::integer "
	'FROM public.v2_evaluation_gates g LEFT JOIN public.v2_orthos o ON o.dataset_id = g.dataset_id '
	'CROSS JOIN LATERAL audit.evaluation_gate_output_v1(g, o.sha256) x WHERE g.dataset_id=%s'
)
REVIEW = 'INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,decision,reviewed_by,in_benchmark) VALUES (%s,%s,%s,%s,%s)'


def add_ortho(db, dataset, sha=SHA):
	as_admin(db)
	db.execute(
		'INSERT INTO public.v2_orthos (dataset_id,ortho_file_name,version,ortho_file_size,bbox,sha256,ortho_upload_runtime) '
		"VALUES (%s,'o.tif',1,1,'BOX(7.80 48.00,7.81 48.01)',%s,0.1) "
		'ON CONFLICT (dataset_id) DO UPDATE SET sha256=excluded.sha256',
		(dataset, sha),
	)


def gate_json(dataset, score, sha=SHA, empty=False, thresholds=THRESHOLDS, views=None, folder='a'):
	if views is None:
		views = (
			[]
			if score is None
			else [{'kind': 'patch', 'score': score, 'depth': 0.5, 'window': [0, 0, 320, 320], 'image': None}]
		)
	return {
		'dataset_id': dataset,
		'model_version': 'simple_b16_nocrop_mean@2026-12-08',
		'ortho_sha256': sha,
		'score': score,
		'thresholds': thresholds,
		'empty': empty,
		'overview_path': f'audit/evaluation_gate/{dataset}/{folder}/overview.jpg',
		'views': views,
		'metadata': {'device': 'cpu'},
	}


def write_gate(db, dataset, score, sha=SHA, ortho=True, replace=True, **columns):
	"""Store a gate row the way the processor stage does (an import passes replace=False); ortho: the
	dataset's ortho is the one scored. Returns the function's {stored, replaced_overview_path}."""
	if ortho:
		add_ortho(db, dataset, sha)
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	stored = db.execute(
		'SELECT public.store_evaluation_gate(%s::jsonb, %s)',
		(json.dumps(gate_json(dataset, score, sha, **columns)), replace),
	).fetchone()[0]
	as_admin(db)
	return stored


def output(db, dataset):
	as_admin(db)
	return db.execute(OUTPUT, (dataset,)).fetchone()


def decision(db, dataset):
	as_admin(db)
	return db.execute(
		'SELECT decision::text, source FROM audit.evaluation_decisions WHERE dataset_id=%s', (dataset,)
	).fetchone()


def outcome(db, dataset, *columns):
	as_admin(db)
	return db.execute(
		f'SELECT {", ".join(columns)} FROM audit.dataset_outcomes WHERE dataset_id=%s', (dataset,)
	).fetchone()


def test_only_the_processor_stores_a_gate_and_a_rerun_replaces_it(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	for user in (owner, auditor, create_operator(db)):
		act_as(db, user)
		raises(
			db,
			psycopg.errors.InsufficientPrivilege,
			'SELECT public.store_evaluation_gate(%s::jsonb)',
			(json.dumps(gate_json(dataset, 0.1)),),
		)
		raises(db, psycopg.errors.InsufficientPrivilege, 'DELETE FROM public.v2_evaluation_gates')
	assert write_gate(db, dataset, 0.9) == {'stored': True, 'replaced_overview_path': None}
	# a rerun replaces the row and names the images of the row it replaced, so the stage removes them
	assert write_gate(db, dataset, 0.2, sha='b' * 64, folder='b') == {
		'stored': True,
		'replaced_overview_path': f'audit/evaluation_gate/{dataset}/a/overview.jpg',
	}
	assert db.execute(
		'SELECT round(score::numeric, 4)::float, ortho_sha256, metadata FROM public.v2_evaluation_gates WHERE dataset_id=%s',
		(dataset,),
	).fetchall() == [(0.2, 'b' * 64, {'device': 'cpu'})]
	# a score is a probability, and only an empty or unread COG goes without one
	act_as(db, processor_user(db), PROCESSOR_EMAIL)
	for gate in (gate_json(dataset, 1.5), gate_json(dataset, None, views=gate_json(dataset, 0.5)['views'])):
		raises(db, psycopg.errors.CheckViolation, 'SELECT public.store_evaluation_gate(%s::jsonb)', (json.dumps(gate),))


def test_an_import_stores_only_where_the_dataset_has_no_row(db):
	"""replace=False (scripts/import_evaluation_gates.py): a row the stage stored meanwhile stays as it is."""
	scored, new = create_dataset(db, create_user(db)), create_dataset(db, create_user(db))
	write_gate(db, scored, 0.9, folder='stage')
	row = 'SELECT round(score::numeric, 4)::float, overview_path, updated_at FROM public.v2_evaluation_gates WHERE dataset_id=%s'
	before = db.execute(row, (scored,)).fetchone()
	assert write_gate(db, scored, 0.1, replace=False, folder='import') == {
		'stored': False,
		'replaced_overview_path': None,
	}
	assert (
		db.execute(row, (scored,)).fetchone()
		== before
		== (0.9, f'audit/evaluation_gate/{scored}/stage/overview.jpg', before[2])
	)
	assert write_gate(db, new, 0.1, replace=False, folder='import') == {'stored': True, 'replaced_overview_path': None}
	assert db.execute(row, (new,)).fetchone()[:2] == (0.1, f'audit/evaluation_gate/{new}/import/overview.jpg')
	# an import is the processor's write too
	act_as(db, create_user(db, can_audit=True))
	raises(
		db,
		psycopg.errors.InsufficientPrivilege,
		'SELECT public.store_evaluation_gate(%s::jsonb, false)',
		(json.dumps(gate_json(new, 0.1)),),
	)


def test_auditors_read_the_gate_and_its_owner_does_not(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	dataset = create_dataset(db, owner)
	write_gate(db, dataset, 0.6)
	read = 'SELECT count(*) FROM public.v2_evaluation_gates WHERE dataset_id=%s'
	act_as(db, auditor)
	assert db.execute(read, (dataset,)).fetchone() == (1,)
	act_as(db, owner)
	assert db.execute(read, (dataset,)).fetchone() == (0,)
	act_as_anon(db)
	raises(db, psycopg.errors.InsufficientPrivilege, read, (dataset,))


def test_the_gate_keeps_under_the_threshold_and_sends_everything_else_to_review(db):
	owner = create_user(db)
	cases = {
		'below_threshold': {'score': 0.2},
		'at_or_above_threshold': {'score': THRESHOLDS['90']},  # the threshold itself is reviewed
		'empty': {'score': None, 'empty': True},
		'unscored': {'score': None},
		'no_threshold': {'score': 0.2, 'thresholds': {'95': 0.388}},
	}
	for why, columns in cases.items():
		dataset = create_dataset(db, owner)
		write_gate(db, dataset, **columns)
		status = 'keep' if why == 'below_threshold' else 'review'
		threshold = None if why == 'no_threshold' else THRESHOLDS['90']
		assert output(db, dataset) == (status, why, threshold, 90), why
		assert outcome(
			db, dataset, 'evaluation_decision', 'round(evaluation_score::numeric, 4)::float', 'review_required'
		) == (
			'keep' if status == 'keep' else None,
			columns['score'],
			[] if status == 'keep' else ['evaluation'],
		), why
		# the Audit Review reads the gate's output with the outcome
		assert outcome(db, dataset, "evaluation_gate ->> 'status'", "evaluation_gate ->> 'why'") == (status, why), why
	# without a gate row there is no output and nothing to review
	dataset = create_dataset(db, owner)
	assert outcome(db, dataset, 'evaluation_gate', 'evaluation_score', 'review_required') == (None, None, [])
	# a gate of an earlier ortho decides nothing until the stage scores the new one
	write_gate(db, dataset, 0.2)
	add_ortho(db, dataset, 'c' * 64)
	assert output(db, dataset)[:2] == ('review', 'other_ortho')
	assert outcome(db, dataset, 'evaluation_decision', 'review_required') == (None, ['evaluation'])
	write_gate(db, dataset, 0.2, sha='c' * 64)
	assert outcome(db, dataset, 'evaluation_decision', 'review_required') == ('keep', [])


def test_people_decide_every_exclusion_and_the_gate_only_keeps(db):
	"""A person's review of the present ortho, then the gate."""
	auditor, owner = create_user(db, can_audit=True), create_user(db)
	gate_keeps, gate_reviews, reviewed, nothing = (create_dataset(db, owner) for _ in range(4))
	write_gate(db, gate_keeps, 0.1)
	write_gate(db, gate_reviews, 0.9)
	write_gate(db, reviewed, 0.1)
	act_as(db, auditor)
	db.execute(REVIEW, (reviewed, 'dataset_evaluation', 'exclude', auditor, False))
	assert [decision(db, d) for d in (gate_keeps, gate_reviews, reviewed, nothing)] == [
		('keep', 'check'),
		# the gate's review decides nothing: a person does
		(None, None),
		# the gate's keep never puts back a dataset a person excluded
		('exclude', 'reviewer'),
		None,
	]
	assert outcome(db, gate_reviews, 'review_required') == (['evaluation'],)
	ids = [gate_keeps, gate_reviews, reviewed, nothing]
	assert db.execute(
		'SELECT array_agg(i ORDER BY i) FROM audit.excluded_dataset_ids() i WHERE i = ANY(%s)', (ids,)
	).fetchone() == ([reviewed],)
	# nothing the gate stores ever excludes
	assert db.execute(
		"SELECT count(*) FROM audit.evaluation_decisions WHERE source='check' AND decision IS DISTINCT FROM 'keep'"
	).fetchone() == (0,)


def test_a_review_answers_the_gate_until_the_ortho_changes(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	write_gate(db, dataset, 0.8)
	assert decision(db, dataset) == (None, None)
	assert outcome(db, dataset, 'review_required') == (['evaluation'],)
	act_as(db, auditor)
	db.execute(
		"INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,decision,cog_issue) VALUES (%s,'dataset_evaluation','keep',true)",
		(dataset,),
	)
	assert outcome(db, dataset, 'review_required', 'evaluation_decision', 'evaluation_source', 'cog_issue') == (
		[],
		'keep',
		'reviewer',
		True,
	)
	# a new ortho: the review stops counting, and the gate scored the old one
	add_ortho(db, dataset, 'd' * 64)
	assert outcome(db, dataset, 'review_required', 'evaluation_decision', 'cog_issue') == (['evaluation'], None, None)


def test_the_decision_is_read_without_the_gates_output(db):
	"""The output loads the gate row's views, tens of kB per dataset; the dataset views need only the word."""
	as_admin(db)
	read = 'EXPLAIN (VERBOSE, FORMAT JSON) SELECT {} FROM audit.evaluation_decisions'
	plan = json.dumps(db.execute(read.format('dataset_id, decision, source')).fetchone()[0])
	assert 'v2_evaluation_gates' in plan
	assert 'evaluation_gate_output_v1' not in plan and 'evaluation_gate_call_v1' not in plan, 'the rule is inlined'
	assert 'evaluation_gate_output_v1' in json.dumps(db.execute(read.format('output')).fetchone()[0])


def test_an_owner_reads_only_their_own_decisions_one_by_one(db):
	"""internal.audit_decisions: audit readers all, an owner their own, everyone else none."""
	owner, other, nobody, auditor = *(create_user(db) for _ in range(3)), create_user(db, can_audit=True)
	kept, reviewed, excluded, stale, foreign = (create_dataset(db, u) for u in (owner, owner, owner, owner, other))
	for dataset, score in ((kept, 0.1), (reviewed, 0.9), (excluded, 0.1), (stale, 0.1), (foreign, 0.1)):
		write_gate(db, dataset, score)
	act_as(db, auditor)
	for dataset in (excluded, stale):
		db.execute(REVIEW, (dataset, 'dataset_evaluation', 'exclude', auditor, False))
	add_ortho(db, stale, 'e' * 64)  # the review and the gate are of an earlier ortho
	ids = [kept, reviewed, excluded, stale, foreign]
	read = 'SELECT dataset_id, decision FROM internal.audit_decisions() WHERE dataset_id = ANY(%s) ORDER BY 1'
	own = [(kept, 'keep'), (excluded, 'exclude')]
	theirs = [(foreign, 'keep')]
	for user, rows in ((owner, own), (other, theirs), (nobody, []), (auditor, own + theirs)):
		act_as(db, user)
		assert db.execute(read, (ids,)).fetchall() == rows
	act_as_anon(db)
	assert db.execute(read, (ids,)).fetchall() == []
	# the gates and reviews are looked up per own dataset, never read for all datasets to pick from
	as_admin(db)
	db.execute('SET LOCAL enable_seqscan = off')
	body = db.execute("SELECT prosrc FROM pg_proc WHERE oid = 'internal.audit_decisions()'::regprocedure").fetchone()[0]
	plan = json.dumps(db.execute(f'EXPLAIN (FORMAT JSON) {body}').fetchone()[0])
	assert plan.count('(dataset_id = own.id)') >= 2, plan


def test_the_evaluation_runs_no_model_anymore(db):
	assert (
		db.execute(
			"SELECT to_regclass('audit.evaluation_calls'), to_regprocedure('internal.queue_benchmark_evaluation()'),"
			" to_regprocedure('internal.queue_runs(text,bigint[],text,boolean)'),"
			" to_regprocedure('audit.queue_runs(text,bigint[],text,boolean)')"
		).fetchone()
		== (None,) * 4
	)
	assert 'verdict' not in {
		r[0]
		for r in db.execute(
			"SELECT column_name FROM information_schema.columns WHERE table_schema='audit' AND table_name='evaluation_decisions'"
		)
	}


def test_the_stage_is_known_to_the_processing_lists(db):
	as_admin(db)
	assert db.execute(
		"SELECT public.factory_stage_position('evaluation_gate_v1'), public.factory_stage_position('evaluation_gate'),"
		" public.factory_failure_stage('evaluation_gate_v1', null)"
	).fetchone() == (13, 13, 'evaluation_gate')
	dataset = create_dataset(db, create_user(db))
	db.execute('INSERT INTO public.v2_statuses(dataset_id,is_evaluation_gate_done) VALUES (%s,true)', (dataset,))
	assert db.execute(
		'SELECT is_evaluation_gate_done FROM audit.review_list WHERE dataset_id=%s', (dataset,)
	).fetchone() == (True,)
