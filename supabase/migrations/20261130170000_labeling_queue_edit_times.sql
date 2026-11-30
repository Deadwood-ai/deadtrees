-- Labeling queue: when labeling started, when it last moved and who labeled come from the
-- dataset's prediction edits (v2_geometry_corrections), as on the Edits list, not from changes
-- to the queue row (DT-1645).
set local lock_timeout = '5s';

-- The Edits list also knows the first edit; the new column goes last so the view can be replaced.
create or replace view audit.edits_list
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
	exists (select 1 from audit.labeling_queue q where q.dataset_id = d.id) as in_labeling_queue,
	c.first_edited_at
from (
	select
		dataset_id,
		count(*)::integer as edits,
		(count(*) filter (where review_status = 'pending'))::integer as pending_edits,
		array_agg(distinct user_id) as editors,
		max(created_at) as last_edited_at,
		min(created_at) as first_edited_at
	from public.v2_geometry_corrections
	group by dataset_id
) c
join public.v2_datasets d on d.id = c.dataset_id
left join public.v2_metadata meta on meta.dataset_id = d.id
where not d.archived;

-- The queue row no longer records when labeling started: the first edit does.
create or replace function audit.labeling_queue_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
	new.updated_by := auth.uid();
	new.updated_at := now();
	return new;
end;
$$;

alter table audit.labeling_queue drop column started_at;

-- The Labeling queue tab: each queue row with its dataset's edits; no edit times, no editors
-- and zero edits when the dataset has none.
create view audit.labeling_queue_list
with (security_invoker = true)
as
select
	q.dataset_id,
	q.status,
	q.assigned_to,
	e.first_edited_at,
	e.last_edited_at,
	coalesce(e.editors, '{}') as editors,
	coalesce(e.edits, 0) as edits,
	coalesce(e.pending_edits, 0) as pending_edits
from audit.labeling_queue q
left join audit.edits_list e on e.dataset_id = q.dataset_id;

comment on view audit.labeling_queue_list is
	'Labeling queue tab: each queued dataset with its first and last prediction edit, the editors and the number of edits.';

grant select on audit.labeling_queue_list to authenticated, analyst;
grant all on audit.labeling_queue_list to service_role;
