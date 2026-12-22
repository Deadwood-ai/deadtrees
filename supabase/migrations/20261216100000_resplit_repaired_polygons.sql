-- DT-1686: split the 14 polygons that 20261216040000 put back, this time after repairing them.
-- The fast grid clip of 20261215180000 got them wrong, probably because they are invalid. Each
-- is now repaired with st_makevalid's structure method (outer rings fill, holes cut out) and
-- cut on the same 0.002 degree grid with st_intersection, which keeps every piece valid.
--
-- An original is replaced only when the repair changes its area by at most 1 % and its pieces
-- cover the repaired area within 0.1 %; otherwise it stays as it is. internal.dt1686_resplit
-- records the areas and the outcome of each. Replaced originals and their pieces go into the
-- dt1686 tables, so the undo noted in 20261215180011 covers them too.

create table internal.dt1686_resplit (
	target text not null,
	id bigint not null,
	label_id bigint not null,
	stored_area double precision not null,
	repaired_area double precision not null,
	pieces_area double precision,
	pieces int not null,
	split boolean not null,
	primary key (target, id)
);
revoke all on internal.dt1686_resplit from public, anon, authenticated, service_role;

create temporary table resplit_repaired on commit drop as
select 'v2_deadwood_geometries' as target, g.id, g.label_id, g.area_m2 as stored_area,
	st_collectionextract(st_makevalid(g.geometry, 'method=structure'), 3) as geometry
from public.v2_deadwood_geometries g
where g.id in (4292853, 4298774, 4299255, 8075879, 8271334, 9288339, 9356358, 9356547)
	and g.is_deleted is not true
union all
select 'v2_forest_cover_geometries', g.id, g.label_id, g.area_m2,
	st_collectionextract(st_makevalid(g.geometry, 'method=structure'), 3)
from public.v2_forest_cover_geometries g
where g.id in (853627, 871659, 1868742, 5316715, 8485610, 10145361)
	and g.is_deleted is not true;

-- Columns first, then cells, so each cut works on a piece that is already small.
create temporary table resplit_pieces on commit drop as
with columns as materialized (
	select r.target, r.id, i,
		st_intersection(r.geometry, st_makeenvelope(i * 0.002, st_ymin(r.geometry), (i + 1) * 0.002, st_ymax(r.geometry), 4326)) as geometry
	from resplit_repaired r
	cross join lateral generate_series(floor(st_xmin(r.geometry) / 0.002)::int, floor(st_xmax(r.geometry) / 0.002)::int) as i
	where not st_isempty(r.geometry)
),
cells as (
	select c.target, c.id,
		st_intersection(c.geometry, st_makeenvelope(c.i * 0.002, j * 0.002, (c.i + 1) * 0.002, (j + 1) * 0.002, 4326)) as geometry
	from columns c
	cross join lateral generate_series(floor(st_ymin(c.geometry) / 0.002)::int, floor(st_ymax(c.geometry) / 0.002)::int) as j
	where not st_isempty(c.geometry)
)
select c.target, c.id, piece.geom as geometry
from cells c
cross join lateral st_dump(st_collectionextract(c.geometry, 3)) as piece
where not st_isempty(piece.geom);

insert into internal.dt1686_resplit (target, id, label_id, stored_area, repaired_area, pieces_area, pieces, split)
select r.target, r.id, r.label_id, r.stored_area, a.repaired_area, p.pieces_area, coalesce(p.pieces, 0),
	coalesce(
		abs(a.repaired_area - r.stored_area) <= 0.01 * r.stored_area
			and abs(p.pieces_area - a.repaired_area) <= 0.001 * a.repaired_area,
		false)
from resplit_repaired r
cross join lateral (select st_area(st_transform(r.geometry, 3857)) as repaired_area) a
left join (
	select target, id, sum(st_area(st_transform(geometry, 3857))) as pieces_area, count(*)::int as pieces
	from resplit_pieces
	group by target, id
) p on p.target = r.target and p.id = r.id;

with removed as (
	delete from public.v2_deadwood_geometries g
	using internal.dt1686_resplit s
	where s.target = 'v2_deadwood_geometries' and s.split and g.id = s.id
	returning g.*
),
saved as (
	insert into internal.dt1686_deadwood_originals
	select * from removed
),
added as (
	insert into public.v2_deadwood_geometries (label_id, geometry, properties)
	select r.label_id, p.geometry, r.properties
	from removed r
	join resplit_pieces p on p.target = 'v2_deadwood_geometries' and p.id = r.id
	returning id
)
insert into internal.dt1686_pieces (target, id)
select 'v2_deadwood_geometries', id from added;

with removed as (
	delete from public.v2_forest_cover_geometries g
	using internal.dt1686_resplit s
	where s.target = 'v2_forest_cover_geometries' and s.split and g.id = s.id
	returning g.*
),
saved as (
	insert into internal.dt1686_forest_cover_originals
	select * from removed
),
added as (
	insert into public.v2_forest_cover_geometries (label_id, geometry, properties)
	select r.label_id, p.geometry, r.properties
	from removed r
	join resplit_pieces p on p.target = 'v2_forest_cover_geometries' and p.id = r.id
	returning id
)
insert into internal.dt1686_pieces (target, id)
select 'v2_forest_cover_geometries', id from added;
