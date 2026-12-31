-- Fills v2_georef_checks.audit_output for the checks stored before 20261231163000 (DT-1709).
--
-- The outputs are worked out first (seconds, reading only), then written in one short update,
-- so the processor waits for a row at most as long as the write takes. A check stored in between
-- has its output from the trigger and is left alone. The evidence itself is not rewritten.
create temporary table georef_outputs on commit drop as
select c.dataset_id, audit.georef_output_v1(c) as output
from public.v2_georef_checks c
where c.audit_output is null;

update public.v2_georef_checks c
set audit_output = o.output
from georef_outputs o
where c.dataset_id = o.dataset_id and c.audit_output is null;
