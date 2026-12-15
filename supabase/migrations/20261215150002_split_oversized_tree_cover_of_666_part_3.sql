-- DT-1681: the rest of 666's oversized tree cover polygons (see 20261215150000).
select internal.dt1681_split_next(1000000);

drop function internal.dt1681_split_next(int);

-- Undo, if ever needed:
-- delete from public.v2_forest_cover_geometries g using internal.dt1681_666_pieces p where g.id = p.id;
-- insert into public.v2_forest_cover_geometries select * from internal.dt1681_666_originals;
