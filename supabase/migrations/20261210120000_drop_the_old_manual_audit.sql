-- The old manual audit goes (DT-1659): the dataset evaluation is a person's review, else the
-- evaluation gate.
--
-- - audit.evaluation_decisions no longer reads the old manual audit's keep or exclude
--   (audit.legacy_decisions, copied once from public.dataset_audit_legacy), and that table
--   goes. A dataset nobody reviewed in the Audit Review takes the gate's call: keep, or
--   review by a person. Every live dataset the old audit excluded has a reviewer's answer
--   since, which still counts; only archived datasets lose an old exclude.
-- - The saved manual audits move to the archive schema, which no API role can read: the
--   public.dataset_audit view over them, the legacy list's RPCs and the Factory's audit
--   records go. Reviews marked for the benchmark are audit.dataset_human_reviews and stay.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- The decision: a person's review, then the gate
-- ---------------------------------------------------------------------------

-- One row per dataset with an evaluation answer; decision keep or exclude, null while the gate
-- sends the dataset to review and no person decided. In order: a person's review of the
-- present ortho, the gate. output is a review's COG and thumbnail issues and exclusion reason,
-- or the gate's output. Filtered on dataset_id, the planner reads only that dataset's rows.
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
	select g.dataset_id, case when x.output ->> 'status' = 'keep' then 'keep' end::audit.decision,
		case when x.output ->> 'status' = 'keep' then 'check' end, x.output, g.updated_at, 2
	from public.v2_evaluation_gates g
	left join public.v2_orthos o on o.dataset_id = g.dataset_id
	cross join lateral (select audit.evaluation_gate_output_v1(g, o.sha256) as output) x
) d
order by d.dataset_id, d.priority;

drop table audit.legacy_decisions;

-- ---------------------------------------------------------------------------
-- The saved manual audits move to the archive
-- ---------------------------------------------------------------------------

drop function public.get_dataset_audits_with_emails();
drop function public.get_dataset_audit_with_emails(integer);

