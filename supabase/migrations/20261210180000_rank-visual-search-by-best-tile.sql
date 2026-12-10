-- Rank archive visual-search results by each dataset's best matching tile.
--
-- The ranking took the candidate_pool (500) tiles nearest to the query across all
-- tiles and grouped them by dataset. A handful of very large orthophotos hold
-- thousands of near-identical tiles and filled every slot: "red trees" and "burnt
-- forest" returned one dataset, "dead trees" 13. Every tile must stay searchable
-- (a few fallen trees in one tile are what people look for), so instead of
-- sampling tiles per dataset the scan walks the HNSW index in distance order and
-- keeps only the first in-AOI tile of each visible dataset, i.e. its best match,
-- until it has match_count datasets.
--
-- Tiles of datasets already found are skipped without further work, but they are
-- still scanned. hnsw.max_scan_tuples bounds that walk at the 20000 tuples that
-- callers who cannot see the nearest datasets already reach today
-- (20260922100000), so the worst case does not get slower. A query whose top
-- 20000 tiles span fewer than match_count datasets returns fewer.
BEGIN;

-- The return type changes (tile_count only described the old pool), and
-- candidate_pool no longer exists; the remaining arguments keep their names, so
-- an already loaded frontend keeps working during the deploy.
drop function public.search_datasets_by_embedding(text, integer, double precision, double precision, integer);

create function public.search_datasets_by_embedding(
  query_embedding text,
  match_count integer default 500,
  min_similarity double precision default 0.0,
  temperature double precision default 50.0
)
returns table (
  dataset_id bigint,
  similarity double precision
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '8s'
set plan_cache_mode = 'force_custom_plan'
as $$
declare
  wanted integer := least(greatest(match_count, 1), 1000);
  q vector(1024) := query_embedding::vector(1024);
  visible bigint[] := internal.search_visible_dataset_ids();
  found_datasets bigint[] := '{}';
  best_tiles bigint[] := '{}';
  tile record;
begin
  perform set_config('hnsw.ef_search', greatest(wanted, 100)::text, true);
  perform set_config('hnsw.iterative_scan', 'relaxed_order', true);
  perform set_config('hnsw.max_scan_tuples', '20000', true);

  -- The LIMIT only keeps the planner on the index; the scan itself stops at
  -- hnsw.max_scan_tuples or when the loop has enough datasets. Selecting the
  -- distance here would read every scanned embedding, so it is computed below
  -- for the kept tiles only.
  for tile in
    select e.id, e.dataset_id
    from public.v2_tile_embeddings e
    where e.dataset_id = any(visible)
    order by e.embedding <=> q
    limit 20000
  loop
    continue when tile.dataset_id = any(found_datasets);
    continue when not exists (
      select 1 from public.v2_tile_aoi_membership m
      where m.tile_id = tile.id and m.in_aoi
    );
    found_datasets := found_datasets || tile.dataset_id;
    best_tiles := best_tiles || tile.id;
    exit when cardinality(found_datasets) >= wanted;
  end loop;

  return query
  select ranked.dataset_id, ranked.similarity
  from (
    select
      e.dataset_id,
      public.tile_match_probability(1 - (e.embedding <=> q), e.bg_sims, temperature)::double precision as similarity
    from unnest(best_tiles) as best(tile_id)
    join public.v2_tile_embeddings e on e.id = best.tile_id
  ) ranked
  where ranked.similarity >= min_similarity
  order by ranked.similarity desc;
end;
$$;

revoke execute on function public.search_datasets_by_embedding(text, integer, double precision, double precision)
  from public, service_role;
grant execute on function public.search_datasets_by_embedding(text, integer, double precision, double precision)
  to anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
