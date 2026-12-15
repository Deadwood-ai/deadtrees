-- The audit reads the patch classifier (DT-1677, docs/patch-quality.md) instead of the LLM
-- prediction quality runs, which 20261215160500 moves to audit_legacy.
--
-- audit.patch_quality_layers lists the complete scorings of the classifier version in use, one
-- per prediction label, with its verdict counts; is_preferred marks the preferred model's label
-- of each layer (v2_model_preferences), whose counts are the dataset's (audit.dataset_outcomes,
-- so audit.review_list and the dataset summary). A person's tile review no longer changes the
-- counts: the segmentation audit never asks for review, and tile reviews label the benchmark.
-- audit.patch_quality_tiles gives a scoring's tiles with their footprints for the map.
-- audit.draw_target draws benchmark tiles from the classifier's tiles; a drawn or reviewed tile
-- becomes an audit.tiles row (audit.ensure_tile), which tile reviews and frozen images point to.
set local lock_timeout = '5s';

-- The classifier version the audit reads; a new version is a new migration.
create function internal.patch_quality_version()
returns text
language sql immutable
set search_path = ''
as $$ select 'patch_quality_v1' $$;
grant execute on function internal.patch_quality_version() to anon, authenticated, analyst, service_role;

create view audit.patch_quality_layers
with (security_invoker = true)
as
select
	q.id as scoring_id,
	q.dataset_id,
	q.label_id,
	q.layer,
	q.model_config ->> 'module' as model,
	exists (
		select 1 from public.v2_model_preferences mp
		where mp.label_data = q.layer and mp.model_config = q.model_config
	) as is_preferred,
	q.context_label_id,
	q.model_version,
	q.tiles,
	q.inside,
	q.ok,
	q.minor,
	q.major,
	q.ambiguous,
	q.completed_at
from public.v2_patch_quality q
where q.complete and q.model_version = internal.patch_quality_version();

comment on view audit.patch_quality_layers is
	'Patch classifier: per dataset the scored prediction labels of the version in use, with verdict counts over tiles at least 90 % inside the AOI; is_preferred counts for the dataset (docs/patch-quality.md).';
grant select on audit.patch_quality_layers to authenticated, analyst;
grant all on audit.patch_quality_layers to service_role;

-- A scoring's tiles for the map: window, footprint (GeoJSON, from the embedding grid), AOI
-- share, verdict, probabilities and the audit tile id where the tile has one (reviewed or drawn).
create function audit.patch_quality_tiles(p_scoring_id bigint)
returns table (
	pixel_x0 integer, pixel_y0 integer, geometry jsonb, aoi_share real, verdict public.patch_quality_verdict,
	p_ok real, p_minor real, p_major real, p_ambiguous real, tile_id bigint
)
language plpgsql stable security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
	if not internal.can_read_audit_checks() then
		raise exception 'Only auditors read patch quality' using errcode = '42501';
	end if;
	return query
	select t.pixel_x0, t.pixel_y0, public.st_asgeojson(e.geometry, 7)::jsonb, t.aoi_share, t.verdict,
		t.p_ok, t.p_minor, t.p_major, t.p_ambiguous,
		(select a.id from audit.tiles a
			where a.dataset_id = q.dataset_id and a.pixel_x0 = t.pixel_x0 and a.pixel_y0 = t.pixel_y0
				and a.geometry operator(public.=) e.geometry
			order by a.id limit 1)
	from public.v2_patch_quality q
	join public.v2_patch_quality_tiles t on t.scoring_id = q.id
	left join public.v2_tile_embeddings e
		on e.dataset_id = q.dataset_id and e.pixel_x0 = t.pixel_x0 and e.pixel_y0 = t.pixel_y0
	where q.id = p_scoring_id
	order by t.p_major desc;
end;
$$;
revoke all on function audit.patch_quality_tiles(bigint) from public, anon;
grant execute on function audit.patch_quality_tiles(bigint) to authenticated, service_role;

-- The audit tile of a grid tile (its window in the embedding grid), made on first use: tile
-- reviews and frozen images point to audit tiles.
create function internal.ensure_audit_tile(p_dataset_id bigint, p_pixel_x0 integer, p_pixel_y0 integer)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
	v_tile public.v2_tile_embeddings;
	v_id bigint;
begin
	select * into v_tile from public.v2_tile_embeddings e
	where e.dataset_id = p_dataset_id and e.pixel_x0 = p_pixel_x0 and e.pixel_y0 = p_pixel_y0
	order by e.id desc limit 1;
	if v_tile.id is null then
		raise exception 'dataset % has no grid tile at (%, %)', p_dataset_id, p_pixel_x0, p_pixel_y0;
	end if;
	select a.id into v_id from audit.tiles a
	where a.dataset_id = p_dataset_id and a.pixel_x0 = v_tile.pixel_x0 and a.pixel_y0 = v_tile.pixel_y0
		and a.pixel_x1 = v_tile.pixel_x1 and a.pixel_y1 = v_tile.pixel_y1 and a.geometry operator(public.=) v_tile.geometry
	order by a.id limit 1;
	if v_id is null then
		insert into audit.tiles (dataset_id, pixel_x0, pixel_y0, pixel_x1, pixel_y1, geometry, mpp, size_px)
		values (p_dataset_id, v_tile.pixel_x0, v_tile.pixel_y0, v_tile.pixel_x1, v_tile.pixel_y1, v_tile.geometry, 0.05, 1024)
		on conflict do nothing
		returning id into v_id;
		if v_id is null then  -- made concurrently
			select a.id into v_id from audit.tiles a
			where a.dataset_id = p_dataset_id and a.pixel_x0 = v_tile.pixel_x0 and a.pixel_y0 = v_tile.pixel_y0
				and a.geometry operator(public.=) v_tile.geometry
			order by a.id limit 1;
		end if;
	end if;
	return v_id;
