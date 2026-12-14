-- Every AOI version is kept, and each dataset has one effective AOI (DT-1676).
--
-- A new AOI model version adds its AOI next to the earlier versions' instead of replacing
-- them, and an audit reviewer can pick which of a dataset's AOIs counts. Until now four
-- rules decided which AOI counts (the newest row; reviewer before prediction; the
-- processor's, which skipped empty rows; or every row), so the map and the audit step
-- could show different AOIs. public.v2_dataset_aoi is now the one rule, and every reader
-- uses it:
--   1. the AOI a reviewer picked (public.v2_aoi_selections)
--   2. else an AOI a person drew: a correction, then a manual AOI
--   3. else the newest model version's prediction (aoi_segmentation_v2 before _v1)
--   4. newest first within each, then the highest id
-- The pick stays when a new model version arrives; it goes when its AOI is deleted.
set local lock_timeout = '5s';

-- A rerun of a model version updates its own AOI in place (so a pick or a correction that
-- points at it stays valid); another version adds a row.
create unique index v2_aois_one_prediction_per_model_version on public.v2_aois (dataset_id, model_version)
	where source = 'ml_prediction' and model_version is not null;

-- Target of the selection's foreign key, which keeps a pick on its own dataset's AOIs.
alter table public.v2_aois add constraint v2_aois_id_dataset_id_key unique (id, dataset_id);

create table public.v2_aoi_selections (
	dataset_id bigint primary key references public.v2_datasets (id) on delete cascade,
	aoi_id bigint not null,
	selected_by uuid not null default auth.uid(),
	selected_at timestamptz not null default now(),
	foreign key (aoi_id, dataset_id) references public.v2_aois (id, dataset_id) on delete cascade
);
comment on table public.v2_aoi_selections is
	'The AOI an audit reviewer picked for a dataset; it overrides the default in public.v2_dataset_aoi.';
create index v2_aoi_selections_aoi_id_idx on public.v2_aoi_selections (aoi_id);

alter table public.v2_aoi_selections enable row level security;
-- Readable wherever the picked AOI is.
create policy "Read AOI selections like the AOI" on public.v2_aoi_selections
	for select to anon, authenticated
	using (exists (select 1 from public.v2_aois a where a.id = v2_aoi_selections.aoi_id));
create policy "Auditors pick the AOI" on public.v2_aoi_selections
	for all to authenticated
	using ((select public.can_audit()))
	with check ((select public.can_audit()) and selected_by = (select auth.uid()));
create policy analyst_select on public.v2_aoi_selections for select to analyst using (true);
grant select on public.v2_aoi_selections to anon, authenticated, analyst;
grant insert, update, delete on public.v2_aoi_selections to authenticated;
grant all on public.v2_aoi_selections to service_role;

-- A pick is an audit edit: only the page holding the audit lease may change it.
create trigger guard_aoi_selection_audit_lease before insert or update or delete on public.v2_aoi_selections
	for each row execute function public.guard_dataset_audit_lease();

create view public.v2_dataset_aoi
with (security_invoker = true)
as
select distinct on (a.dataset_id)
	a.*,
	s.aoi_id is not null as is_selected,
	s.selected_by,
	s.selected_at
from public.v2_aois a
left join public.v2_aoi_selections s on s.dataset_id = a.dataset_id and s.aoi_id = a.id
order by a.dataset_id,
	s.aoi_id is null,
	array_position(array['manual_correction', 'manual', 'ml_prediction'], a.source),
	substring(a.model_version from '_v([0-9]+)$')::integer desc nulls last,
	a.created_at desc,
	a.id desc;
comment on view public.v2_dataset_aoi is
	'One effective AOI per dataset: the reviewer''s pick, else a person''s AOI, else the newest model version (DT-1676).';
grant select on public.v2_dataset_aoi to anon, authenticated, analyst;
grant all on public.v2_dataset_aoi to service_role;

-- Tile search keeps the tiles inside the effective AOI. Only the AOI lookup changes from
-- 20260711120000_require-tiles-fully-within-aoi.sql.
create or replace function public.recompute_tile_aoi_membership(p_dataset_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  aoi_geom geometry;
begin
  -- Serialize concurrent recomputes of the same dataset (see 20260710120000): both
  -- delete+insert below and can otherwise collide on the membership PK under READ
  -- COMMITTED. Transaction-scoped; different datasets take different keys.
  perform pg_advisory_xact_lock(hashtext('recompute_tile_aoi_membership'), p_dataset_id::int);

  delete from public.v2_tile_aoi_membership where dataset_id = p_dataset_id;

  -- Nothing to do for the ~98% of AOI edits on datasets without embeddings.
  if not exists (
    select 1 from public.v2_tile_embeddings e where e.dataset_id = p_dataset_id
  ) then
    return;
  end if;

  -- The dataset's effective AOI. Validate once (self-intersecting model polygons would
  -- break ST_Covers) so the row-wise predicate below reuses one prepared geometry.
  select st_makevalid(st_setsrid(st_geomfromgeojson(a.geometry::text), 4326))
    into aoi_geom
  from public.v2_dataset_aoi a
  where a.dataset_id = p_dataset_id;

  if aoi_geom is null then
    -- No AOI: nothing to restrict to, so every tile stays searchable.
    insert into public.v2_tile_aoi_membership (tile_id, dataset_id, in_aoi)
    select e.id, p_dataset_id, true
    from public.v2_tile_embeddings e
    where e.dataset_id = p_dataset_id;
    return;
  end if;

  -- Fully-contained only: ST_Covers(aoi, tile) is true iff no point of the tile lies
  -- outside the AOI. Tested against the whole polygon (not subdivided pieces), see
  -- 20260711120000_require-tiles-fully-within-aoi.sql.
  insert into public.v2_tile_aoi_membership (tile_id, dataset_id, in_aoi)
  select e.id, p_dataset_id, st_covers(aoi_geom, e.geometry)
  from public.v2_tile_embeddings e
  where e.dataset_id = p_dataset_id;
end;
$$;

-- A new or removed pick changes the effective AOI like an AOI edit does.
create trigger v2_aoi_selections_refresh_membership_trg
	after insert or update or delete on public.v2_aoi_selections
	for each row execute function public.v2_aois_refresh_membership();

-- The datasets whose effective AOI can differ from the newest row, which membership used.
do $$
declare
	d bigint;
begin
	for d in
		select a.dataset_id from public.v2_aois a
		where exists (select 1 from public.v2_tile_embeddings e where e.dataset_id = a.dataset_id)
		group by a.dataset_id having count(*) > 1
	loop
		perform public.recompute_tile_aoi_membership(d);
	end loop;
end;
$$;

-- The audit outcomes read the effective AOI and say whether a reviewer picked it. Only the
-- aois CTE and the three new columns at the end change from
-- 20261208120300_evaluation_decisions_read_the_gate.sql.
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
	select a.dataset_id, a.id, a.created_at, a.source, a.model_version, a.is_selected, a.selected_at,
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
	aoi_selected_at
from results;

comment on view audit.dataset_outcomes is
	'Audit Review and dataset page: one row per dataset with every check''s outcome and review_required (docs/audit-checks.md).';
grant select on audit.dataset_outcomes to authenticated, analyst;
grant all on audit.dataset_outcomes to service_role;

-- The Audit Review list filters on a frozen AOI: audit.review_list gains aoi_selected at its end
-- (create or replace keeps every other column as 20261209144233_review_list_evaluation_score.sql wrote it).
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
	o.aoi_selected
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
