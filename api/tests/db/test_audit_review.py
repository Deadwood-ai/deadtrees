"""Audit Review results, worked out on read: the patch classifier's counts, the evaluation decision,
the reviews that count, dataset_outcomes with review_required, the public surface and the dataset
page's summary."""

import json
from datetime import date

import psycopg

from api.tests.db.test_acquisition_date_estimates import (  # noqa: F401
	act_as,
	act_as_anon,
	as_admin,
	create_dataset,
	create_user,
	db,
	upsert_estimate,
)
from api.tests.db.test_audit_checks import add_labels, audit_tile, raises
from api.tests.db.test_dataset_evaluation import add_ortho, write_gate
from api.tests.db.test_georef_checks import write_check
from api.tests.db.test_patch_quality import add_grid, store


def outcome(db, dataset, *columns):
	as_admin(db)
	return db.execute(
		f'SELECT {", ".join(columns)} FROM audit.dataset_outcomes WHERE dataset_id=%s', (dataset,)
	).fetchone()


def review(db, user, dataset, check='dataset_evaluation', **columns):
	columns = {'decision': 'keep', **columns} if check == 'dataset_evaluation' else columns
	act_as(db, user)
	names = ','.join(columns)
	db.execute(
		f'INSERT INTO audit.dataset_human_reviews(dataset_id,check_key,{names}) VALUES (%s,%s{",%s" * len(columns)})',
		(dataset, check, *columns.values()),
	)
	as_admin(db)


def tile_review(db, user, dataset, tile_id, label, verdict, layer='deadwood'):
	act_as(db, user)
	db.execute(
		'INSERT INTO audit.tile_human_reviews(dataset_id,tile_id,layer,prediction_label_id,verdict) VALUES (%s,%s,%s,%s,%s)',
		(dataset, tile_id, layer, label, verdict),
	)
	as_admin(db)


def gate(db, dataset, call):
	"""The evaluation gate scored the dataset's ortho: keep (under the threshold) or review."""
	write_gate(db, dataset, 0.1 if call == 'keep' else 0.9)


def decision(db, dataset):
	as_admin(db)
	return db.execute(
		'SELECT decision::text, source FROM audit.evaluation_decisions WHERE dataset_id=%s', (dataset,)
	).fetchone()


# ---------------------------------------------------------------------------
# The patch classifier's counts
# ---------------------------------------------------------------------------


def test_a_persons_tile_review_leaves_the_classifiers_counts_alone(db):
	"""The counts are the classifier's verdicts on the preferred models' predictions (docs/patch-quality.md)."""
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	add_grid(db, dataset, 3)
	labels = add_labels(db, dataset)
	store(db, dataset, labels['deadwood'], [0.9, 0.2, 0.1])
	counts = ('deadwood_total', 'deadwood_major', 'deadwood_minor', 'deadwood_ok', 'review_required')
	assert outcome(db, dataset, *counts) == (3, 1, 0, 2, [])
	tile_id = audit_tile(db, auditor, dataset)
	tile_review(db, auditor, dataset, tile_id, labels['deadwood'], 'ok')
	assert outcome(db, dataset, *counts) == (3, 1, 0, 2, [])
	# a person who can't tell what a tile shows answers ambiguous; can't assess was the LLM judges' answer
	act_as(db, auditor)
	raises(
		db,
		psycopg.errors.CheckViolation,
		'INSERT INTO audit.tile_human_reviews(dataset_id,tile_id,layer,prediction_label_id,verdict) VALUES (%s,%s,%s,%s,%s)',
		(dataset, tile_id, 'deadwood', labels['deadwood'], 'not_assessable'),
	)
	# a rerun of the model publishes a new prediction and deletes the old one: the new one's
	# scoring counts, the reviews of the old one stay
	new = add_labels(db, dataset)['deadwood']
	db.execute('DELETE FROM public.v2_labels WHERE id=%s', (labels['deadwood'],))
	store(db, dataset, new, [0.9, 0.9])
	assert outcome(db, dataset, *counts) == (2, 2, 0, 0, [])
	assert db.execute('SELECT count(*) FROM audit.tile_human_reviews WHERE dataset_id=%s', (dataset,)).fetchone() == (
		1,
	)


# ---------------------------------------------------------------------------
# The evaluation decision
# ---------------------------------------------------------------------------


