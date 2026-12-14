-- Fallback AOIs (DT-1682): manual AOIs that count only while a dataset has no model AOI.
--
-- The effective AOI (public.v2_dataset_aoi) becomes: the reviewer's pick, else a manual AOI,
-- else the newest model version's, else a fallback AOI, else a prediction without a model
-- version (restored or lidar-derived, which a manual AOI already outranked). A manual AOI is a
-- fallback when
--   no_model_shown        a person drew it with no model AOI to start from: no model
--                         version's AOI of the dataset existed yet and it corrects none
--                         (before the AOI model existed, or before it ran on the dataset)
--   unchanged_model_copy  it is a copy of an earlier model AOI of the dataset (IoU >= 0.99),
--                         stored by the audit page before it saved only edits (July 2026)
-- A new model AOI on such a dataset then counts instead, as a reviewer's pick still does.
set local lock_timeout = '5s';

create table public.v2_aoi_fallbacks (
	aoi_id bigint primary key references public.v2_aois (id) on delete cascade,
	reason text not null check (reason in ('no_model_shown', 'unchanged_model_copy')),
	created_at timestamptz not null default now()
);
comment on table public.v2_aoi_fallbacks is
	'Manual AOIs that rank below every model version in public.v2_dataset_aoi, and why (DT-1682).';

alter table public.v2_aoi_fallbacks enable row level security;
-- Readable wherever the AOI is; written by migrations only.
create policy "Read AOI fallbacks like the AOI" on public.v2_aoi_fallbacks
	for select to anon, authenticated
	using (exists (select 1 from public.v2_aois a where a.id = v2_aoi_fallbacks.aoi_id));
create policy analyst_select on public.v2_aoi_fallbacks for select to analyst using (true);
grant select on public.v2_aoi_fallbacks to anon, authenticated, analyst;
grant all on public.v2_aoi_fallbacks to service_role;

insert into public.v2_aoi_fallbacks (aoi_id, reason)
select a.id, 'no_model_shown'
from public.v2_aois a
where a.source in ('manual', 'manual_correction')
	and not exists (
		select 1 from public.v2_aois m
		where m.dataset_id = a.dataset_id and m.source = 'ml_prediction' and m.model_version is not null
			and (m.created_at < a.created_at or m.id = a.corrected_from_aoi_id)
	);

insert into public.v2_aoi_fallbacks (aoi_id, reason)
select distinct a.id, 'unchanged_model_copy'
from public.v2_aois a
join public.v2_aois m on m.dataset_id = a.dataset_id and m.source = 'ml_prediction'
	and m.model_version is not null and m.created_at < a.created_at
cross join lateral (
	select st_makevalid(st_setsrid(st_geomfromgeojson(a.geometry::text), 4326)) as mine,
		st_makevalid(st_setsrid(st_geomfromgeojson(m.geometry::text), 4326)) as model
) g
where a.source in ('manual', 'manual_correction')
	and not exists (select 1 from public.v2_aoi_fallbacks f where f.aoi_id = a.id)
	and st_area(st_union(g.mine, g.model)::geography) > 0
	and st_area(st_intersection(g.mine, g.model)::geography) / st_area(st_union(g.mine, g.model)::geography) >= 0.99;

-- Only the fallback rank and the appended is_fallback change from
-- 20261214120000_aoi_versions_and_selection.sql.
create or replace view public.v2_dataset_aoi
with (security_invoker = true)
as
select distinct on (a.dataset_id)
	a.*,
	s.aoi_id is not null as is_selected,
	s.selected_by,
	s.selected_at,
	f.aoi_id is not null as is_fallback
from public.v2_aois a
left join public.v2_aoi_selections s on s.dataset_id = a.dataset_id and s.aoi_id = a.id
left join public.v2_aoi_fallbacks f on f.aoi_id = a.id
order by a.dataset_id,
	s.aoi_id is null,
	case when f.aoi_id is not null then 4
		when a.source = 'ml_prediction' and a.model_version is null then 5
		else array_position(array['manual_correction', 'manual', 'ml_prediction'], a.source) end,
	substring(a.model_version from '_v([0-9]+)$')::integer desc nulls last,
	a.created_at desc,
	a.id desc;
comment on view public.v2_dataset_aoi is
	'One effective AOI per dataset: the reviewer''s pick, else a manual AOI, else the newest model version, else a fallback AOI, else another prediction (DT-1676, DT-1682).';

-- A fallback marked or removed later changes the effective AOI like an AOI edit does. (When
-- the AOI itself is deleted, its own v2_aois trigger recomputes.)
create function public.v2_aoi_fallbacks_refresh_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
	d bigint;
begin
	select a.dataset_id into d from public.v2_aois a
	where a.id = case when tg_op = 'DELETE' then old.aoi_id else new.aoi_id end;
	if d is not null then
		perform public.recompute_tile_aoi_membership(d);
	end if;
	return null;
end;
$$;
-- only its trigger runs it
revoke all on function public.v2_aoi_fallbacks_refresh_membership() from public, anon, authenticated;

create trigger v2_aoi_fallbacks_refresh_membership_trg
	after insert or update or delete on public.v2_aoi_fallbacks
	for each row execute function public.v2_aoi_fallbacks_refresh_membership();

-- Datasets where a fallback now gives way to a model AOI.
do $$
declare
	d bigint;
begin
	for d in
		select distinct a.dataset_id from public.v2_aoi_fallbacks f
		join public.v2_aois a on a.id = f.aoi_id
		where exists (
				select 1 from public.v2_aois m
				where m.dataset_id = a.dataset_id and m.source = 'ml_prediction' and m.model_version is not null
			)
			and exists (select 1 from public.v2_tile_embeddings e where e.dataset_id = a.dataset_id)
	loop
		perform public.recompute_tile_aoi_membership(d);
	end loop;
end;
$$;

-- The audit outcomes say whether the effective AOI is a fallback: only the aois CTE and the
-- appended aoi_fallback change from 20261214120000_aoi_versions_and_selection.sql.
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
		gate.output ->> 'status' as evaluation_gate_status,
		(gate.output ->> 'score')::real as evaluation_score,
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
	aoi_empty,
	aoi_id,
	aoi_selected,
	aoi_selected_at,
	aoi_fallback
from results;

comment on view audit.dataset_outcomes is
	'Audit Review and dataset page: one row per dataset with every check''s outcome and review_required (docs/audit-checks.md).';
grant select on audit.dataset_outcomes to authenticated, analyst;
grant all on audit.dataset_outcomes to service_role;

-- The list's AOI in use filter names fallbacks: only aoi_version's fallback case changes from
-- 20261215100000_review_list_aoi_version.sql.
create or replace view audit.review_list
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
	coalesce(rv.reviewers, '{}') as reviewers,
	o.evaluation_score,
	o.aoi_selected,
	case
		when not o.aoi_exists then null
		when o.aoi_fallback then 'fallback'
		when o.aoi_source in ('manual', 'manual_correction') then 'manual'
		else coalesce(o.aoi_model_version, 'prediction')
	end as aoi_version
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
