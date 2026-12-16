-- DT-1686: put back the originals of the 11 labels whose pieces (20261215180000) do not cover
-- the area of the polygons they replaced. The pieces of deadwood label 10094 cover 50 times its
-- original area, those of the other four deadwood labels 32 to 166 % more, and those of the six
-- tree cover labels from 44 % less to 208 % more. The pieces of every other label cover their
-- originals' area within 0.1 %. The 14 originals put back are 1.6 to 7.9 MB each, small
-- enough for the map tiles and the export.
--
-- The restored originals and the removed pieces leave the dt1686 tables, so the undo noted in
-- 20261215180011 still applies to the polygons that stay split.

with removed as (
	delete from public.v2_deadwood_geometries g
	using internal.dt1686_pieces p
	where p.target = 'v2_deadwood_geometries' and p.id = g.id
		and g.label_id in (4160, 7606, 8241, 10094, 10304)
	returning g.id
)
delete from internal.dt1686_pieces p
using removed r
where p.target = 'v2_deadwood_geometries' and p.id = r.id;

with restored as (
	delete from internal.dt1686_deadwood_originals o
	where o.label_id in (4160, 7606, 8241, 10094, 10304)
	returning o.*
)
insert into public.v2_deadwood_geometries
select * from restored;

with removed as (
	delete from public.v2_forest_cover_geometries g
	using internal.dt1686_pieces p
	where p.target = 'v2_forest_cover_geometries' and p.id = g.id
		and g.label_id in (6947, 7187, 10410, 20797, 27993, 30092)
	returning g.id
)
delete from internal.dt1686_pieces p
using removed r
where p.target = 'v2_forest_cover_geometries' and p.id = r.id;

with restored as (
	delete from internal.dt1686_forest_cover_originals o
	where o.label_id in (6947, 7187, 10410, 20797, 27993, 30092)
	returning o.*
)
insert into public.v2_forest_cover_geometries
select * from restored;
