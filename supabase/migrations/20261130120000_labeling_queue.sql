-- Labeling queue (Audit Review > Other): which datasets auditors are to label, who
-- labels each and how far they are. Only an overview: a row changes nothing on the dataset,
-- and adding or removing one leaves the dataset and its labels as they are.
begin;

create table audit.labeling_queue (
	dataset_id bigint primary key references public.v2_datasets (id) on delete cascade,
	status text not null default 'todo' check (status in ('todo', 'in_progress', 'done')),
	assigned_to uuid references auth.users (id) on delete set null,
	updated_by uuid default auth.uid() references auth.users (id) on delete set null,
	updated_at timestamptz not null default now(),
	-- when labeling started: the first time the status left To do
	started_at timestamptz
);

-- Who changed a row last and when, and when labeling started; the client sets none of them.
create function audit.labeling_queue_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
	new.updated_by := auth.uid();
	new.updated_at := now();
	new.started_at := case
		when tg_op = 'UPDATE' and old.started_at is not null then old.started_at
		when new.status <> 'todo' then now()
	end;
	return new;
end;
$$;

create trigger labeling_queue_touch
	before insert or update on audit.labeling_queue
	for each row execute function audit.labeling_queue_touch();

alter table audit.labeling_queue enable row level security;

create policy "Auditors read" on audit.labeling_queue
	for select to authenticated using ((select public.can_audit()));
create policy "Auditors add" on audit.labeling_queue
	for insert to authenticated with check ((select public.can_audit()));
create policy "Auditors update" on audit.labeling_queue
	for update to authenticated using ((select public.can_audit())) with check ((select public.can_audit()));
create policy "Auditors remove" on audit.labeling_queue
	for delete to authenticated using ((select public.can_audit()));
create policy analyst_select on audit.labeling_queue for select to analyst using (true);

grant select, delete on audit.labeling_queue to authenticated;
grant insert (dataset_id, status, assigned_to), update (status, assigned_to) on audit.labeling_queue to authenticated;
grant select on audit.labeling_queue to analyst;
grant all on audit.labeling_queue to service_role;

-- The people a dataset can be assigned to: the auditors and operators, with their emails.
-- Auditors only; everyone else gets an empty list.
create function audit.labeling_queue_people()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
	select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'email', u.email) order by u.email), '[]')
	from public.privileged_users p
	join auth.users u on u.id = p.user_id
	where (p.can_audit or p.can_operate) and public.can_audit();
$$;
revoke all on function audit.labeling_queue_people() from public;
grant execute on function audit.labeling_queue_people() to authenticated, service_role;

comment on table audit.labeling_queue is
	'Datasets auditors are to label (Labeling queue tab): status, assignee, last change. An overview only.';

-- The datasets of the data audit process as of 2026-11-30. When their labeling started is
-- unknown, so the trigger stays off: started_at stays empty instead of the deploy time.
alter table audit.labeling_queue disable trigger labeling_queue_touch;
insert into audit.labeling_queue (dataset_id, status)
select d.id,
	case
		when d.id in (5414, 5415, 5423, 5426, 5685, 5686, 5688, 5701, 5706, 5836, 6447, 6448) then 'done'
		when d.id in (5428, 5429) then 'in_progress'
		else 'todo'
	end
from public.v2_datasets d
where d.id in (
	5414, 5415, 5423, 5426, 5685, 5686, 5688, 5701, 5706, 5836, 6447, 6448,
	5428, 5429, 5430, 5693, 5696, 5698, 5700, 5714, 5716, 5720, 6344, 6439,
	6446, 6519, 7662, 7999, 8075, 8078, 8802, 8816, 9820
);
alter table audit.labeling_queue enable trigger labeling_queue_touch;

commit;
