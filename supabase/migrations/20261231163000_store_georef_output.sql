-- The georeferencing check's audit output is worked out when the check is stored (DT-1709).
--
-- audit.dataset_outcomes worked audit.georef_output_v1 out on every read, which reads each
-- dataset's whole reference evidence (about 68 kB of JSON). The Audit Review list filters,
-- counts and sorts on the output, so one request read the evidence of every dataset. The row
-- now carries the output beside the evidence. The rules stay in audit.georef_output_v1; a
-- trigger applies them, so every writer gets the column filled and none has to know it.
-- 20261231163001 fills the rows stored before, 20261231163002 lets the view read the column.
--
-- A plain column, not a generated one: adding it does not rewrite the table, and
-- store_georef_check inserts whole rows, which a generated column refuses.
set local lock_timeout = '5s';

alter table public.v2_georef_checks add column audit_output jsonb;

comment on column public.v2_georef_checks.audit_output is
	'audit.georef_output_v1 of this row, set by a trigger when the check is stored. After a change of that function, set it again for every row (docs/georef-check.md).';

create function internal.set_georef_audit_output()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
	new.audit_output := audit.georef_output_v1(new);
	return new;
end;
$$;

-- the columns audit.georef_output_v1 reads; 20261231163002 adds the output itself, once the
-- backfill has written it
create trigger set_georef_audit_output
	before insert or update of decision, reference_evidence on public.v2_georef_checks
	for each row execute function internal.set_georef_audit_output();
