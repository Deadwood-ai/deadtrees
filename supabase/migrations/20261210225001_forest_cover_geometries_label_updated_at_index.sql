-- See 20261210225000_deadwood_geometries_label_updated_at_index.sql; the same index for
-- tree cover geometries, in its own file because a concurrent build cannot share a file.
create index concurrently if not exists idx_forest_cover_label_updated_at on public.v2_forest_cover_geometries (label_id, updated_at);
