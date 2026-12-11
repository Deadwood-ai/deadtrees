-- The evaluation decision reads the evaluation gate (DT-1659, after 20261208120200_evaluation_gate.sql).
--
-- audit.evaluation_decisions: a person's review of the present ortho, then the old manual
-- audit's keep or exclude, then the gate's keep (audit.evaluation_gate_output_v1). The verdict
-- column goes: it was the vision models' answer. audit.evaluation_calls, the run-based call,
-- goes, and the check's versions and rules are switched off for good (a constraint keeps its
-- versions off, so audit.queue_runs refuses the check). audit.dataset_outcomes asks for a
-- person when the gate sends the dataset to review.
--
-- Dropping the verdict column drops the views built on evaluation_decisions and
-- dataset_outcomes; audit.review_list, public.v_export_polygon_candidates,
-- public.factory_dataset_records, public.factory_attention_records and
-- public.factory_filtered_datasets (it returns the attention view's rows) are created again as
-- the migrations that last defined them wrote them (review_list gains is_evaluation_gate_done).
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- The decision reads the gate
-- ---------------------------------------------------------------------------

drop function public.factory_filtered_datasets(jsonb);
drop view public.factory_attention_records;
drop view public.factory_dataset_records;
drop view public.v_export_polygon_candidates;
drop view audit.review_list;
drop view audit.dataset_outcomes;
drop view audit.evaluation_decisions;
drop view audit.evaluation_calls;

-- Nothing reads the dataset evaluation's runs any more: no version or rule set of the check
-- stays active, and no version can be switched on again, so audit.queue_runs refuses the
-- check. Runs still waiting fail with the reason.
update audit.check_rules set is_active = false
where is_active and version_id in (select id from audit.check_versions where check_key = 'dataset_evaluation');
update audit.check_versions set is_active = false where check_key = 'dataset_evaluation' and is_active;
alter table audit.check_versions add constraint check_versions_no_dataset_evaluation
	check (check_key <> 'dataset_evaluation' or not is_active);
update audit.runs
set status = 'failed', finished_at = now(), error = 'the dataset evaluation is the evaluation gate stage now'
where check_key = 'dataset_evaluation' and status in ('queued', 'running');
update audit.checks
set description = 'Keep or review, scored by the evaluation gate stage on views of the orthophoto; a person decides every exclusion'
where key = 'dataset_evaluation';

-- One row per dataset with an evaluation answer; decision keep or exclude, null while the gate
-- sends the dataset to review and nothing else decides (the dataset needs a person). In order:
-- a person's review of the present ortho, the old manual audit's keep or exclude, the gate.
-- output is a review's COG and thumbnail issues and exclusion reason, or the gate's output.
-- Filtered on dataset_id, the planner reads only that dataset's rows.
create view audit.evaluation_decisions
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
	select l.dataset_id, l.decision, 'legacy', null, l.decided_at, 2
	from audit.legacy_decisions l
	union all
	select g.dataset_id, case when x.output ->> 'status' = 'keep' then 'keep' end::audit.decision,
		case when x.output ->> 'status' = 'keep' then 'check' end, x.output, g.updated_at, 3
	from public.v2_evaluation_gates g
	left join public.v2_orthos o on o.dataset_id = g.dataset_id
	cross join lateral (select audit.evaluation_gate_output_v1(g, o.sha256) as output) x
) d
order by d.dataset_id, d.priority;

grant select on audit.evaluation_decisions to authenticated, analyst;
grant all on audit.evaluation_decisions to service_role;

