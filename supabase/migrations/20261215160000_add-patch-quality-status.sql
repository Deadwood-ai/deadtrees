-- Track completion of the patch classifier stage (patch_quality_v1). The stage scores every
-- CLIP tile and stores the scores in v2_patch_quality_tiles (20261215160200_patch_quality.sql).
set local lock_timeout = '5s';

alter table public.v2_statuses
  add column if not exists is_patch_quality_done boolean not null default false;