def test_a_review_beats_the_gate(db):
	auditor, owner = create_user(db, can_audit=True), create_user(db)
	gate_keeps, gate_reviews, reviewer, stale = (create_dataset(db, owner) for _ in range(4))
	gate(db, gate_keeps, 'keep')
	for dataset in (gate_reviews, reviewer, stale):
		gate(db, dataset, 'review')
	review(db, auditor, reviewer, decision='exclude', exclude_reason='blurry', cog_issue=True)
	add_ortho(db, stale)
	review(db, auditor, stale, decision='exclude')

	# the gate keeps or leaves the decision to a person; a person's review counts over it
	assert [decision(db, d) for d in (gate_keeps, gate_reviews, reviewer, stale)] == [
		('keep', 'check'),
		(None, None),
		('exclude', 'reviewer'),
		('exclude', 'reviewer'),
	]
	# a review given on another ortho no longer counts: the gate's call is back
	add_ortho(db, stale, 'b' * 64)
	assert decision(db, stale) == (None, None)
	assert db.execute(
		"SELECT stale FROM audit.current_dataset_human_reviews WHERE dataset_id=%s AND check_key='dataset_evaluation'",
		(stale,),
	).fetchone() == (True,)
	ids = [gate_keeps, gate_reviews, reviewer, stale]
	assert db.execute(
		'SELECT array_agg(i ORDER BY i) FROM audit.excluded_dataset_ids() i WHERE i = ANY(%s)', (ids,)
	).fetchone() == ([reviewer],)
	assert db.execute(
		'SELECT audit.is_dataset_excluded(%s), audit.is_dataset_excluded(%s)', (reviewer, gate_keeps)
	).fetchone() == (
		True,
		False,
	)
	assert outcome(db, reviewer, 'evaluation_decision', 'evaluation_source', 'cog_issue') == (
		'exclude',
		'reviewer',
		True,
	)