-- review_required names the checks a person must look at, in step order:
--   evaluation  the gate sends the dataset to review and no current review answers it
--   aoi         the AOI step ran (or failed) and left no AOI; not while it has not run yet.
--               An empty AOI (the model found no usable area) is a result, not a missing AOI.
--   georef      the georeferencing status is needs_review and no current review answers it
--   date        the date review is stale: the estimate's advice flipped since (a review
--               stays valid while the advice is unchanged)
-- The prediction layers never need review: their quality is reviewed on a sample.
-- An excluded dataset needs none at all: once the evaluation excludes it, its other checks
-- do not matter.
-- "Current" reviews were given on the dataset's present ortho (or date advice).
create view audit.dataset_outcomes
with (security_invoker = true)
as
with reviews as (
	select r.dataset_id,
		bool_or(r.check_key = 'dataset_evaluation' and not r.stale) as evaluation_reviewed,
		bool_or(r.check_key = 'georef' and not r.stale) as georef_reviewed,
		max(r.georef_status) filter (where r.check_key = 'georef' and not r.stale) as georef_status,
		bool_or(r.date_replace) filter (where r.check_key = 'acquisition_date' and not r.stale) as date_replace,
		bool_or(r.check_key = 'acquisition_date' and r.stale) as date_stale
	from audit.current_dataset_human_reviews r
	group by r.dataset_id
), quality as (
	select c.dataset_id,
		count(*) filter (where c.layer = 'deadwood') as deadwood_total,
		count(*) filter (where c.layer = 'deadwood' and c.verdict = 'major') as deadwood_major,
		count(*) filter (where c.layer = 'deadwood' and c.verdict = 'minor') as deadwood_minor,
		count(*) filter (where c.layer = 'deadwood' and c.verdict = 'ok') as deadwood_ok,
		count(*) filter (where c.layer = 'forest_cover') as forest_cover_total,
		count(*) filter (where c.layer = 'forest_cover' and c.verdict = 'major') as forest_cover_major,
		count(*) filter (where c.layer = 'forest_cover' and c.verdict = 'minor') as forest_cover_minor,
		count(*) filter (where c.layer = 'forest_cover' and c.verdict = 'ok') as forest_cover_ok
	from audit.tile_calls c
	where c.verdict in ('ok', 'minor', 'major')
	group by c.dataset_id
), aois as (
	-- the AOI the checks work in: a reviewer's before the predicted one, newest first
	select distinct on (a.dataset_id) a.dataset_id, a.created_at, a.source, a.model_version,
		a.geometry -> 'coordinates' = '[]'::jsonb as is_empty
	from public.v2_aois a
	order by a.dataset_id, array_position(array['manual_correction', 'manual', 'ml_prediction'], a.source),
		a.created_at desc, a.id desc
), results as (
	select
		d.id as dataset_id,
		s.current_status,
		coalesce(s.is_aoi_done, false) or s.error_stage = 'aoi_segmentation' as aoi_step_ran,
		coalesce(s.current_status = 'idle' and not s.has_error and s.is_cog_done
			and (coalesce(s.is_combined_model_done, false) or (s.is_deadwood_done and s.is_forest_cover_done)), false)
			as is_processing_done,
		ed.decision as evaluation_decision,
		ed.source as evaluation_source,
		gate.output as evaluation_gate,
		gate.output ->> 'status' as evaluation_gate_status,
		(gate.output ->> 'score')::real as evaluation_score,
		(ed.output ->> 'cog_issue')::boolean as cog_issue,
		(ed.output ->> 'thumbnail_issue')::boolean as thumbnail_issue,
		aoi.dataset_id is not null as aoi_exists,
		aoi.created_at as aoi_created_at,
		aoi.source as aoi_source,
		aoi.model_version as aoi_model_version,
		coalesce(aoi.is_empty, false) as aoi_empty,
		g.output ->> 'status' as georef_check_status,
		(g.output ->> 'offset_m')::real as georef_offset_m,
		rv.georef_status as georef_review_status,
		dt.output as date_output,
		rv.date_replace as date_review_replace,
		case when coalesce(rv.date_replace, (dt.output ->> 'replace')::boolean) then (dt.output ->> 'predicted_date')::date end
			as date_new,
		coalesce(rv.date_stale, false) as date_review_stale,
		meta.metadata -> 'phenology' -> 'phenology_curve' as phenology_curve,
		d.aquisition_year, d.aquisition_month, d.aquisition_day,
		q.deadwood_total, q.deadwood_major, q.deadwood_minor, q.deadwood_ok,
		q.forest_cover_total, q.forest_cover_major, q.forest_cover_minor, q.forest_cover_ok,
		coalesce(rv.evaluation_reviewed, false) as evaluation_reviewed,
		coalesce(rv.georef_reviewed, false) as georef_reviewed,
		exists (select 1 from audit.dataset_human_reviews h where h.dataset_id = d.id and h.in_benchmark)
			or exists (select 1 from audit.tile_human_reviews h where h.dataset_id = d.id and h.in_benchmark) as in_benchmark
	from public.v2_datasets d
	left join public.v2_statuses s on s.dataset_id = d.id
	left join public.v2_metadata meta on meta.dataset_id = d.id
	left join audit.evaluation_decisions ed on ed.dataset_id = d.id
	left join lateral (
		select audit.evaluation_gate_output_v1(g, o.sha256) as output
		from public.v2_evaluation_gates g
		left join public.v2_orthos o on o.dataset_id = g.dataset_id
		where g.dataset_id = d.id
	) gate on true
	left join aois aoi on aoi.dataset_id = d.id
	left join lateral (select audit.georef_output_v1(c) as output from public.v2_georef_checks c where c.dataset_id = d.id) g on true
	left join lateral (
		select audit.acquisition_date_output_v1(e) as output from public.v2_acquisition_date_estimates e where e.dataset_id = d.id
	) dt on true
	left join reviews rv on rv.dataset_id = d.id
	left join quality q on q.dataset_id = d.id
)
select
	dataset_id,
	current_status,
	is_processing_done,
	evaluation_decision,
	evaluation_source,
	evaluation_gate,
	evaluation_score,
	cog_issue,
	thumbnail_issue,
	aoi_exists,
	aoi_created_at,
	aoi_source,
	aoi_model_version,
	coalesce(georef_review_status, georef_check_status) as georef_status,
	georef_offset_m,
	case when georef_review_status is not null then 'reviewer' when georef_check_status is not null then 'check' end
		as georef_source,
	coalesce(date_review_replace, (date_output ->> 'replace')::boolean) as date_replace,
	date_new,
	(date_output ->> 'predicted_date')::date as date_predicted,
	(date_output ->> 'hdi80_days')::integer as date_hdi80_days,
	date_output ->> 'model_version' as date_model_version,
	(date_output ->> 'estimated_at')::timestamptz as date_estimated_at,
	-- at the date the audit gives: the new one where it replaces the reported date
	case when date_new is null
		then public.phenology_probability_at(phenology_curve, aquisition_year, aquisition_month, aquisition_day)
		else public.phenology_probability_at(phenology_curve, extract(year from date_new)::smallint,
			extract(month from date_new)::smallint, extract(day from date_new)::smallint)
	end as phenology_probability,
	deadwood_total,
	deadwood_major,
	deadwood_minor,
	deadwood_ok,
	forest_cover_total,
	forest_cover_major,
	forest_cover_minor,
	forest_cover_ok,
	case when evaluation_decision = 'exclude' then '{}'::text[] else array_remove(array[
		case when evaluation_gate_status = 'review' and not evaluation_reviewed then 'evaluation' end,
		case when aoi_step_ran and not aoi_exists then 'aoi' end,
		case when georef_check_status = 'needs_review' and not georef_reviewed then 'georef' end,
		case when date_review_stale then 'date' end
	], null) end as review_required,
	in_benchmark,
	aoi_empty
