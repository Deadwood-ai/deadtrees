-- DT-1681: split the oversized tree cover polygons of dataset 666 (v1 tree cover label 54599).
-- Its largest polygon is 217 MB, and the map tiles and the GeoPackage export time out on it
-- (DT-1668). Every polygon over 30,000 vertices is replaced by its pieces on a 0.002 degree
-- grid, about 150 x 220 m there. The originals stay in internal.dt1681_666_originals, so the
-- change can be undone; drop both dt1681_666 tables once the label is confirmed.
--
-- The CLI applies each migration file in one transaction. The work is spread over this file
-- and the next two, so a job that stops part way keeps the files it finished, and the next
-- run continues with the originals still in the table. On a database without label 54599
-- nothing changes.

-- Reading the stored size first spares unpacking the other 270,000 polygons; a polygon of
-- 30,000 vertices takes about 480 kB.
create table if not exists internal.dt1681_666_originals as
select *
from public.v2_forest_cover_geometries
where label_id = 54599
	and is_deleted is not true
	and pg_column_size(geometry) > 100000
	and st_npoints(geometry) > 30000;

create table if not exists internal.dt1681_666_pieces (id bigint primary key);

revoke all on internal.dt1681_666_originals, internal.dt1681_666_pieces
	from public, anon, authenticated, service_role;

-- Replaces the next batch_size originals by their pieces and returns how many it replaced.
-- Each polygon is cut into 0.016 degree columns, those into 0.002 degree columns, those into
-- 0.016 degree cells and those into 0.002 degree cells, so every cut works on a piece that is
-- already small. Validity is checked part by part: one check over a cell with hundreds of
-- parts is far slower.
create or replace function internal.dt1681_split_next(batch_size int) returns int
language sql
as $$
	with batch as (
		select o.id
		from internal.dt1681_666_originals o
		join public.v2_forest_cover_geometries g on g.id = o.id
		order by o.id
		limit batch_size
	),
	removed as (
		delete from public.v2_forest_cover_geometries g
		using batch b
		where g.id = b.id
		returning g.id, g.label_id, g.geometry, g.properties
	),
	wide_columns as materialized (
		select r.label_id, r.properties,
			st_clipbybox2d(r.geometry, st_makeenvelope(i * 0.016, st_ymin(r.geometry), (i + 1) * 0.016, st_ymax(r.geometry), 4326)) as geometry
		from removed r
		cross join lateral generate_series(floor(st_xmin(r.geometry) / 0.016)::int, floor(st_xmax(r.geometry) / 0.016)::int) as i
	),
	columns as materialized (
		select c.label_id, c.properties, i,
			st_clipbybox2d(c.geometry, st_makeenvelope(i * 0.002, st_ymin(c.geometry), (i + 1) * 0.002, st_ymax(c.geometry), 4326)) as geometry
		from wide_columns c
		cross join lateral generate_series(floor(st_xmin(c.geometry) / 0.002)::int, floor(st_xmax(c.geometry) / 0.002)::int) as i
		where not st_isempty(c.geometry)
	),
	tall_cells as materialized (
		select c.label_id, c.properties, c.i,
			st_clipbybox2d(c.geometry, st_makeenvelope(c.i * 0.002, j * 0.016, (c.i + 1) * 0.002, (j + 1) * 0.016, 4326)) as geometry
		from columns c
		cross join lateral generate_series(floor(st_ymin(c.geometry) / 0.016)::int, floor(st_ymax(c.geometry) / 0.016)::int) as j
		where not st_isempty(c.geometry)
	),
	cells as materialized (
		select c.label_id, c.properties,
			st_clipbybox2d(c.geometry, st_makeenvelope(c.i * 0.002, j * 0.002, (c.i + 1) * 0.002, (j + 1) * 0.002, 4326)) as geometry
		from tall_cells c
		cross join lateral generate_series(floor(st_ymin(c.geometry) / 0.002)::int, floor(st_ymax(c.geometry) / 0.002)::int) as j
		where not st_isempty(c.geometry)
	),
	parts as (
		select c.label_id, c.properties, part.geom
		from cells c
		cross join lateral st_dump(c.geometry) as part
	),
	added as (
		insert into public.v2_forest_cover_geometries (label_id, geometry, properties)
		select p.label_id, piece.geom, p.properties
		from parts p
		cross join lateral st_dump(st_collectionextract(
			case when st_isvalid(p.geom) then p.geom else st_makevalid(p.geom) end, 3)) as piece
		where st_dimension(p.geom) = 2
		returning id
	),
	recorded as (
		insert into internal.dt1681_666_pieces (id)
		select id from added
	)
	select count(*)::int from removed
$$;

-- Production has 182 originals; this file and the next replace 60 each, the third the rest.
select internal.dt1681_split_next(60);
