-- DT-1686: the rest of the oversized prediction polygons (see 20261215180000).
select internal.dt1686_split_next(9223372036854775807);

drop function internal.dt1686_split_next(bigint);
drop table internal.dt1686_split_queue;

-- Undo, if ever needed:
-- delete from public.v2_forest_cover_geometries g using internal.dt1686_pieces p where p.target = 'v2_forest_cover_geometries' and g.id = p.id;
-- delete from public.v2_deadwood_geometries g using internal.dt1686_pieces p where p.target = 'v2_deadwood_geometries' and g.id = p.id;
-- insert into public.v2_forest_cover_geometries select * from internal.dt1686_forest_cover_originals;
-- insert into public.v2_deadwood_geometries select * from internal.dt1686_deadwood_originals;
