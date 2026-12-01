-- Edits and Flags (Audit Review > Other): the Edits & flags tab becomes two lists, one per
-- dataset with prediction edits and one per user report. Neither is part of the audit, so
-- neither carries audit results. Readers see what the underlying tables' policies let them see.
set local lock_timeout = '5s';

-- One row per dataset that is not archived and has prediction edits (v2_geometry_corrections).
--   edits / pending_edits  all edits, and the suggested ones waiting for a decision
--   editors                who made the edits (user ids)
--   in_labeling_queue      the dataset is on the labeling queue
create view audit.edits_list
with (security_invoker = true)
as
select
	d.id as dataset_id,
	d.aquisition_year,
	d.aquisition_month,
	d.aquisition_day,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_1' as admin_level_1,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_3' as admin_level_3,
	c.edits,
	c.pending_edits,
	c.editors,
	c.last_edited_at,
	exists (select 1 from audit.labeling_queue q where q.dataset_id = d.id) as in_labeling_queue
from (
	select
		dataset_id,
		count(*)::integer as edits,
		(count(*) filter (where review_status = 'pending'))::integer as pending_edits,
		array_agg(distinct user_id) as editors,
		max(created_at) as last_edited_at
	from public.v2_geometry_corrections
	group by dataset_id
) c
join public.v2_datasets d on d.id = c.dataset_id
left join public.v2_metadata meta on meta.dataset_id = d.id
where not d.archived;

-- One row per user report (dataset_flags) on a dataset that is not archived.
create view audit.flags_list
with (security_invoker = true)
as
select
	f.id as flag_id,
	f.dataset_id,
	d.aquisition_year,
	d.aquisition_month,
	d.aquisition_day,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_1' as admin_level_1,
	(meta.metadata ->> 'gadm')::jsonb ->> 'admin_level_3' as admin_level_3,
	f.created_by,
	f.created_at,
	f.status,
	f.is_ortho_mosaic_issue,
	f.is_prediction_issue,
	f.description
from public.dataset_flags f
join public.v2_datasets d on d.id = f.dataset_id
left join public.v2_metadata meta on meta.dataset_id = d.id
where not d.archived;

comment on view audit.edits_list is
	'Edits tab: one row per dataset that is not archived and has prediction edits, with who edited and whether it is on the labeling queue.';
comment on view audit.flags_list is
	'Flags tab: one row per user report on a dataset that is not archived.';

grant select on audit.edits_list, audit.flags_list to authenticated, analyst;
grant all on audit.edits_list, audit.flags_list to service_role;
