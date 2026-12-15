-- DT-1686: split the oversized polygons of every active prediction, as 666 was split in
-- DT-1681. Polygons of up to 400 MB make the map tiles and the GeoPackage export slow or time
-- out. Every polygon of an active label stored in more than 1.6 MB (about 100,000 vertices,
-- the size above which new processing keeps its block cuts) is replaced by its pieces on a
-- 0.002 degree grid, about 150 x 220 m in Europe. On production that is about 4,600 tree
-- cover and 130 deadwood polygons, 28 GB in total.
--
-- Each original is copied to internal.dt1686_forest_cover_originals or
-- internal.dt1686_deadwood_originals as it is replaced, so the change can be undone (see the
-- last part); drop the dt1686 tables once the result is confirmed.
--
-- The CLI applies each migration file in one transaction. The work is spread over this file
-- and the next eleven, about 2.5 GB each, so a job that stops part way keeps the files it
-- finished and the next run continues with the polygons still queued.

create table if not exists internal.dt1686_split_queue (
	target text not null,
	id bigint not null,
	bytes bigint not null,
	primary key (target, id)
);
create table if not exists internal.dt1686_forest_cover_originals as
select * from public.v2_forest_cover_geometries with no data;
create table if not exists internal.dt1686_deadwood_originals as
select * from public.v2_deadwood_geometries with no data;
create table if not exists internal.dt1686_pieces (
	target text not null,
	id bigint not null,
	primary key (target, id)
);

revoke all on internal.dt1686_split_queue, internal.dt1686_forest_cover_originals,
	internal.dt1686_deadwood_originals, internal.dt1686_pieces
	from public, anon, authenticated, service_role;

-- Candidates come through the area index. On 666's unsimplified tree cover every polygon
-- over 0.5 MB covered at least 3.6 ha, so an area over 2 ha misses none of these.
insert into internal.dt1686_split_queue (target, id, bytes)
select 'v2_forest_cover_geometries', g.id, pg_column_size(g.geometry)
from public.v2_forest_cover_geometries g
join public.v2_labels l on l.id = g.label_id and l.is_active
where g.area_m2 > 20000
	and g.is_deleted is not true
	and pg_column_size(g.geometry) > 1600000
union all
select 'v2_deadwood_geometries', g.id, pg_column_size(g.geometry)
from public.v2_deadwood_geometries g
join public.v2_labels l on l.id = g.label_id and l.is_active
where g.area_m2 > 20000
	and g.is_deleted is not true
	and pg_column_size(g.geometry) > 1600000
on conflict do nothing;

-- Replaces the next queued polygons, up to max_bytes of them (at least one), by their pieces
-- and returns how many it replaced. Each polygon is cut into 0.016 degree columns, those into
-- 0.002 degree columns, those into 0.016 degree cells and those into 0.002 degree cells, so
-- every cut works on a piece that is already small. Validity is checked part by part: one
-- check over a cell with hundreds of parts is far slower. A queued polygon deleted in the
-- meantime is skipped.
create or replace function internal.dt1686_split_next(max_bytes bigint) returns int
language plpgsql
as $function$
declare
	target_table text;
	ids bigint[];
	replaced int;
	total int := 0;
begin
	for target_table, ids in
		select q.target, array_agg(q.id order by q.id)
		from (
			select q.target, q.id, sum(q.bytes) over (order by q.target, q.id) - q.bytes as before
			from internal.dt1686_split_queue q
		) q
		where q.before < max_bytes
		group by q.target
	loop
		execute format($split$
			with removed as (
				delete from public.%1$I g
				where g.id = any($1)
				returning g.*
			),
			saved as (
				insert into internal.%2$I
				select * from removed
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
				insert into public.%1$I (label_id, geometry, properties)
				select p.label_id, piece.geom, p.properties
				from parts p
				cross join lateral st_dump(st_collectionextract(
					case when st_isvalid(p.geom) then p.geom else st_makevalid(p.geom) end, 3)) as piece
				where st_dimension(p.geom) = 2
				returning id
			),
			recorded as (
				insert into internal.dt1686_pieces (target, id)
				select %1$L, id from added
			)
			select count(*)::int from removed
		$split$, target_table, replace(replace(target_table, 'v2_', 'dt1686_'), '_geometries', '_originals'))
		using ids
		into replaced;

		delete from internal.dt1686_split_queue q where q.target = target_table and q.id = any(ids);
		total := total + replaced;
	end loop;
	return total;
end
$function$;

select internal.dt1686_split_next(2500000000);
