-- The Audit Review list filters on the AOI in use (DT-1679): audit.review_list gains
-- aoi_version at its end. 'manual' for a person's AOI (drawn or corrected), else the model
-- version (aoi_segmentation_v1, _v2, ...), 'prediction' for a prediction without one
-- (restored or lidar-derived), null without an AOI. create or replace keeps every other
-- column as 20261214120000_aoi_versions_and_selection.sql wrote it.
set local lock_timeout = '5s';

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