end;
$$;
revoke all on function internal.ensure_audit_tile(bigint, integer, integer) from public, anon, authenticated;

-- An auditor about to review a grid tile gets its audit tile.
create function audit.ensure_tile(p_dataset_id bigint, p_pixel_x0 integer, p_pixel_y0 integer)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
begin
	if not public.can_audit() then
		raise exception 'Only auditors review tiles' using errcode = '42501';
	end if;
	return internal.ensure_audit_tile(p_dataset_id, p_pixel_x0, p_pixel_y0);
end;
$$;
revoke all on function audit.ensure_tile(bigint, integer, integer) from public, anon;
grant execute on function audit.ensure_tile(bigint, integer, integer) to authenticated, service_role;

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

-- The dataset summary without the LLM judges' reasoning: the classifier gives verdicts only.
create or replace function internal.dataset_audit_summary(p_dataset_id bigint)
returns jsonb
language sql stable security definer set search_path = ''
as $$
	with exclusion as (
		select case
			when e.output ->> 'reason' is null then null
			when e.output ->> 'reason' = any (array['blurry', 'no_trees', 'artifacts', 'not_rgb', 'broken_ortho', 'too_dark'])
				then e.output ->> 'reason'
			else 'other'
		end as reason
		from audit.evaluation_decisions e
		where e.dataset_id = p_dataset_id and e.decision = 'exclude'
	)
	select jsonb_build_object(
		'review_required', r.review_required,
		'evaluation_decision', r.evaluation_decision,
		'evaluation_reason', (select reason from exclusion),
		'georef_status', r.georef_status,
		'georef_offset_m', r.georef_offset_m,
		'date_replace', r.date_replace,
		'date_new', r.date_new,
		'deadwood_total', r.deadwood_total,
		'deadwood_major', r.deadwood_major,
		'deadwood_minor', r.deadwood_minor,
		'forest_cover_total', r.forest_cover_total,
		'forest_cover_major', r.forest_cover_major,
		'forest_cover_minor', r.forest_cover_minor
	)
	from audit.dataset_outcomes r
	where r.dataset_id = p_dataset_id;
$$;

-- Benchmark tiles are drawn from the classifier's tiles: a random dataset with a scoring of the
-- layer's preferred model, then a random tile of it at least 90 % inside the AOI that is not in
-- the benchmark yet. The drawn tile gets its audit tile.
create or replace function audit.draw_target(p_benchmark text, p_skipped bigint[] default '{}')
returns table (dataset_id bigint, tile_id bigint)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
	v_scoring record;
	v_x0 integer;
	v_y0 integer;
	v_skipped bigint[] := coalesce(p_skipped, '{}');
begin
	if not public.can_operate() then
		raise exception 'Only operators draw benchmark targets' using errcode = '42501';
	end if;
	if p_benchmark = 'dataset_evaluation' then
		return query
		select g.dataset_id, null::bigint
		from public.v2_evaluation_gates g
		where g.dataset_id <> all (v_skipped)
			and not exists (
				select 1 from audit.dataset_human_reviews h
				where h.dataset_id = g.dataset_id and h.check_key = 'dataset_evaluation' and h.in_benchmark
			)
		order by random()
		limit 1;
		return;
	end if;
	if p_benchmark is distinct from 'deadwood' and p_benchmark is distinct from 'forest_cover' then
		raise exception 'Unknown benchmark %', p_benchmark using errcode = '22023';
	end if;
	for v_scoring in
		select p.scoring_id, p.dataset_id
		from audit.patch_quality_layers p
		where p.layer = p_benchmark and p.is_preferred and p.inside > 0
			and p.dataset_id not in (select audit.excluded_dataset_ids())
		order by random()
	loop
		select t.pixel_x0, t.pixel_y0 into v_x0, v_y0
		from public.v2_patch_quality_tiles t
		where t.scoring_id = v_scoring.scoring_id and t.aoi_share >= 0.9
			and not exists (
				select 1 from audit.tiles a
				where a.dataset_id = v_scoring.dataset_id and a.pixel_x0 = t.pixel_x0 and a.pixel_y0 = t.pixel_y0
					and (a.id = any (v_skipped) or exists (
						select 1 from audit.tile_human_reviews h
						where h.tile_id = a.id and h.layer = p_benchmark and h.in_benchmark
					))
			)
		order by random()
		limit 1;
		if found then
			return query select v_scoring.dataset_id, internal.ensure_audit_tile(v_scoring.dataset_id, v_x0, v_y0);
			return;
		end if;
	end loop;
end;
$$;
