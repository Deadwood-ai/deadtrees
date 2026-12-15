-- The LLM prediction quality audit becomes history (DT-1677): the patch classifier
-- (docs/patch-quality.md) replaces it, and the audit reads the classifier since
-- 20261215160400.
--
-- Moved to the schema audit_legacy, unchanged: the runs, their check versions and rules, the
-- LLM verdicts (tile_vlm_judgements, dataset_vlm_judgements) and every image row. Analysts and
-- the service role read them; nothing writes them (their write grants and policies are gone).
--
-- Staying live: audit.tiles, the human reviews (benchmark labels included) and audit.images,
-- now detached from runs. It keeps the pictures of tiles a person reviewed (the benchmark tiles
-- among them; run_id still pairs a raw picture with its overlays) and takes the frozen crops
-- of tiles ticked into a benchmark from now on (run_id null), with lossless prediction masks.
-- The image files stay where they are.
--
-- Gone: the run machinery (audit.current_runs, audit.tile_calls, finish_run, queue_runs,
-- activate_version, activate_rules) and the audit worker's candidate reads. The worker's
-- polygon read (audit.prediction_quality_polygons) stays: the classifier stage uses it.
set local lock_timeout = '5s';

create schema audit_legacy;
comment on schema audit_legacy is
	'The LLM prediction quality audit until DT-1677: runs, versions, rules, LLM verdicts and images. Read-only history.';
revoke all on schema audit_legacy from public;
grant usage on schema audit_legacy to analyst, service_role;

-- every image row, with its run, before the live table is pruned
create table audit_legacy.images (like audit.images including all);
insert into audit_legacy.images overriding system value select * from audit.images;
grant select on audit_legacy.images to analyst, service_role;

drop view audit.tile_calls;
drop view audit.current_runs;
drop function audit.finish_run(bigint, jsonb);
drop function audit.queue_runs(text, bigint[], text, boolean);
drop function audit.activate_version(bigint);
drop function audit.activate_rules(bigint);
drop function audit.prediction_quality_candidates(bigint, jsonb, integer, double precision);
drop function audit.prediction_quality_cover(bigint, jsonb);

-- audit.images: the pictures of reviewed tiles stay, detached from the runs
alter table audit.images drop constraint images_run_id_dataset_id_fkey;
delete from audit.images i
where i.tile_id is null
	or not exists (select 1 from audit.tile_human_reviews h where h.tile_id = i.tile_id);
alter table audit.images drop constraint images_kind_check;
alter table audit.images add constraint images_kind_check check (kind = any (array[
	'raw', 'deadwood_overlay', 'forest_cover_overlay', 'deadwood_mask', 'forest_cover_mask'
]));
alter table audit.images drop constraint images_overlay_label_check;
alter table audit.images add constraint images_overlay_label_check check (kind <> 'raw' or prediction_label_id is null);
alter table audit.images drop constraint images_tile_check;
alter table audit.images alter column tile_id set not null;
create unique index images_storage_path_key on audit.images (storage_path) where run_id is null;
comment on column audit.images.run_id is
	'The LLM run (audit_legacy.runs) that rendered the picture; null for a crop frozen when its tile was ticked into a benchmark.';
comment on table audit.images is
	'Pictures of reviewed tiles: the LLM audit''s renders of tiles a person reviewed, and the crops frozen when a tile is ticked into a benchmark (raw RGB, overlays and lossless masks per prediction label).';

alter table audit.tile_vlm_judgements set schema audit_legacy;
alter table audit.dataset_vlm_judgements set schema audit_legacy;
alter table audit.runs set schema audit_legacy;
alter table audit.check_rules set schema audit_legacy;
alter table audit.check_versions set schema audit_legacy;
-- history: analysts and the service role read it, nothing writes it
revoke all on all tables in schema audit_legacy from public, anon, authenticated, service_role;
grant select on all tables in schema audit_legacy to analyst, service_role;
drop policy "Audit worker registers check rules" on audit_legacy.check_rules;
drop policy "Audit worker registers check versions" on audit_legacy.check_versions;
drop policy "Audit worker creates runs" on audit_legacy.runs;
drop policy "Audit worker updates runs" on audit_legacy.runs;
