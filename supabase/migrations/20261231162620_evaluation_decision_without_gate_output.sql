-- Read the evaluation decision without building the gate's output (DT-1708).
--
-- The dataset views show one word per dataset, its evaluation decision
-- (internal.audit_decisions). To get it, audit.evaluation_decisions built every gate row's
-- jsonb output and read the status out of it, and passing the row to
-- audit.evaluation_gate_output_v1 loads its views (tens of kB) for all datasets. The owner's
-- own decisions were also picked from the decisions of all datasets.
--
-- - audit.evaluation_gate_call_v1 is now the gate's rule, on the few columns it needs. The
--   output and the decision both read it, so the output is built only where it is asked for.
-- - internal.audit_decisions looks an owner's datasets up one by one.
--
-- Same rows, columns, grants and rights as before. Nothing is rewritten; replacing the view
-- takes a short lock on it.
set local lock_timeout = '5s';

-- The gate's call, rules evaluation-gate-rules-v1 (docs/evaluation-gate.md): keep when the gate
-- scored the dataset's present ortho and the score is under the threshold of the target,
-- otherwise review. A new target is a change of this function. It has no SET clause so that
-- the planner can inline it, and uses only pg_catalog.
create function audit.evaluation_gate_call_v1(
	p_gate_ortho_sha256 text, p_ortho_sha256 text, p_empty boolean, p_score real, p_thresholds jsonb
)
returns table (status text, why text, threshold real, target integer)
language sql
immutable
as $$
	select case when c.why = 'below_threshold' then 'keep' else 'review' end, c.why, c.threshold, c.target::integer
	from (
		select r.target, (p_thresholds ->> r.target)::real as threshold,
			case
				when p_gate_ortho_sha256 is distinct from p_ortho_sha256 then 'other_ortho'
				when p_empty then 'empty'
				when p_score is null then 'unscored'
				when p_thresholds ->> r.target is null then 'no_threshold'
				when p_score >= (p_thresholds ->> r.target)::real then 'at_or_above_threshold'
				else 'below_threshold'
			end as why
		from (select '90'::text as target) r
	) c;
$$;

revoke all on function audit.evaluation_gate_call_v1(text, text, boolean, real, jsonb) from public, anon;
grant execute on function audit.evaluation_gate_call_v1(text, text, boolean, real, jsonb)
	to authenticated, service_role, analyst;

-- As 20261208120200_evaluation_gate.sql wrote it, with the rule in the function above.
create or replace function audit.evaluation_gate_output_v1(p_gate public.v2_evaluation_gates, p_ortho_sha256 text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
	select jsonb_build_object(
		'status', c.status,
		'why', c.why,
		'score', p_gate.score,
		'threshold', c.threshold,
		'target', c.target,
		'model_version', p_gate.model_version,
		'scored_at', p_gate.updated_at
	)
	from audit.evaluation_gate_call_v1(
		p_gate.ortho_sha256, p_ortho_sha256, p_gate.empty, p_gate.score, p_gate.thresholds
	) c;
$$;

-- As 20261210120000_old_manual_audit_no_longer_decides.sql wrote it, with decision and source
-- from the rule instead of from the output.
create or replace view audit.evaluation_decisions
with (security_invoker = true)
as
select distinct on (d.dataset_id)
	d.dataset_id, d.decision, d.source, d.output, d.decided_at
from (
	select r.dataset_id, r.decision, 'reviewer'::text as source,
		jsonb_build_object('cog_issue', r.cog_issue, 'thumbnail_issue', r.thumbnail_issue, 'reason', r.exclude_reason)
			as output,
		r.created_at as decided_at, 1 as priority
	from audit.current_dataset_human_reviews r
	where r.check_key = 'dataset_evaluation' and not r.stale
	union all
	select g.dataset_id, case when c.status = 'keep' then 'keep' end::audit.decision,
		case when c.status = 'keep' then 'check' end, audit.evaluation_gate_output_v1(g, o.sha256), g.updated_at, 2
	from public.v2_evaluation_gates g
	left join public.v2_orthos o on o.dataset_id = g.dataset_id
	cross join lateral audit.evaluation_gate_call_v1(g.ortho_sha256, o.sha256, g.empty, g.score, g.thresholds) c
) d
order by d.dataset_id, d.priority;

-- As 20261126120300_detach_legacy_audit_readers.sql wrote it, plus offset 0: it keeps the
-- planner from computing every dataset's decision to join the owner's few.
create or replace function internal.audit_decisions()
returns table (dataset_id bigint, decision text)
language sql stable security definer
set search_path = ''
as $$
	select e.dataset_id, e.decision::text
	from audit.evaluation_decisions e
	where e.decision is not null and (select internal.can_read_audit_checks())
	union all
	select own.id, e.decision::text
	from public.v2_datasets own
	cross join lateral (
		select d.decision from audit.evaluation_decisions d where d.dataset_id = own.id offset 0
	) e
	where own.user_id = (select auth.uid()) and e.decision is not null
		and not (select internal.can_read_audit_checks());
$$;