from results;

comment on view audit.dataset_outcomes is
	'Audit Review and dataset page: one row per dataset with every check''s outcome and review_required (docs/audit-checks.md).';
grant select on audit.dataset_outcomes to authenticated, analyst;
grant all on audit.dataset_outcomes to service_role;

create view audit.review_list
with (security_invoker = true)
as
select
	d.id as dataset_id,
	d.aquisition_year,
	d.aquisition_month,
	d.aquisition_day,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_1' as admin_level_1,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_3' as admin_level_3,
	coalesce(s.has_ml_tiles, false) as has_ml_tiles,
	(select r from audit.dataset_outcomes r where r.dataset_id = d.id) as outcome,
	o.is_processing_done,
	o.evaluation_decision,
	o.georef_status,
	o.georef_offset_m,
	o.date_replace,
	o.phenology_probability,
	o.review_required,
	o.in_benchmark,
	round(100.0 * o.deadwood_major / nullif(o.deadwood_total, 0))::integer as deadwood_major_share,
	round(100.0 * o.forest_cover_major / nullif(o.forest_cover_total, 0))::integer as forest_cover_major_share,
	greatest(round(100.0 * o.deadwood_major / nullif(o.deadwood_total, 0)),
		round(100.0 * o.forest_cover_major / nullif(o.forest_cover_total, 0)))::integer as major_share,
	s.current_status,
	coalesce(s.is_upload_done, false) as is_upload_done,
	coalesce(s.is_odm_done, false) as is_odm_done,
	coalesce(s.is_ortho_done, false) as is_ortho_done,
	coalesce(s.is_metadata_done, false) as is_metadata_done,
	coalesce(s.is_cog_done, false) as is_cog_done,
	coalesce(s.is_thumbnail_done, false) as is_thumbnail_done,
	coalesce(s.is_deadwood_done, false) as is_deadwood_done,
	coalesce(s.is_forest_cover_done, false) as is_forest_cover_done,
	coalesce(s.is_combined_model_done, false) as is_combined_model_done,
	coalesce(s.is_aoi_done, false) as is_aoi_done,
	coalesce(s.is_embeddings_done, false) as is_embeddings_done,
	coalesce(s.is_doy_estimation_done, false) as is_doy_estimation_done,
	coalesce(s.is_georef_check_done, false) as is_georef_check_done,
	coalesce(s.is_evaluation_gate_done, false) as is_evaluation_gate_done,
	coalesce(s.has_error, false) as has_error,
	case when s.has_error then public.factory_failure_stage(s.error_stage, s.error_message) end as failed_stage,
	case when s.has_error then left(s.error_message, 500) end as error_message,
	coalesce(f.flags, 0) as flags,
	coalesce(c.edits, 0) as edits,
	exists (select 1 from public.reference_datasets r where r.dataset_id = d.id) as reference,
	coalesce(rv.reviewers, '{}') as reviewers
