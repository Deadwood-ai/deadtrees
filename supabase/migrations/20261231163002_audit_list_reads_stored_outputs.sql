-- The Audit Review list reads each check's outcome without its evidence (DT-1709).
--
-- audit.review_list filters, counts and sorts on audit.dataset_outcomes, so what the view reads
-- for one of those columns it reads for every dataset. Two columns are read more cheaply, with
-- the same rows as before:
-- - the georeferencing output from v2_georef_checks.audit_output (20261231163000);
-- - the evaluation gate's status and score from audit.evaluation_gate_call_v1
--   (20261231162620) and the gate's row. Its whole output, which loads the row's views, is
--   built only for the rows whose evaluation_gate is asked for.
-- From 20261215160400_patch_quality_readers.sql with only that changed. Nothing is rewritten;
-- replacing the view takes a short lock on it.
set local lock_timeout = '5s';

-- The view trusts the column from here on, and the processor may update the table directly: an
-- update of the output alone is worked out from the evidence again too. Not in 20261231163000,
-- where it would make the backfill work every output out twice, holding the row locks.
create or replace trigger set_georef_audit_output
	before insert or update of decision, reference_evidence, audit_output on public.v2_georef_checks
	for each row execute function internal.set_georef_audit_output();

create or replace view audit.dataset_outcomes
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
	-- the classifier's verdicts on the preferred models' predictions (audit.patch_quality_layers):
	-- tiles at least 90 % inside the AOI; ambiguous tiles are not in the total
	select p.dataset_id,
		max(p.ok + p.minor + p.major) filter (where p.layer = 'deadwood')::bigint as deadwood_total,
		max(p.major) filter (where p.layer = 'deadwood')::bigint as deadwood_major,
		max(p.minor) filter (where p.layer = 'deadwood')::bigint as deadwood_minor,
		max(p.ok) filter (where p.layer = 'deadwood')::bigint as deadwood_ok,
		max(p.ok + p.minor + p.major) filter (where p.layer = 'forest_cover')::bigint as forest_cover_total,
		max(p.major) filter (where p.layer = 'forest_cover')::bigint as forest_cover_major,
		max(p.minor) filter (where p.layer = 'forest_cover')::bigint as forest_cover_minor,
		max(p.ok) filter (where p.layer = 'forest_cover')::bigint as forest_cover_ok
	from audit.patch_quality_layers p
	where p.is_preferred
	group by p.dataset_id
), aois as (
	-- the AOI the checks work in: the dataset's effective AOI (public.v2_dataset_aoi)
	select a.dataset_id, a.id, a.created_at, a.source, a.model_version, a.is_selected, a.selected_at, a.is_fallback,
		a.geometry -> 'coordinates' = '[]'::jsonb as is_empty
	from public.v2_dataset_aoi a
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
		gate.status as evaluation_gate_status,
		gate.score as evaluation_score,
		(ed.output ->> 'cog_issue')::boolean as cog_issue,
		(ed.output ->> 'thumbnail_issue')::boolean as thumbnail_issue,
		aoi.dataset_id is not null as aoi_exists,
		aoi.created_at as aoi_created_at,
		aoi.source as aoi_source,
		aoi.model_version as aoi_model_version,
		coalesce(aoi.is_empty, false) as aoi_empty,
		aoi.id as aoi_id,
		coalesce(aoi.is_selected, false) as aoi_selected,
		aoi.selected_at as aoi_selected_at,
		coalesce(aoi.is_fallback, false) as aoi_fallback,
		g.audit_output ->> 'status' as georef_check_status,
		(g.audit_output ->> 'offset_m')::real as georef_offset_m,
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
		select audit.evaluation_gate_output_v1(g, o.sha256) as output, c.status, g.score
		from public.v2_evaluation_gates g
		left join public.v2_orthos o on o.dataset_id = g.dataset_id
		cross join lateral audit.evaluation_gate_call_v1(g.ortho_sha256, o.sha256, g.empty, g.score, g.thresholds) c
		where g.dataset_id = d.id
	) gate on true
	left join aois aoi on aoi.dataset_id = d.id
	left join public.v2_georef_checks g on g.dataset_id = d.id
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
	aoi_empty,
	aoi_id,
	aoi_selected,
	aoi_selected_at,
	aoi_fallback
from results;
