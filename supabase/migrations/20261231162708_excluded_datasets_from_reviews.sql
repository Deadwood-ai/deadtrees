-- The excluded datasets are read from people's reviews alone (DT-1707).
--
-- Every map tile, label read, dataset row, archive list and search asks which datasets are
-- excluded (row policies and views, through internal.public_surface_excluded_dataset_ids and
-- internal.is_dataset_excluded_from_public_surface). audit.excluded_dataset_ids answered from
-- audit.evaluation_decisions, which works out the evaluation gate's output for every scored
-- dataset (18,000 rows, about 0.5 s a call) and only then keeps the exclusions, although the
-- gate only ever keeps or asks for review: a person decides every exclusion.
--
-- Both functions now read audit.current_dataset_human_reviews, the view the decision itself
-- takes its reviews from, so a review counts and goes stale by the same rule, and the result
-- is the same rows. Signature, owner, rights and callers stay as they were.
--
-- A source that may exclude besides a person's review must be added here as well as to
-- audit.evaluation_decisions; api/tests/db/test_excluded_datasets.py compares the two.
--
-- Replaces two function bodies and sets comments: no table is rewritten, and reads and writes
-- go on meanwhile. To revert, create both again as 20261126120100_audit_results.sql wrote them.
set local lock_timeout = '5s';

create or replace function audit.is_dataset_excluded(p_dataset_id bigint)
returns boolean
language sql stable security definer set search_path = ''
as $$
	select exists (
		select 1 from audit.current_dataset_human_reviews r
		where r.dataset_id = p_dataset_id and r.check_key = 'dataset_evaluation'
			and r.decision = 'exclude' and not r.stale
	);
$$;

create or replace function audit.excluded_dataset_ids()
returns setof bigint
language sql stable security definer set search_path = ''
as $$
	select r.dataset_id from audit.current_dataset_human_reviews r
	where r.check_key = 'dataset_evaluation' and r.decision = 'exclude' and not r.stale;
$$;

comment on function audit.is_dataset_excluded(bigint) is
	'Whether audit.evaluation_decisions excludes the dataset, read from people''s reviews alone: the evaluation gate never excludes. A new source of exclusions must be added here too.';
comment on function audit.excluded_dataset_ids() is
	'The datasets audit.evaluation_decisions excludes, read from people''s reviews alone: the evaluation gate never excludes. Row policies call it on every read, so it must stay cheap. A new source of exclusions must be added here too.';
comment on view audit.evaluation_decisions is
	'The keep or exclude that counts per dataset: a person''s current review, else the evaluation gate''s keep. Only a review may exclude; audit.excluded_dataset_ids and audit.is_dataset_excluded read the reviews alone and must learn any other source of exclusions.';