from public.v2_datasets d
join audit.dataset_outcomes o on o.dataset_id = d.id
left join public.v2_statuses s on s.dataset_id = d.id
left join public.v2_metadata meta on meta.dataset_id = d.id
left join (
	select dataset_id, count(*)::integer as flags
	from public.dataset_flags
	where status in ('open', 'acknowledged')
	group by dataset_id
) f on f.dataset_id = d.id
left join (
	select dataset_id, count(*)::integer as edits
	from public.v2_geometry_corrections
	where review_status = 'pending'
	group by dataset_id
) c on c.dataset_id = d.id
left join (
	select dataset_id, array_agg(distinct reviewed_by) as reviewers
	from audit.dataset_human_reviews
	where reviewed_by is not null
	group by dataset_id
) rv on rv.dataset_id = d.id
where not d.archived;

comment on view audit.review_list is
	'Audit Review list: one row per dataset that is not archived, paged and filtered by PostgREST (docs/audit-checks.md).';
grant select on audit.review_list to authenticated, analyst;
grant all on audit.review_list to service_role;

-- As 20261126120400_detach_legacy_audit_writes.sql wrote it.
create view public.v_export_polygon_candidates as
WITH correction_flags AS (
         SELECT c.layer_type,
            c.geometry_id,
            bool_or(c.operation = 'add'::text AND c.review_status = 'approved'::text) AS has_approved_add,
            bool_or(c.operation = 'modify'::text AND c.review_status = 'approved'::text) AS has_approved_modify,
            bool_or(c.operation = 'delete'::text AND c.review_status = 'approved'::text) AS has_approved_delete,
            bool_or(c.operation = 'add'::text AND (COALESCE(c.review_status, ''::text) <> ALL (ARRAY['approved'::text, 'rejected'::text]))) AS has_pending_add,
            bool_or(c.operation = 'modify'::text AND (COALESCE(c.review_status, ''::text) <> ALL (ARRAY['approved'::text, 'rejected'::text]))) AS has_pending_modify,
            bool_or(c.operation = 'delete'::text AND (COALESCE(c.review_status, ''::text) <> ALL (ARRAY['approved'::text, 'rejected'::text]))) AS has_pending_delete
           FROM v2_geometry_corrections c
          GROUP BY c.layer_type, c.geometry_id
        ), approved_replacements AS (
         SELECT c.layer_type,
            c.original_geometry_id AS geometry_id,
            true AS replaced_by_approved_modify
           FROM v2_geometry_corrections c
          WHERE c.operation = 'modify'::text AND c.review_status = 'approved'::text AND c.original_geometry_id IS NOT NULL
          GROUP BY c.layer_type, c.original_geometry_id
        ), deadwood AS (
         SELECT 'deadwood'::text AS layer_type,
            dg.id AS geometry_id,
            dg.label_id,
            l.dataset_id,
            l.label_source::text AS label_source,
            l.is_active AS label_is_active,
            COALESCE(dg.is_deleted, false) AS is_deleted_in_table,
            COALESCE(cf.has_approved_add, false) AS has_approved_add,
            COALESCE(cf.has_approved_modify, false) AS has_approved_modify,
            COALESCE(cf.has_approved_delete, false) AS has_approved_delete,
            COALESCE(cf.has_pending_add, false) AS has_pending_add,
            COALESCE(cf.has_pending_modify, false) AS has_pending_modify,
            COALESCE(cf.has_pending_delete, false) AS has_pending_delete,
            COALESCE(ar.replaced_by_approved_modify, false) AS replaced_by_approved_modify,
            dg.geometry,
            dg.area_m2,
            dg.properties,
            dg.created_at,
            dg.updated_at
           FROM v2_deadwood_geometries dg
             JOIN v2_labels l ON l.id = dg.label_id
             JOIN v2_model_preferences mp ON mp.label_data = 'deadwood'::text AND l.model_config = mp.model_config
             LEFT JOIN correction_flags cf ON cf.layer_type = 'deadwood'::text AND cf.geometry_id = dg.id
             LEFT JOIN approved_replacements ar ON ar.layer_type = 'deadwood'::text AND ar.geometry_id = dg.id
          WHERE l.label_source = 'model_prediction'::"LabelSource"
        ), forest_cover AS (
         SELECT 'forest_cover'::text AS layer_type,
            fg.id AS geometry_id,
            fg.label_id,
            l.dataset_id,
            l.label_source::text AS label_source,
            l.is_active AS label_is_active,
            COALESCE(fg.is_deleted, false) AS is_deleted_in_table,
            COALESCE(cf.has_approved_add, false) AS has_approved_add,
            COALESCE(cf.has_approved_modify, false) AS has_approved_modify,
            COALESCE(cf.has_approved_delete, false) AS has_approved_delete,
            COALESCE(cf.has_pending_add, false) AS has_pending_add,
            COALESCE(cf.has_pending_modify, false) AS has_pending_modify,
            COALESCE(cf.has_pending_delete, false) AS has_pending_delete,
            COALESCE(ar.replaced_by_approved_modify, false) AS replaced_by_approved_modify,
            fg.geometry,
            fg.area_m2,
            fg.properties,
            fg.created_at,
            fg.updated_at
           FROM v2_forest_cover_geometries fg
             JOIN v2_labels l ON l.id = fg.label_id
             JOIN v2_model_preferences mp ON mp.label_data = 'forest_cover'::text AND l.model_config = mp.model_config
             LEFT JOIN correction_flags cf ON cf.layer_type = 'forest_cover'::text AND cf.geometry_id = fg.id
             LEFT JOIN approved_replacements ar ON ar.layer_type = 'forest_cover'::text AND ar.geometry_id = fg.id
          WHERE l.label_source = 'model_prediction'::"LabelSource"
        ), resolved_polygons AS (
         SELECT p_1.layer_type,
            p_1.geometry_id AS id,
            p_1.label_id,
            p_1.dataset_id,
            p_1.label_source,
                CASE
                    WHEN p_1.has_approved_delete THEN false
                    WHEN p_1.replaced_by_approved_modify THEN false
                    WHEN p_1.has_approved_add OR p_1.has_approved_modify THEN true
                    WHEN p_1.has_pending_add OR p_1.has_pending_modify THEN false
                    WHEN p_1.has_pending_delete THEN true
                    ELSE NOT p_1.is_deleted_in_table
                END AS is_active,
            p_1.is_deleted_in_table AS is_deleted,
            NOT (p_1.has_approved_add OR p_1.has_approved_modify OR p_1.has_pending_add OR p_1.has_pending_modify) AS is_original_prediction_geometry,
            false AS has_pending_model_edits,
            'approved_state'::text AS recommended_export_mode,
            p_1.label_is_active,
            p_1.geometry,
            p_1.area_m2,
            p_1.properties,
            p_1.created_at,
            p_1.updated_at
           FROM ( SELECT deadwood.layer_type,
                    deadwood.geometry_id,
                    deadwood.label_id,
                    deadwood.dataset_id,
                    deadwood.label_source,
                    deadwood.label_is_active,
                    deadwood.is_deleted_in_table,
                    deadwood.has_approved_add,
                    deadwood.has_approved_modify,
                    deadwood.has_approved_delete,
                    deadwood.has_pending_add,
                    deadwood.has_pending_modify,
                    deadwood.has_pending_delete,
                    deadwood.replaced_by_approved_modify,
                    deadwood.geometry,
                    deadwood.area_m2,
                    deadwood.properties,
                    deadwood.created_at,
                    deadwood.updated_at
                   FROM deadwood
                UNION ALL
                 SELECT forest_cover.layer_type,
                    forest_cover.geometry_id,
                    forest_cover.label_id,
                    forest_cover.dataset_id,
                    forest_cover.label_source,
                    forest_cover.label_is_active,
                    forest_cover.is_deleted_in_table,
                    forest_cover.has_approved_add,
                    forest_cover.has_approved_modify,
                    forest_cover.has_approved_delete,
                    forest_cover.has_pending_add,
                    forest_cover.has_pending_modify,
                    forest_cover.has_pending_delete,
                    forest_cover.replaced_by_approved_modify,
                    forest_cover.geometry,
                    forest_cover.area_m2,
                    forest_cover.properties,
                    forest_cover.created_at,
                    forest_cover.updated_at
                   FROM forest_cover) p_1
        )
 SELECT p.layer_type,
    p.id,
    p.label_id,
    p.dataset_id,
    p.label_source,
    p.is_active,
    p.is_deleted,
    p.is_original_prediction_geometry,
    p.has_pending_model_edits,
    p.recommended_export_mode,
    decision.decision AS audit_decision,
    p.geometry,
    p.area_m2,
    p.properties,
    p.created_at,
    p.updated_at
   FROM resolved_polygons p
     LEFT JOIN audit.evaluation_decisions decision ON decision.dataset_id = p.dataset_id
  WHERE p.is_active AND p.label_is_active;
