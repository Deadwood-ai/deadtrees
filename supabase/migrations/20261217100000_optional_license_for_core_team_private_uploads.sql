-- Core-team members may upload a private dataset without choosing a license.
--
--   * A dataset without a license is always private: the check constraint below
--     holds for every writer, including the service role.
--   * Only core-team members (can_audit) may insert one; everyone else still
--     uploads with a license.
--   * App roles never change a license after upload. Licensing an unlicensed
--     dataset, so it can become view only or public, is a direct database write.

alter table public.v2_datasets alter column license drop not null;

alter table public.v2_datasets
	add constraint v2_datasets_unlicensed_stays_private
	check (license is not null or data_access = 'private');

alter policy "Users create their own datasets" on public.v2_datasets
with check (
	user_id = (select auth.uid())
	and (license is not null or (select public.can_audit()))
);

create function internal.keep_dataset_license()
returns trigger
language plpgsql
as $$
begin
	if new.license is distinct from old.license and current_user in ('anon', 'authenticated') then
		raise exception 'A dataset license cannot be changed' using errcode = '42501';
	end if;
	return new;
end;
$$;

create trigger keep_dataset_license
before update of license on public.v2_datasets
for each row execute function internal.keep_dataset_license();

-- Same as 20261002100000_dataset_access_sharing.sql, plus a readable error for
-- unlicensed datasets instead of the check constraint's.
create or replace function public.set_dataset_visibility(p_dataset_id bigint, p_data_access public.access)
returns public.access
language plpgsql volatile security definer set search_path = ''
as $$
declare
	v_actor uuid := auth.uid();
	v_dataset public.v2_datasets%rowtype;
begin
	select * into v_dataset from public.v2_datasets dataset where dataset.id = p_dataset_id for update;
	if v_actor is null or not found
		or not exists (select 1 from internal.dataset_capabilities(p_dataset_id, v_actor)) then
		raise exception 'Dataset not found' using errcode = 'P0002';
	end if;
	if v_dataset.user_id <> v_actor then
		raise exception 'Only the dataset owner can change its visibility' using errcode = '42501';
	end if;
	if p_data_access is null then
		raise exception 'A visibility is required' using errcode = '22023';
	end if;
	if v_dataset.license is null and p_data_access <> 'private' then
		raise exception 'A dataset without a license stays private' using errcode = '23514';
	end if;
	if v_dataset.data_access is distinct from p_data_access then
		update public.v2_datasets dataset set data_access = p_data_access where dataset.id = p_dataset_id;
		insert into public.dataset_access_events (
			dataset_id, actor_user_id, action, old_visibility, new_visibility
		) values (p_dataset_id, v_actor, 'visibility_changed', v_dataset.data_access, p_data_access);
	end if;
	return v_dataset.data_access;
end;
$$;
