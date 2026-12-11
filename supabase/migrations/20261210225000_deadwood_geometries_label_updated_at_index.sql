-- A label's newest geometry change (the download cache key, api/src/download/keys.py). With
-- the label_id index alone Postgres read and sorted every polygon of the label, up to a
-- million rows. Built concurrently in its own migration so geometry uploads keep writing;
-- the Supabase CLI applies a file without an explicit transaction outside a transaction
-- block. On production the build takes longer than the migrate job may run, so it was
-- built by hand beforehand and IF NOT EXISTS makes this a no-op there. IF NOT EXISTS also
-- skips an invalid index left by a failed build: check pg_index.indisvalid after one.
create index concurrently if not exists idx_deadwood_label_updated_at on public.v2_deadwood_geometries (label_id, updated_at);