revoke all on table public.v_export_polygon_candidates from anon, authenticated;
grant select on table public.v_export_polygon_candidates to service_role;

-- As 20261126120400_detach_legacy_audit_writes.sql wrote it.
create view public.factory_dataset_records with (security_invoker = true) as
SELECT d.id AS dataset_id,
    d.file_name,
    d.created_at,
    d.user_id,
    u.email::text AS user_email,
    ui.organisation,
    d.archived,
        CASE
            WHEN q.is_processing THEN 'claimed'::text
            WHEN s.has_error THEN 'failed'::text
            WHEN q.id IS NOT NULL THEN 'queued'::text
            WHEN s.current_status <> 'idle'::v2_status THEN 'uncertain'::text
            WHEN ready.value THEN 'ready'::text
            ELSE 'incomplete'::text
        END AS state,
    s.current_status::text AS stage,
    COALESCE(s.has_error, false) AS has_error,
    "left"(s.error_message, 2000) AS error_message,
    q.claimed_by AS worker_id,
    q.claimed_at,
    q.created_at AS queued_at,
    q.priority AS queue_priority,
    q.task_types,
    GREATEST(s.updated_at, ( SELECT l.created_at
           FROM v2_logs l
          WHERE l.dataset_id = d.id
          ORDER BY l.created_at DESC
         LIMIT 1), q.claimed_at) AS last_signal_at,
    ready.value AS is_ready,
    COALESCE(s.is_upload_done, false) AS upload_done,
    COALESCE(n.status, 'none'::text) AS notification_state,
    COALESCE(delivery.problem, false) AS notification_problem,
    COALESCE(pub.status, 'none'::text) AS publication_state,
    COALESCE(reports.open_reports, 0::bigint) AS open_reports,
    (EXISTS ( SELECT 1
           FROM audit.evaluation_decisions a
          WHERE a.dataset_id = d.id AND a.decision IS NOT NULL)) AS has_audit,
    'unknown'::text AS intent
   FROM v2_datasets d
     LEFT JOIN auth.users u ON u.id = d.user_id
     LEFT JOIN ( SELECT DISTINCT ON (user_info."user") user_info."user",
            user_info.organisation
           FROM user_info
          ORDER BY user_info."user", user_info.id) ui ON ui."user" = d.user_id
     LEFT JOIN v2_statuses s ON s.dataset_id = d.id
     LEFT JOIN ( SELECT DISTINCT ON (v2_queue.dataset_id) v2_queue.dataset_id,
            v2_queue.id,
            v2_queue.is_processing,
            v2_queue.claimed_by,
            v2_queue.claimed_at,
            v2_queue.created_at,
            v2_queue.priority,
            v2_queue.task_types
           FROM v2_queue
          ORDER BY v2_queue.dataset_id, v2_queue.is_processing DESC, v2_queue.priority DESC, v2_queue.created_at, v2_queue.id) q ON q.dataset_id = d.id
     LEFT JOIN ( SELECT DISTINCT ON (processing_notification_events.dataset_id) processing_notification_events.dataset_id,
            processing_notification_events.status
           FROM processing_notification_events
          ORDER BY processing_notification_events.dataset_id, processing_notification_events.created_at DESC, processing_notification_events.id DESC) n ON n.dataset_id = d.id
     LEFT JOIN ( SELECT DISTINCT ON (j.dataset_id) j.dataset_id,
            p.status
           FROM data_publication p
             JOIN jt_data_publication_datasets j ON j.publication_id = p.id
          ORDER BY j.dataset_id, p.created_at DESC, p.id DESC) pub ON pub.dataset_id = d.id
     LEFT JOIN ( SELECT processing_notification_events.dataset_id,
            true AS problem
           FROM processing_notification_events
          WHERE processing_notification_events.status = 'failed'::text OR (processing_notification_events.status = ANY (ARRAY['pending'::text, 'sending'::text])) AND processing_notification_events.next_attempt_at < now()
          GROUP BY processing_notification_events.dataset_id) delivery ON delivery.dataset_id = d.id
     LEFT JOIN ( SELECT dataset_flags.dataset_id,
            count(*) AS open_reports
           FROM dataset_flags
          WHERE dataset_flags.status <> 'resolved'::text
          GROUP BY dataset_flags.dataset_id) reports ON reports.dataset_id = d.id
     CROSS JOIN LATERAL ( SELECT factory_status_ready(s.*, d.file_name) AS value) ready;