def test_the_gates_review_needs_a_person_until_a_review_counts(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	gate(db, dataset, 'review')
	assert decision(db, dataset) == (None, None)
	assert outcome(db, dataset, 'review_required') == (['evaluation'],)
	review(db, auditor, dataset, cog_issue=True)
	assert outcome(db, dataset, 'review_required', 'evaluation_decision', 'cog_issue') == ([], 'keep', True)
	# a new ortho: the review stops counting and the dataset is back in the list
	add_ortho(db, dataset, 'c' * 64)
	assert outcome(db, dataset, 'review_required', 'evaluation_decision') == (['evaluation'], None)


# ---------------------------------------------------------------------------
# Georeferencing and the date
# ---------------------------------------------------------------------------


def test_a_georef_review_settles_needs_review_and_survives_a_rewritten_ortho(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	add_ortho(db, dataset)
	write_check(db, dataset, 'uncertain', 'conflict')
	assert outcome(db, dataset, 'georef_status', 'georef_source', 'review_required') == (
		'needs_review',
		'check',
		['georef'],
	)
	review(db, auditor, dataset, 'georef', georef_status='passed')
	assert outcome(db, dataset, 'georef_status', 'georef_source', 'review_required') == ('passed', 'reviewer', [])
	# a georeferencing rerun keeps the review, also when it now finds no reference imagery,
	# and so does a geotiff rerun that rewrites the ortho
	write_check(db, dataset, 'uncertain', 'insufficient', refs=[], reason='no_qualified_reference')
	assert outcome(db, dataset, 'georef_status', 'review_required') == ('passed', [])
	add_ortho(db, dataset, 'd' * 64)
	assert outcome(db, dataset, 'georef_status', 'georef_source', 'review_required') == ('passed', 'reviewer', [])
	# a person can also answer that there is no reference imagery to compare with
	review(db, auditor, dataset, 'georef', georef_status='no_reference')
	assert outcome(db, dataset, 'georef_status', 'georef_source') == ('no_reference', 'reviewer')


def test_a_date_review_holds_while_the_advice_is_the_same_and_reopens_when_it_flips(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	upsert_estimate(db, dataset)  # a confident mismatch: the advice is replace
	assert outcome(db, dataset, 'date_replace', 'date_new', 'review_required') == (True, date(2022, 7, 19), [])
	review(db, auditor, dataset, 'acquisition_date', date_replace=False, note='the recorded date is the flight date')
	assert outcome(db, dataset, 'date_replace', 'date_new', 'review_required') == (False, None, [])
	# the model dates the dataset again with the same advice: the review still counts
	upsert_estimate(db, dataset, suggested='2022-07-25')
	assert outcome(db, dataset, 'date_replace', 'review_required') == (False, [])
	# the advice flips to keep: the review was given on other advice and asks for a person again
	upsert_estimate(db, dataset, mismatch=False, suggested=None)
	assert outcome(db, dataset, 'date_replace', 'review_required') == (False, ['date'])
	review(db, auditor, dataset, 'acquisition_date', date_replace=True, note='leaf-off, so spring')
	assert outcome(db, dataset, 'date_replace', 'date_new', 'review_required') == (True, date(2022, 7, 19), [])
	# the check never changes the dataset's date
	assert db.execute(
		'SELECT aquisition_year, aquisition_month, aquisition_day FROM public.v2_datasets WHERE id=%s', (dataset,)
	).fetchone() == (2022, 3, 11)


def test_the_phenology_follows_the_date_the_audit_gives(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	# leafless until late May, green after: the reported 11 March reads 51, 19 July reads 230
	curve = [51] * 150 + [230] * 215
	as_admin(db)
	db.execute(
		'INSERT INTO public.v2_metadata(dataset_id,metadata,version) VALUES (%s,%s,1)',
		(dataset, json.dumps({'phenology': {'phenology_curve': curve}})),
	)
	phenology = 'round(phenology_probability::numeric, 2)::float'
	assert outcome(db, dataset, phenology) == (round(51 / 255, 2),)
	upsert_estimate(db, dataset)  # the advice is to replace the date with 19 July 2022
	assert outcome(db, dataset, 'date_new', phenology) == (date(2022, 7, 19), round(230 / 255, 2))
	# a reviewer keeps the reported date: the phenology goes back to it
	review(db, auditor, dataset, 'acquisition_date', date_replace=False, note='the recorded date is the flight date')
	assert outcome(db, dataset, phenology) == (round(51 / 255, 2),)


# ---------------------------------------------------------------------------
# One row per dataset, the public surface and the dataset page
# ---------------------------------------------------------------------------


def test_aoi_review_and_benchmark_ticks(db):
	operator, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	db.execute('UPDATE public.privileged_users SET can_operate=true WHERE user_id=%s', (operator,))
	db.execute(
		'INSERT INTO public.v2_statuses(dataset_id,current_status,is_cog_done,is_combined_model_done) '
		"VALUES (%s,'idle',true,true)",
		(dataset,),
	)
	# no AOI while the AOI step has not run yet is no reason for a review
	assert outcome(db, dataset, 'is_processing_done', 'review_required', 'in_benchmark') == (True, [], False)
	# the step ran and found no AOI, or it failed: a person draws one
	db.execute('UPDATE public.v2_statuses SET is_aoi_done=true WHERE dataset_id=%s', (dataset,))
	assert outcome(db, dataset, 'review_required') == (['aoi'],)
	db.execute(
		"UPDATE public.v2_statuses SET is_aoi_done=false, has_error=true, error_stage='aoi_segmentation' WHERE dataset_id=%s",
		(dataset,),
	)
	assert outcome(db, dataset, 'review_required') == (['aoi'],)
	review(db, operator, dataset, in_benchmark=True)
	assert outcome(db, dataset, 'in_benchmark') == (True,)


def test_an_excluded_dataset_needs_no_review(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	add_ortho(db, dataset)
	db.execute(
		'INSERT INTO public.v2_statuses(dataset_id,current_status,is_cog_done,is_combined_model_done,is_aoi_done) '
		"VALUES (%s,'idle',true,true,true)",
		(dataset,),
	)
	assert outcome(db, dataset, 'review_required') == (['aoi'],)
	# once excluded, the missing AOI no longer matters
	review(db, auditor, dataset, decision='exclude', exclude_reason='other')
	assert outcome(db, dataset, 'evaluation_decision', 'review_required') == ('exclude', [])
	review(db, auditor, dataset, decision='keep')
	assert outcome(db, dataset, 'review_required') == (['aoi'],)


def test_deleting_a_reviewers_account_keeps_their_reviews(db):
	auditor, dataset = create_user(db, can_audit=True), create_dataset(db, create_user(db))
	add_ortho(db, dataset)
	review(db, auditor, dataset, decision='exclude', exclude_reason='other')
	db.execute('DELETE FROM auth.users WHERE id=%s', (auditor,))
	assert db.execute(
		'SELECT decision::text, reviewed_by FROM audit.dataset_human_reviews WHERE dataset_id=%s', (dataset,)
	).fetchall() == [('exclude', None)]
	assert decision(db, dataset)[0] == 'exclude'


def test_exclusion_hides_a_dataset_from_the_public_surface_only_by_its_decision(db):
	owner, auditor = create_user(db), create_user(db, can_audit=True)
	excluded, kept = create_dataset(db, owner), create_dataset(db, owner)
	# the gate's keep leaves a person's exclusion
	gate(db, excluded, 'keep')
	review(db, auditor, excluded, decision='exclude')
	gate(db, kept, 'review')
	review(db, auditor, kept)
	ids = (excluded, kept)
	act_as_anon(db)
	public = 'SELECT array_agg(id ORDER BY id) FROM public.v2_full_dataset_view_public WHERE id IN (%s,%s)'
	assert db.execute(public, ids).fetchone() == ([kept],)
	assert db.execute(
		'SELECT internal.is_dataset_excluded_from_public_surface(%s), internal.is_dataset_excluded_from_public_surface(%s)',
		ids,
	).fetchone() == (True, False)
	assert db.execute(
		'SELECT audit_decision, is_audited FROM public.v2_full_dataset_view WHERE id=%s', (kept,)
	).fetchone() == (
		None,
		False,
	)
	# the owner sees the decision on their own dataset; auditors see every decision
	act_as(db, owner)
	assert db.execute(
		'SELECT array_agg(audit_decision ORDER BY id) FROM public.v2_full_dataset_view_owner WHERE id IN (%s,%s)', ids
	).fetchone() == (['exclude', 'keep'],)
	assert (
		db.execute('SELECT public.get_dataset_status_details(%s)', (excluded,)).fetchone()[0]['audit_decision']
		== 'exclude'
	)
	act_as(db, auditor)
	assert db.execute(
		'SELECT audit_decision, is_audited FROM public.v2_full_dataset_view WHERE id=%s', (kept,)
	).fetchone() == (
		'keep',
		True,
	)
	# a person's newer keep lifts it
	review(db, auditor, excluded)
	act_as_anon(db)
	assert db.execute(public, ids).fetchone() == ([excluded, kept],)


def test_predictions_are_never_hidden_by_the_audit(db):
	columns = {
		r[0]
		for r in db.execute(
			"SELECT column_name FROM information_schema.columns WHERE table_schema='public'"
			" AND table_name IN ('v2_full_dataset_view','v2_full_dataset_view_public','v2_full_dataset_view_owner')"
		)
	}
	assert 'audit_decision' in columns and 'phenology_probability' in columns
	assert not columns & {
		'show_deadwood_predictions',
		'show_forest_cover_predictions',
		'final_assessment',
		'deadwood_quality',
	}


def test_the_dataset_page_summary_shows_the_outcome(db):
	auditor, owner = create_user(db, can_audit=True), create_user(db)
	dataset, private = create_dataset(db, owner), create_dataset(db, owner, access='private')
	labels = add_labels(db, dataset)
	review(db, auditor, dataset)
	upsert_estimate(db, dataset)
	# deadwood: a major and an ok inside the AOI, a major at its edge that does not count
	store(db, dataset, labels['deadwood'], [0.9, 0.1, 0.9], aoi_shares=[1.0, 1.0, 0.5])
	store(db, dataset, labels['forest_cover'], [0.1])
	write_check(db, dataset, 'uncertain', 'insufficient', refs=[], reason='no_qualified_reference')
	act_as_anon(db)
	summary = db.execute('SELECT public.get_dataset_audit_summary(%s)', (dataset,)).fetchone()[0]
	assert summary == {
		'review_required': [],
		'evaluation_decision': 'keep',
		'evaluation_reason': None,
		'georef_status': 'no_reference',
		'georef_offset_m': None,
		'date_replace': True,
		'date_new': '2022-07-19',
		'deadwood_total': 2,
		'deadwood_major': 1,
		'deadwood_minor': 0,
		'forest_cover_total': 1,
		'forest_cover_major': 0,
		'forest_cover_minor': 0,
	}
	# a dataset the caller cannot see has no summary
	assert db.execute('SELECT public.get_dataset_audit_summary(%s)', (private,)).fetchone() == (None,)


def test_the_summary_tells_the_owner_why_a_dataset_was_excluded_and_nothing_else(db):
	auditor, owner = create_user(db, can_audit=True), create_user(db)
	by_reviewer, free_text, no_reason, kept = (create_dataset(db, owner) for _ in range(4))
	for dataset, reason in ((by_reviewer, 'too_dark'), (free_text, 'Looks like a test flight, ask the uploader')):
		add_ortho(db, dataset)
		review(db, auditor, dataset, decision='exclude', exclude_reason=reason, note='internal note')
	review(db, auditor, no_reason, decision='exclude')
	gate(db, kept, 'keep')

	act_as(db, owner)
	reasons = [
		db.execute("SELECT public.get_dataset_audit_summary(%s) -> 'evaluation_reason'", (d,)).fetchone()[0]
		for d in (by_reviewer, free_text, no_reason, kept)
	]
	# a reviewer's code; free text reads as other; an exclusion without a reason and a keep have none
	assert reasons == ['too_dark', 'other', None, None]
	summary = db.execute('SELECT public.get_dataset_audit_summary(%s)', (free_text,)).fetchone()[0]
	assert 'internal note' not in str(summary) and str(auditor) not in str(summary)


def test_only_the_owner_and_audit_readers_learn_why_a_public_dataset_was_excluded(db):
	auditor, owner, other = create_user(db, can_audit=True), create_user(db), create_user(db)
	dataset = create_dataset(db, owner)
	add_ortho(db, dataset)
	review(db, auditor, dataset, decision='exclude', exclude_reason='blurry')

	def summary():
		return db.execute('SELECT public.get_dataset_audit_summary(%s)', (dataset,)).fetchone()[0]

	act_as(db, owner)
	assert summary()['evaluation_reason'] == 'blurry'
	act_as(db, auditor)
	assert summary()['evaluation_reason'] == 'blurry'
	# anyone else still sees the public outcome, but not the reason (DT-1628)
	for act in (lambda: act_as_anon(db), lambda: act_as(db, other)):
		act()
		seen = summary()
		assert seen['evaluation_decision'] == 'exclude'
		assert seen['evaluation_reason'] is None


def test_only_audit_readers_see_the_results(db):
	user, auditor, dataset = create_user(db), create_user(db, can_audit=True), create_dataset(db, create_user(db))
	review(db, auditor, dataset, decision='exclude')
	store(db, dataset, add_labels(db, dataset)['deadwood'], [0.9])
	for view in ('evaluation_decisions', 'current_dataset_human_reviews', 'patch_quality_layers'):
		act_as(db, user)
		assert db.execute(f'SELECT count(*) FROM audit.{view} WHERE dataset_id=%s', (dataset,)).fetchone() == (0,), view
		act_as(db, auditor)
		db.execute(f'SELECT * FROM audit.{view} WHERE dataset_id=%s', (dataset,)).fetchall()
	# a user who sees the dataset sees its row, without anything the audit found
	found = 'SELECT evaluation_decision, deadwood_total FROM audit.dataset_outcomes WHERE dataset_id=%s'
	act_as(db, user)
	assert db.execute(found, (dataset,)).fetchone() == (None, None)
	act_as(db, auditor)
	assert db.execute(found, (dataset,)).fetchone() == ('exclude', 1)
	act_as_anon(db)
	raises(db, psycopg.errors.InsufficientPrivilege, 'SELECT audit.is_dataset_excluded(%s)', (dataset,))


# ---------------------------------------------------------------------------
# The Audit Review list, paged on the server
# ---------------------------------------------------------------------------


def test_the_review_list_filters_counts_and_pages_on_the_server(db):
	auditor, user, owner = create_user(db, can_audit=True), create_user(db), create_user(db)
	excluded, pending, failed, archived = (create_dataset(db, owner) for _ in range(4))
	ids = [excluded, pending, failed, archived]
	as_admin(db)
	db.execute('UPDATE public.v2_datasets SET archived=true WHERE id=%s', (archived,))
	db.execute(
		'INSERT INTO public.v2_statuses(dataset_id,current_status,is_cog_done,is_combined_model_done,is_aoi_done,has_error,error_stage,error_message) VALUES '
		"(%s,'cog_processing',false,false,false,false,null,null),(%s,'idle',true,true,true,false,null,null),(%s,'idle',false,false,false,true,'cog','gdal broke')",
		(excluded, pending, failed),
	)
	db.execute(
		'INSERT INTO public.v2_metadata(dataset_id,metadata,version) VALUES (%s,%s,1)',
		(pending, '{"gadm": {"admin_level_1": "Listland", "admin_level_3": "Listtown"}}'),
	)
	db.execute(
		"INSERT INTO public.dataset_flags(dataset_id,created_by,description,status) VALUES (%s,%s,'seam','open')",
		(pending, user),
	)
	db.execute('INSERT INTO public.reference_datasets(dataset_id) VALUES (%s)', (failed,))
	review(db, create_user(db, can_audit=True), excluded, decision='exclude')
	store(db, pending, add_labels(db, pending)['deadwood'], [0.9, 0.1])
	review(db, auditor, pending, 'georef', georef_status='passed')

	def rows(where='true', columns='dataset_id'):
		act_as(db, auditor)
		return db.execute(
			f'SELECT {columns} FROM audit.review_list WHERE dataset_id = ANY(%s) AND {where} ORDER BY dataset_id DESC',
			(ids,),
		).fetchall()

	# archived datasets are not listed; the tabs and filters are plain conditions
	assert rows() == [(failed,), (pending,), (excluded,)]
	assert rows("review_required <> '{}'") == rows("review_required @> '{aoi}'") == [(pending,)]
	assert rows('flags > 0 OR edits > 0') == [(pending,)]
	assert rows('reference') == [(failed,)]
	assert rows("evaluation_decision = 'exclude'") == [(excluded,)]
	assert rows('major_share >= 50') == rows("admin_level_1 = 'Listland'") == [(pending,)]
	act_as(db, auditor)
	assert db.execute(
		'SELECT dataset_id FROM audit.review_list WHERE dataset_id = ANY(%s) AND reviewers @> %s', (ids, [auditor])
	).fetchall() == [(pending,)]
	# not finished leaves out the failed one, which names its stage
	assert rows('NOT is_processing_done AND NOT has_error') == [(excluded,)]
	assert rows('has_error', 'dataset_id, failed_stage, error_message') == [(failed, 'cog_processing', 'gdal broke')]
	assert rows(
		f'dataset_id = {pending}', 'deadwood_major_share, is_cog_done, flags, edits, (outcome).review_required'
	) == [(50, True, 1, 0, ['aoi'])]
	# the outcome is the dataset's row of dataset_outcomes
	assert db.execute(
		'SELECT to_jsonb(l.outcome) = to_jsonb(o) FROM audit.review_list l JOIN audit.dataset_outcomes o USING (dataset_id) WHERE dataset_id=%s',
		(pending,),
	).fetchone() == (True,)
	# Save & Next: the next older row of the same list, none after the last
	next_in = 'SELECT dataset_id FROM audit.review_list WHERE dataset_id = ANY(%s) AND {} AND dataset_id < %s ORDER BY dataset_id DESC LIMIT 1'
	assert db.execute(next_in.format('true'), (ids, failed)).fetchone() == (pending,)
	assert db.execute(next_in.format("review_required <> '{}'"), (ids, failed)).fetchone() == (pending,)
	assert db.execute(next_in.format("review_required <> '{}'"), (ids, pending)).fetchone() is None

	# the filters' choices; only auditors see who reviewed
	options = db.execute('SELECT audit.review_list_options()').fetchone()[0]
	assert (
		'Listland' in options['countries'] and 'cog_processing' in options['stages'] and 'idle' not in options['stages']
	)
	assert {'id': str(auditor), 'email': f'{auditor}@example.invalid'} in options['reviewers']
	act_as(db, user)
	assert db.execute('SELECT audit.review_list_options()').fetchone()[0]['reviewers'] == []
	assert db.execute(
		'SELECT reviewers, evaluation_decision FROM audit.review_list WHERE dataset_id IN (%s,%s) ORDER BY dataset_id',
		(excluded, pending),
	).fetchall() == [([], None), ([], None)]
