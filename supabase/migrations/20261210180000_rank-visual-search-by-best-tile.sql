-- Rank archive visual-search results by each dataset's best matching tile.
--
-- The ranking took the candidate_pool (500) tiles nearest to the query across all
-- tiles and grouped them by dataset. A handful of very large orthophotos hold
-- thousands of near-identical tiles and filled every slot: "red trees" and "burnt
-- forest" returned one dataset, "dead trees" 13. Every tile must stay searchable
-- (a few fallen trees in one tile are what people look for), so instead of
-- sampling tiles per dataset the scan walks the HNSW index in distance order and
-- keeps the first tiles_per_dataset in-AOI tiles of each visible dataset until it
-- has match_count datasets. A dataset scores its best calibrated tile among
-- those: the calibration against bg_sims can prefer a tile that is not the very
-- closest, as the old max over the pool did.
--
-- Further tiles of datasets already found are skipped without further work, but
-- they are still scanned. hnsw.max_scan_tuples bounds that walk at the 20000
-- tuples that callers who cannot see the nearest datasets already reach today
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
  tiles_per_dataset constant integer := 3;
  q vector(1024) := query_embedding::vector(1024);
  visible bigint[] := internal.search_visible_dataset_ids();
  found_datasets bigint[] := '{}';
  kept_per_dataset integer[] := '{}';
  kept_tiles bigint[] := '{}';
  found_at integer;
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
    found_at := array_position(found_datasets, tile.dataset_id);
    continue when found_at is not null and kept_per_dataset[found_at] >= tiles_per_dataset;
    continue when not exists (
      select 1 from public.v2_tile_aoi_membership m
      where m.tile_id = tile.id and m.in_aoi
    );
    kept_tiles := kept_tiles || tile.id;
    if found_at is not null then
      kept_per_dataset[found_at] := kept_per_dataset[found_at] + 1;
    else
      found_datasets := found_datasets || tile.dataset_id;
      kept_per_dataset := kept_per_dataset || 1;
      exit when cardinality(found_datasets) >= wanted;
    end if;
  end loop;

  return query
  select scored.dataset_id, max(scored.similarity) as similarity
  from (
    select
      e.dataset_id,
      public.tile_match_probability(1 - (e.embedding <=> q), e.bg_sims, temperature)::double precision as similarity
    from unnest(kept_tiles) as kept(tile_id)
    join public.v2_tile_embeddings e on e.id = kept.tile_id
  ) scored
  group by scored.dataset_id
  having max(scored.similarity) >= min_similarity
  order by 2 desc;
end;
$$;

revoke execute on function public.search_datasets_by_embedding(text, integer, double precision, double precision)
  from public, service_role;
grant execute on function public.search_datasets_by_embedding(text, integer, double precision, double precision)
  to anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