revoke all on table public.factory_dataset_records from anon, authenticated;

-- As 20261006090000_factory_attention_by_cause.sql wrote it.
create view public.factory_attention_records with (security_invoker=true) as
select r.*,reason.value as attention_reason,
 case reason.value when 'failed' then failure.since when 'uncertain' then s.updated_at
 when 'overdue' then m.uploaded_at when 'delivery' then delivery.since
 when 'report' then report.since when 'silent' then r.last_signal_at end as attention_since,
 case reason.value when 'failed' then 1 when 'uncertain' then 2 when 'overdue' then 3
 when 'delivery' then 4 when 'report' then 5 when 'silent' then 6 end as attention_rank,
 failure.since as failure_since,delivery.since as delivery_since,report.since as report_since,
 case when reason.value='failed' then public.factory_failure_stage(s.error_stage,r.error_message) end as failure_stage,
 case when reason.value='failed' then public.factory_failure_kind(r.error_message) end as failure_kind,
 team.user_id is not null as team_upload
from public.factory_dataset_records r
left join public.v2_statuses s on s.dataset_id=r.dataset_id
left join public.factory_submissions m on m.dataset_id=r.dataset_id
left join (select dataset_id,failed_at as since from public.factory_failure_episodes where recovered_at is null) failure on failure.dataset_id=r.dataset_id
left join (select dataset_id,min(created_at) as since from public.processing_notification_events
 where status='failed' or (status in ('pending','sending') and next_attempt_at<now()) group by dataset_id) delivery on delivery.dataset_id=r.dataset_id
