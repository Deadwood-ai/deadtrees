-- A label's newest geometry change (the download cache key, api/src/download/keys.py). With
-- the label_id index alone Postgres read and sorted every polygon of the label, up to a
-- million rows. Built concurrently in its own migration so geometry uploads keep writing;
-- the Supabase CLI applies a file without an explicit transaction outside a transaction
-- block. A failed concurrent build leaves an invalid index; the retry then fails on the
-- existing name (no IF NOT EXISTS) until an operator drops it.
create index concurrently idx_deadwood_label_updated_at on public.v2_deadwood_geometries (label_id, updated_at);