-- As 20260924100000_factory_retained_outcomes.sql wrote it, without the audit records.
create or replace function public.factory_dataset(p_dataset_id bigint)
returns jsonb language plpgsql stable security definer set search_path = '' set jit=off as $$
declare dataset jsonb; result jsonb;
begin
  if not public.can_operate() then raise exception 'Factory operator permission required' using errcode='42501'; end if;
  select to_jsonb(r) into dataset from public.factory_dataset_records r where dataset_id=p_dataset_id;
  if dataset is null then return jsonb_build_object('as_of',now(),'dataset',null); end if;
  select jsonb_build_object('as_of',now(),'dataset',dataset,
    'status',(select to_jsonb(s) || coalesce(to_jsonb(m)-'dataset_id','{}'::jsonb)
      || coalesce((select jsonb_build_object('historical_uploaded_at',u.uploaded_at,'historical_input_bytes',u.input_bytes,'historical_upload_source',u.source)
        from public.factory_historical_uploads u where u.dataset_id=p_dataset_id),'{}'::jsonb)
      || coalesce((select jsonb_build_object('first_result_at',e.first_result_at,'first_result_source',e.result_source)
        from public.factory_outcome_evidence e where e.dataset_id=p_dataset_id),'{}'::jsonb)
      from public.v2_statuses s left join public.factory_submissions m on m.dataset_id=s.dataset_id where s.dataset_id=p_dataset_id),
    'failures',coalesce((select jsonb_agg(to_jsonb(f) order by f.failed_at desc nulls last) from (
      select failed_at,recovered_at,start_source,recovery_source,phase from public.factory_failure_evidence
      where dataset_id=p_dataset_id order by failed_at desc nulls last limit 200) f),'[]'::jsonb),
    'queue',coalesce((select jsonb_agg(to_jsonb(q)) from (
      select id,created_at,is_processing,priority,task_types,claimed_by,claimed_at
      from public.v2_queue where dataset_id=p_dataset_id order by created_at desc,id desc limit 200) q),'[]'::jsonb),
    'logs',coalesce((select jsonb_agg(to_jsonb(l)) from (
      select id,created_at,level,category,left(message,4000) as message
      from public.v2_logs where dataset_id=p_dataset_id order by created_at desc,id desc limit 200) l),'[]'::jsonb),
    'log_total',(select count(*) from public.v2_logs where dataset_id=p_dataset_id),
    'outputs',jsonb_build_object(
      'orthos',coalesce((select jsonb_agg(to_jsonb(o)) from (select version,created_at,ortho_file_size,ortho_upload_runtime from public.v2_orthos where dataset_id=p_dataset_id order by created_at desc,version desc limit 200) o),'[]'::jsonb),
      'cogs',coalesce((select jsonb_agg(to_jsonb(o)) from (select version,created_at,cog_file_size,cog_processing_runtime from public.v2_cogs where dataset_id=p_dataset_id order by created_at desc,version desc limit 200) o),'[]'::jsonb),
      'thumbnails',coalesce((select jsonb_agg(to_jsonb(o)) from (select version,created_at,thumbnail_file_size,thumbnail_processing_runtime from public.v2_thumbnails where dataset_id=p_dataset_id order by created_at desc,version desc limit 200) o),'[]'::jsonb),
      'raw_images',coalesce((select jsonb_agg(to_jsonb(o)) from (select version,created_at,raw_image_count,raw_image_size_mb from public.v2_raw_images where dataset_id=p_dataset_id order by created_at desc,version desc limit 200) o),'[]'::jsonb)),
    'notifications',coalesce((select jsonb_agg(to_jsonb(n)) from (
      select id,event_type,status,recipient_roles,delivery_attempts,next_attempt_at,sent_at,created_at,left(delivery_error,2000) as delivery_error
      from public.processing_notification_events where dataset_id=p_dataset_id order by created_at desc,id desc limit 200) n),'[]'::jsonb),
    'publications',coalesce((select jsonb_agg(to_jsonb(p)) from (
      select p.id,p.status,p.doi,p.created_at,p.published_at from public.data_publication p
      join public.jt_data_publication_datasets j on j.publication_id=p.id where j.dataset_id=p_dataset_id order by p.created_at desc,p.id desc limit 200) p),'[]'::jsonb),
    'reports',coalesce((select jsonb_agg(to_jsonb(f)) from (
      select id,concat_ws(', ',case when is_ortho_mosaic_issue then 'orthomosaic' end,case when is_prediction_issue then 'prediction' end) as flag_type,
      status,created_at,updated_at,left(description,4000) as description,left(auditor_comment,2000) as auditor_comment
      from public.dataset_flags where dataset_id=p_dataset_id order by created_at desc,id desc limit 200) f),'[]'::jsonb),
    'corrections',coalesce((select jsonb_agg(to_jsonb(c)) from (select id,layer_type,operation,created_at,review_status,reviewed_at
      from public.v2_geometry_corrections where dataset_id=p_dataset_id order by created_at desc,id desc limit 200) c),'[]'::jsonb),
    'record_totals',jsonb_build_object('queue',(select count(*) from public.v2_queue where dataset_id=p_dataset_id),
      'orthos',(select count(*) from public.v2_orthos where dataset_id=p_dataset_id),
      'cogs',(select count(*) from public.v2_cogs where dataset_id=p_dataset_id),
      'thumbnails',(select count(*) from public.v2_thumbnails where dataset_id=p_dataset_id),
      'raw_images',(select count(*) from public.v2_raw_images where dataset_id=p_dataset_id),
      'notifications',(select count(*) from public.processing_notification_events where dataset_id=p_dataset_id),
      'reports',(select count(*) from public.dataset_flags where dataset_id=p_dataset_id),
      'publications',(select count(*) from public.jt_data_publication_datasets where dataset_id=p_dataset_id)),
    'correction_total',(select count(*) from public.v2_geometry_corrections where dataset_id=p_dataset_id)
  ) into result;
  return result;
end;
$$;

drop view public.dataset_audit;

create schema archive;
revoke all on schema archive from public, anon, authenticated, service_role;
comment on schema archive is 'Records kept for reference that nothing reads; not exposed through the API';

alter table public.dataset_audit_legacy set schema archive;
drop policy analyst_select on archive.dataset_audit_legacy;
drop policy "Dataset audit select for auditors" on archive.dataset_audit_legacy;
revoke all on archive.dataset_audit_legacy from public, anon, authenticated, service_role, analyst;
comment on table archive.dataset_audit_legacy is
	'The manual audits saved before the Audit Review (until November 2026); their keep or exclude no longer counts';