left join (select dataset_id,min(created_at) as since from public.dataset_flags where status<>'resolved' group by dataset_id) report on report.dataset_id=r.dataset_id
left join (select user_id from public.privileged_users where can_audit) team on team.user_id=r.user_id
cross join lateral(select case
 when r.has_error and r.state<>'claimed' then 'failed'
 when r.state='uncertain' then 'uncertain'
 when m.first_ready_at is null and m.workflow='geotiff' and m.input_bytes<1073741824 and m.uploaded_at<now()-interval '2 hours'
  and team.user_id is null then 'overdue'
 when r.notification_problem then 'delivery'
 when r.open_reports>0 then 'report'
 when r.state='claimed' and r.last_signal_at<now()-interval '1 hour' then 'silent'
 end as value) reason;
revoke all on table public.factory_attention_records from anon, authenticated;

-- As 20260924100000_factory_retained_outcomes.sql wrote it (it returns the view's rows).
create function public.factory_filtered_datasets(p_filters jsonb)
returns setof public.factory_attention_records
language sql stable as $$
  select r.* from public.factory_attention_records r
  left join public.factory_submissions m on m.dataset_id=r.dataset_id
  where (coalesce(p_filters->>'workflow','all')='all' or case when lower(r.file_name) like '%.zip' then 'odm' else 'geotiff' end=p_filters->>'workflow')
  and (coalesce(p_filters->>'size','all')='all'
    or (p_filters->>'size'='unknown' and r.dataset_id not in(select u.dataset_id from public.factory_historical_uploads u where u.input_bytes is not null))
    or r.dataset_id in(select u.dataset_id from public.factory_historical_uploads u
     where (p_filters->>'size'='small' and u.input_bytes<1073741824) or (p_filters->>'size'='large' and u.input_bytes>=1073741824)))
  and (not p_filters ? 'metric' or case p_filters->>'metric'
    when 'waiting' then not r.is_ready and r.dataset_id in(select e.dataset_id from public.factory_outcome_evidence e where e.first_result_at is null)
    when 'failed_submission' then not r.is_ready and r.has_error and r.dataset_id in(select e.dataset_id from public.factory_outcome_evidence e where e.first_result_at is null)
    when 'overdue' then m.first_ready_at is null and m.workflow='geotiff' and m.input_bytes<1073741824 and m.uploaded_at<now()-interval '2 hours'
    when 'unresolved_failure' then exists(select 1 from public.factory_failure_episodes f where f.dataset_id=r.dataset_id and f.recovered_at is null)
    else r.dataset_id in(select e.dataset_id from public.factory_metric_events e where e.metric=p_filters->>'metric'
      and (not p_filters ? 'metric_after' or e.happened_at>=(p_filters->>'metric_after')::timestamptz)
      and (not p_filters ? 'metric_before' or e.happened_at<(p_filters->>'metric_before')::timestamptz)) end)
  and (coalesce(p_filters->>'archived','no')='all'
    or r.archived=(coalesce(p_filters->>'archived','no')='yes'))
  and (coalesce(p_filters->>'search','')='' or concat_ws(' ',r.dataset_id::text,r.file_name,r.user_email,r.organisation)
    ilike '%' || (p_filters->>'search') || '%')
  and (coalesce(p_filters->>'state','all')='all' or r.state=p_filters->>'state')
  and (coalesce(p_filters->>'worker','')='' or r.worker_id=p_filters->>'worker')
  and (coalesce(p_filters->>'contributor','')='' or r.user_id=(p_filters->>'contributor')::uuid)
  and (not p_filters ? 'created_after' or r.created_at >= (p_filters->>'created_after')::timestamptz)
  and (not p_filters ? 'created_before' or r.created_at < (p_filters->>'created_before')::timestamptz)
  and (not p_filters ? 'ids' or r.dataset_id = any(array(select value::bigint from jsonb_array_elements_text(p_filters->'ids'))))
  and (coalesce(p_filters->>'notification','all')='all'
    or (p_filters->>'notification'='problem' and r.notification_problem)
    or r.notification_state=p_filters->>'notification')
  and (coalesce(p_filters->>'publication','all')='all' or r.publication_state=p_filters->>'publication')
  and (coalesce(p_filters->>'reports','')<>'open' or r.open_reports>0)
  and (not p_filters ? 'uploaded' or r.upload_done=(p_filters->>'uploaded')::boolean)
  and (not p_filters ? 'has_error' or r.has_error=(p_filters->>'has_error')::boolean)
  and (not p_filters ? 'has_audit' or r.has_audit=(p_filters->>'has_audit')::boolean)
  and (not p_filters ? 'ready' or r.is_ready=(p_filters->>'ready')::boolean)
  and (not coalesce((p_filters->>'attention')::boolean,false)
    or r.attention_reason is not null);
$$;
revoke all on function public.factory_filtered_datasets(jsonb) from public, anon, authenticated;
